"""A stand-in for firebase_admin.db: the part server/firebase.py uses, over a tree in
memory that is kept in one JSON file (RIG_DB), so that it survives a restart.

It refuses what the real client refuses (tests/test_fakedb.py holds the two together),
and a call it does not know raises, so that a gap shows itself."""
from __future__ import annotations

import json
import os
import queue
import threading
import time
from types import SimpleNamespace

_ILLEGAL = "[].?#$"
# The database itself refuses these in the keys of a value.
_ILLEGAL_IN_KEYS = "[].#$/"
_lock = threading.RLock()
_tree: dict = {}
_file: str | None = None
_listeners: list["ListenerRegistration"] = []
_pushes = 0


def load(path: str | None) -> None:
	"""Start from what the file holds, or empty; None keeps nothing on disk."""
	global _tree, _file
	with _lock:
		_file = path
		_tree = {}
		_listeners.clear()
		if path and os.path.exists(path):
			with open(path, encoding="utf-8") as f:
				_tree = json.load(f)


def _parts(path) -> list[str]:
	if not isinstance(path, str) or any(c in path for c in _ILLEGAL):
		raise ValueError(f"Invalid path: {path!r}")
	return [part for part in path.split("/") if part]


def _get(parts: list[str]):
	node = _tree
	for key in parts:
		if not isinstance(node, dict) or key not in node:
			return None
		node = node[key]
	return None if node == {} else json.loads(json.dumps(node))


def _stored(value, old):
	"""What the database keeps of a value: server values worked out, and nothing that is
	empty, since a null, an empty object and an empty list are all no data."""
	if isinstance(value, dict):
		if ".sv" in value:
			asked = value[".sv"]
			return (old if isinstance(old, (int, float)) else 0) + asked["increment"] if isinstance(asked, dict) else int(time.time() * 1000)
		if illegal := [k for k in value if any(c in _ILLEGAL_IN_KEYS or ord(c) < 32 for c in str(k))]:
			raise ValueError(f"Invalid keys: {illegal}")
		kept = {str(k): _stored(v, old.get(str(k)) if isinstance(old, dict) else None) for k, v in value.items()}
		return {k: v for k, v in kept.items() if v is not None} or None
	if isinstance(value, (list, tuple)):
		return [_stored(v, None) for v in value] or None
	json.dumps(value, allow_nan=False)
	return value


def _put(parts: list[str], value) -> None:
	"""Place what _stored() made of a value."""
	global _tree
	if not parts:
		_tree = value or {}
		return
	if value is None:
		trail = [_tree]
		for key in parts[:-1]:
			if not isinstance(trail[-1].get(key), dict):
				return
			trail.append(trail[-1][key])
		for node, key in zip(reversed(trail), reversed(parts)):
			node.pop(key, None)
			if node:
				break
		return
	node = _tree
	for key in parts[:-1]:
		if not isinstance(node.get(key), dict):
			node[key] = {}
		node = node[key]
	node[parts[-1]] = value


def _save() -> None:
	if _file is None:
		return
	with open(_file + ".tmp", "w", encoding="utf-8") as f:
		json.dump(_tree, f, indent=1)
	for attempt in range(100):
		try:
			return os.replace(_file + ".tmp", _file)
		except PermissionError:
			# On Windows, while a virus scanner or an indexer has the old one open.
			if attempt == 99:
				raise
			time.sleep(0.02)


def _tell(kind: str, parts: list[str], value, changed: list[list[str]]) -> None:
	"""Tell the listeners of a write at `parts`. One at or above it gets the write as it was
	made. What the real database sends one below an update was not checked: here it gets a put."""
	for listener in list(_listeners):
		at = listener.parts
		if parts[:len(at)] == at:
			listener.tell(kind, parts[len(at):], value)
			continue
		for path in changed:
			if path[:len(at)] == at:
				listener.tell("put", path[len(at):], _get(path))
			elif at[:len(path)] == path:
				listener.tell("put", [], _get(at))


class ListenerRegistration:
	"""One listener: its events arrive one at a time, in order, on a thread of its own, whose
	life the server's supervisor watches."""

	def __init__(self, parts: list[str], callback):
		self.parts = parts
		self._events: queue.SimpleQueue = queue.SimpleQueue()
		self._callback = callback
		self._thread = threading.Thread(target=self._deliver, daemon=True)
		self._thread.start()

	def tell(self, kind: str, parts: list[str], value) -> None:
		self._events.put(SimpleNamespace(event_type=kind, path="/" + "/".join(parts), data=value))

	def _deliver(self) -> None:
		while (event := self._events.get()) is not None:
			self._callback(event)

	def close(self) -> None:
		with _lock:
			if self in _listeners:
				_listeners.remove(self)
		self._events.put(None)


class Reference:
	def __init__(self, path: str):
		self._at = _parts(path)

	@property
	def path(self) -> str:
		return "/" + "/".join(self._at)

	@property
	def key(self) -> str | None:
		return self._at[-1] if self._at else None

	def child(self, path: str) -> "Reference":
		if not path or not isinstance(path, str) or path.startswith("/"):
			raise ValueError(f"Invalid path argument: {path!r}")
		return Reference(f"{self.path}/{path}")

	def get(self, etag: bool = False, shallow: bool = False):
		if etag:
			raise NotImplementedError("fakedb: get(etag=True)")
		with _lock:
			value = _get(self._at)
		return dict.fromkeys(value, True) if shallow and isinstance(value, dict) else value

	def set(self, value) -> None:
		if value is None:
			raise ValueError("Value must not be None.")
		self._write(value)

	def _write(self, value) -> None:
		with _lock:
			_put(self._at, _stored(value, _get(self._at)))
			_save()
			_tell("put", self._at, _get(self._at), [self._at])

	def update(self, value) -> None:
		if not value or not isinstance(value, dict):
			raise ValueError("Value argument must be a non-empty dictionary.")
		if None in value:
			raise ValueError("Dictionary must not contain None keys.")
		changes = {key: self._at + _parts(key) for key in value}
		with _lock:
			# All of it is worked out first: one part that is refused leaves the rest unwritten.
			stored = {key: _stored(value[key], _get(at)) for key, at in changes.items()}
			for key, at in changes.items():
				_put(at, stored[key])
			_save()
			_tell("patch", self._at, {key: _get(at) for key, at in changes.items()}, list(changes.values()))

	def push(self, value="") -> "Reference":
		if value is None:
			raise ValueError("Value must not be None.")
		global _pushes
		with _lock:
			_pushes += 1
			# Sorted by age, as the real keys are.
			ref = self.child(f"-{int(time.time() * 1000):012x}{_pushes:06d}")
			ref._write(value)
		return ref

	def delete(self) -> None:
		self._write(None)

	def transaction(self, transaction_update):
		if not callable(transaction_update):
			raise ValueError("transaction_update must be a function.")
		with _lock:
			new = transaction_update(_get(self._at))
			self.set(new)
		return new

	def listen(self, callback) -> ListenerRegistration:
		with _lock:
			listener = ListenerRegistration(self._at, callback)
			listener.tell("put", [], _get(self._at))
			_listeners.append(listener)
		return listener

	def __getattr__(self, name):
		raise NotImplementedError(f"fakedb: Reference.{name}")


def reference(path: str = "/", app=None, url=None) -> Reference:
	return Reference(path)


load(os.environ.get("RIG_DB"))
