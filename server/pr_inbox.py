"""The phone's pull request lists and respond rounds, as the PR bridge (bridge/)
reads them from cerebro. The service has neither John's Bitbucket sign-in nor
his files, so the bridge, which runs as him, posts one snapshot here; the lists
are mirrored to RTDB `pr_inbox` and each round to `pr_rounds/<key>`. The
bridge's polls collect what the phone asked for, and it posts what became of
each press, mirrored to `pr_results/<id>`."""

from __future__ import annotations

import asyncio
import json
import re
import time
import uuid
from collections import OrderedDict

from starlette.requests import Request
from starlette.responses import JSONResponse

from server.clock import now_iso
from server.command_freshness import COMMAND_TTL_SECONDS, command_age_seconds

# A bridge that has not polled for this long is taken for gone; it polls every 2 s.
BRIDGE_SILENT_SECONDS = 120.0
MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024
# A press made offline must not merge or post hours later.
PRESS_TTL_SECONDS = 60.0
_PRESSES = frozenset({"triage", "approve", "send", "resolve", "auto_switch", "auto_limit", "auto_resume"})
# Everything the phone may ask about a round (bridge/presses.js carries it out) or change on its usage page (bridge/auto-write.js).
ACTIONS = _PRESSES | {"rule", "answer", "recommended", "ask", "edit", "strike", "retry", "drop", "yes", "decline", "end_handoff", "earlier"}
# What only asks for a fresh read: of the lists, and of the usage page alone.
REFRESHES = ("refresh", "auto_refresh")
RESULT_STATES = frozenset({"done", "refused", "failed"})
_NO_BRIDGE = "The PR bridge on your PC is not running, so nothing was done."
# How many ids to remember of what was pushed, and of commands handed out.
_REMEMBERED = 500
# A round's key: a ticket or a pull request, as cerebro spells it.
_KEY = re.compile(r"[A-Za-z0-9._-]+")

_LISTS = ("mine", "asked", "bot")
_LOOPBACK = frozenset({"127.0.0.1", "::1"})


class PrInbox:
	"""In memory only: after a restart the bridge sees a new `instance` and posts
	its lists again."""

	def __init__(self, clock=time.monotonic) -> None:
		self.instance = uuid.uuid4().hex
		self._clock = clock
		self._started = clock()
		self._last_poll: float | None = None
		self._refreshes: set[str] = set()
		self._commit: str | None = None
		self._mirrored_alive: bool | None = None
		self._heard: str | None = None
		self._queue: list[dict] = []
		self._handed: OrderedDict[str, None] = OrderedDict()
		self._events: OrderedDict[str, None] = OrderedDict()
		self._held: frozenset[str] = frozenset()
		# Each round's body as last written, by node; None until this process
		# has learned what the last one left there.
		self._rounds: dict[str, str] | None = None
		# The usage page and the lists as last written.
		self._auto: str | None = None
		self._lists: str | None = None
		self.rounds_lock = asyncio.Lock()

	def touch(self) -> None:
		self._last_poll = self._clock()

	def alive(self) -> bool:
		since = self._started if self._last_poll is None else self._last_poll
		return self._clock() - since <= BRIDGE_SILENT_SECONDS

	def push_refresh(self, action: str = "refresh") -> None:
		self._refreshes.add(action)

	def refusal(self, action: str, issued_at) -> str | None:
		"""Why a command must not be carried out now, or None. A press whose
		time cannot be read is refused: it may be hours old."""
		if not self.alive():
			return _NO_BRIDGE
		age = command_age_seconds(issued_at)
		press = action in _PRESSES
		if age is None:
			return "It was pressed at an unknown time, so nothing was done. Press again." if press else None
		if press and age < -PRESS_TTL_SECONDS:
			return "Your phone's clock is ahead of your PC's by more than a minute, so nothing was done."
		if age > (PRESS_TTL_SECONDS if press else COMMAND_TTL_SECONDS):
			return f"It was pressed {round(age)} s ago, so nothing was done. Press again."
		return None

	def push_command(self, command_id: str, action: str, args: dict, issued_at) -> None:
		self._queue.append({"id": command_id, "action": action, "args": args, "issued_at": issued_at})

	def expire(self) -> list[tuple[str, str]]:
		"""Drop what waited too long for the bridge's poll: each id, with why."""
		judged = [(c, self.refusal(c["action"], c["issued_at"])) for c in self._queue]
		self._queue = [c for c, why in judged if why is None]
		return [(c["id"], why) for c, why in judged if why is not None]

	def take_commands(self) -> list[dict]:
		"""What waits for the bridge, each handed out once and never again."""
		asked, self._refreshes = self._refreshes, set()
		taken, self._queue = self._queue, []
		for command in taken:
			_remember(self._handed, command["id"])
		return [{"action": action} for action in REFRESHES if action in asked] + taken

	def was_handed(self, command_id: str) -> bool:
		return command_id in self._handed

	def settled(self, command_id: str) -> None:
		self._handed.pop(command_id, None)

	def hold(self, sessions: list[str] | None) -> None:
		"""Which sessions' rounds go on with a press of John's; None when the
		bridge could not tell, which leaves them as they were."""
		if sessions is not None:
			self._held = frozenset(sessions)

	def holds(self, session_id: str) -> bool:
		"""Whether the session may end its turn in away mode without asking
		John anything: its round is the question. Only while a bridge is there
		to bring his answer."""
		return session_id in self._held and self.alive()

	async def mirror_rounds(self, rounds: dict[str, dict], backend) -> None:
		"""Write the rounds that changed and delete those no longer reported."""
		async with self.rounds_lock:
			held = self._rounds
			if held is None:
				held = dict.fromkeys(await backend.list_pr_round_nodes(), "")
			now = {_node(key): json.dumps(body, ensure_ascii=False) for key, body in rounds.items()}
			changes: dict[str, dict | None] = {node: None for node in held if node not in now}
			for key, body in rounds.items():
				node = _node(key)
				if held.get(node) != now[node]:
					changes[node] = {"body": now[node], "round": body["round"], "rev": body.get("rev", 0)}
			if changes:
				await backend.update_pr_rounds(changes)
			self._rounds = now

	async def mirror_auto(self, auto: dict, backend) -> None:
		"""Write the usage page when it changed. It has a node of its own, which
		only a phone with that page open listens to."""
		body = json.dumps(auto, ensure_ascii=False)
		if body == self._auto:
			return
		await backend.write_pr_auto({"body": body})
		self._auto = body

	async def mirror_lists(self, body: dict, backend) -> None:
		"""Write the lists, unless they are there already with the bridge shown as
		running: every phone listens to them, and a snapshot can bring news of the
		usage page or a round alone."""
		text = json.dumps(body, ensure_ascii=False)
		if text == self._lists and self._mirrored_alive:
			return
		await backend.write_pr_inbox({"body": text, "waiting": body["waiting"], "published_at": now_iso(), "bridge_alive": True})
		self._lists = text

	def took(self, snapshot: dict) -> None:
		"""A snapshot was mirrored, with bridge_alive true in it."""
		self._commit = snapshot["cerebro"].get("commit")
		self._mirrored_alive = True

	def first_hearing(self, announce_id: str) -> bool:
		"""False for an announcement already taken: the bridge sends one again
		when it had no answer in time, though the push may have gone out."""
		if announce_id == self._heard:
			return False
		self._heard = announce_id
		return True

	def first_event(self, event_id: str) -> bool:
		"""As first_hearing, for what a round needs: several can be new at once."""
		if event_id in self._events:
			return False
		_remember(self._events, event_id)
		return True

	async def mirror_alive(self, backend) -> None:
		"""Write bridge_alive when it changed since the last write that worked."""
		alive = self.alive()
		if alive == self._mirrored_alive:
			return
		await backend.write_pr_bridge_alive(alive)
		self._mirrored_alive = alive

	def health(self) -> dict:
		polled = None if self._last_poll is None else round(self._clock() - self._last_poll, 1)
		return {"alive": self.alive(), "last_poll_seconds": polled, "cerebro_commit": self._commit}


def _remember(ids: OrderedDict, new: str) -> None:
	ids[new] = None
	while len(ids) > _REMEMBERED:
		ids.popitem(last=False)


def _node(key: str) -> str:
	"""A round's RTDB node: a key may hold a dot, which RTDB refuses, and never a comma."""
	return key.replace(".", ",")


def _rounds_problem(rounds, events, held) -> str | None:
	if held is not None and not (isinstance(held, list) and all(isinstance(s, str) for s in held)):
		return "held_sessions are not a list of ids"
	if rounds is not None:
		if not isinstance(rounds, dict):
			return "rounds are neither an object nor null"
		for key, body in rounds.items():
			if not _KEY.fullmatch(key) or not isinstance(body, dict) or type(body.get("round")) is not int:
				return f"round {key!r} is not one"
	if not isinstance(events, list):
		return "events are not a list"
	for event in events:
		if not isinstance(event, dict) or any(not isinstance(event.get(name), str) for name in ("id", "key", "text")):
			return "an event needs an id, a key and a text"
	return None


def snapshot_problem(body) -> str | None:
	"""Why a posted snapshot cannot be used, or None. What is inside the lists is
	the phone's to read; their shape is held by the bridge's tests."""
	if not isinstance(body, dict):
		return "not an object"
	if body.get("v") != 1:
		return f"version {body.get('v')!r}, expected 1"
	if not isinstance(body.get("cerebro"), dict):
		return "no cerebro"
	lists = body.get("lists")
	if not isinstance(lists, dict) or any(name not in lists for name in _LISTS):
		return "lists incomplete"
	if any(not (lists[name] is None or isinstance(lists[name], list)) for name in _LISTS):
		return "a list is neither a list nor null"
	waiting = body.get("waiting")
	if not isinstance(waiting, int) or isinstance(waiting, bool) or waiting < 0:
		return "waiting is not a count"
	announce = body.get("announce")
	if not (announce is None or isinstance(announce, str)):
		return "announce is not text"
	if announce and not isinstance(body.get("announce_id"), str):
		return "an announcement needs an id"
	auto = body.get("auto")
	if auto is not None and not (isinstance(auto, dict) and auto.get("v") == 1):
		return "the usage page is not one"
	return _rounds_problem(body.get("rounds"), body.get("events", []), body.get("held_sessions"))


def _from_elsewhere(request: Request) -> JSONResponse | None:
	"""The bridge runs on this machine; nothing else has business here, a token
	or not."""
	if request.client is not None and request.client.host in _LOOPBACK:
		return None
	return JSONResponse({"error": "this machine only"}, status_code=403)


def build_pr_snapshot_route(inbox: PrInbox, registry, backend, logger):
	"""POST /pr/snapshot - the lists and rounds for the phone, and what newly waits
	on John, which is pushed only in away mode. The bridge takes 200 to mean it
	was announced, so a failed mirror answers 503 before anything is pushed."""
	async def snapshot(request: Request):
		refused = _from_elsewhere(request)
		if refused is not None:
			return refused
		raw = await request.body()
		if len(raw) > MAX_SNAPSHOT_BYTES:
			return JSONResponse({"error": "too large"}, status_code=400)
		try:
			body = json.loads(raw)
		except ValueError:
			return JSONResponse({"error": "not JSON"}, status_code=400)
		problem = snapshot_problem(body)
		if problem is not None:
			return JSONResponse({"error": problem}, status_code=400)
		announce, announce_id = body.pop("announce", None), body.pop("announce_id", None)
		rounds, events = body.pop("rounds", None), body.pop("events", [])
		# None from a bridge that has not read it, or is older than it.
		auto = body.pop("auto", None)
		# Before the mirror, which can take a while: the session may be ending its turn now.
		inbox.hold(body.pop("held_sessions", None))
		try:
			# First, so a line that opens a round finds it. Null: not read yet,
			# which says nothing of the ones there.
			if rounds is not None:
				await inbox.mirror_rounds(rounds, backend)
			if auto is not None:
				await inbox.mirror_auto(auto, backend)
			await inbox.mirror_lists(body, backend)
		except Exception as exc:
			await logger.surface_error(f"pr_inbox_write_error: {exc}")
			return JSONResponse({"error": "not mirrored"}, status_code=503)
		inbox.took(body)
		if announce and inbox.first_hearing(announce_id) and registry.global_away_mode:
			try:
				await backend.send_pr_push(announce, announce_id)
			except Exception as exc:
				await logger.surface_error(f"pr_push_error: {exc}")
		for event in events:
			if not inbox.first_event(event["id"]) or not registry.global_away_mode:
				continue
			key = event["key"]
			try:
				await backend.send_pr_push(event["text"].removeprefix(f"{key}: "), event["id"], title=key, target=f"round:{key}")
			except Exception as exc:
				await logger.surface_error(f"pr_push_error: {exc}")
		return JSONResponse({"ok": True})
	return snapshot


def build_pr_commands_route(inbox: PrInbox, backend, logger):
	"""GET /pr/commands - what the phone asked for since the last poll. Commands
	come only from RTDB entries the phone writes; no route creates one."""
	async def commands(request: Request):
		refused = _from_elsewhere(request)
		if refused is not None:
			return refused
		inbox.touch()
		try:
			await inbox.mirror_alive(backend)
		except Exception as exc:
			await logger.surface_error(f"pr_bridge_alive_write_error: {exc}")
		for command_id, why in inbox.expire():
			await tell_result(backend, logger, command_id, "refused", why)
		return JSONResponse({"instance": inbox.instance, "commands": inbox.take_commands()})
	return commands


async def tell_result(backend, logger, command_id: str, state: str, text: str) -> None:
	"""Tell the phone what became of a command that never reached the bridge."""
	await logger.info(f"pr_command_{state}: id={command_id} {text}")
	try:
		await backend.write_pr_result(command_id, state, text)
	except Exception as exc:
		await logger.surface_error(f"pr_result_write_error: {exc}")


def build_pr_result_route(inbox: PrInbox, backend, logger):
	"""POST /pr/commands/{id}/result - what became of a command the bridge was
	handed. One it was not handed is 404, and so is a second result: the bridge
	then stops sending it."""
	async def result(request: Request):
		refused = _from_elsewhere(request)
		if refused is not None:
			return refused
		command_id = request.path_params["id"]
		if not inbox.was_handed(command_id):
			return JSONResponse({"error": "unknown command"}, status_code=404)
		try:
			body = json.loads(await request.body())
		except ValueError:
			return JSONResponse({"error": "not JSON"}, status_code=400)
		if not isinstance(body, dict) or body.get("state") not in RESULT_STATES or not isinstance(body.get("text"), str):
			return JSONResponse({"error": "not a result"}, status_code=400)
		try:
			await backend.write_pr_result(command_id, body["state"], body["text"])
		except Exception as exc:
			await logger.surface_error(f"pr_result_write_error: {exc}")
			return JSONResponse({"error": "not mirrored"}, status_code=503)
		inbox.settled(command_id)
		await logger.info(f"pr_command_{body['state']}: id={command_id} {body['text']}")
		return JSONResponse({"ok": True})
	return result
