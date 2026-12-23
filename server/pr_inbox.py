"""The phone's pull request lists, as the PR bridge (bridge/) reads them from
cerebro. The service has neither John's Bitbucket sign-in nor his files, so the
bridge, which runs as him, posts one snapshot here; it is mirrored to RTDB
`pr_inbox`, and the bridge's polls collect what the phone asked for."""

from __future__ import annotations

import json
import time
import uuid

from starlette.requests import Request
from starlette.responses import JSONResponse

from server.clock import now_iso

# A bridge that has not polled for this long is taken for gone; it polls every 2 s.
BRIDGE_SILENT_SECONDS = 120.0
MAX_SNAPSHOT_BYTES = 1024 * 1024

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
		self._refresh = False
		self._commit: str | None = None
		self._mirrored_alive: bool | None = None
		self._heard: str | None = None

	def touch(self) -> None:
		self._last_poll = self._clock()

	def alive(self) -> bool:
		since = self._started if self._last_poll is None else self._last_poll
		return self._clock() - since <= BRIDGE_SILENT_SECONDS

	def push_refresh(self) -> None:
		self._refresh = True

	def take_commands(self) -> list[dict]:
		refresh, self._refresh = self._refresh, False
		return [{"action": "refresh"}] if refresh else []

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
	return None


def _from_elsewhere(request: Request) -> JSONResponse | None:
	"""The bridge runs on this machine; nothing else has business here, a token
	or not."""
	if request.client is not None and request.client.host in _LOOPBACK:
		return None
	return JSONResponse({"error": "this machine only"}, status_code=403)


def build_pr_snapshot_route(inbox: PrInbox, registry, backend, logger):
	"""POST /pr/snapshot - the lists for the phone, and what newly waits on John,
	which is pushed only in away mode. The bridge takes 200 to mean it was
	announced, so a failed mirror answers 503 before anything is pushed."""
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
		try:
			await backend.write_pr_inbox({
				"body": json.dumps(body, ensure_ascii=False), "waiting": body["waiting"],
				"published_at": now_iso(), "bridge_alive": True,
			})
		except Exception as exc:
			await logger.surface_error(f"pr_inbox_write_error: {exc}")
			return JSONResponse({"error": "not mirrored"}, status_code=503)
		inbox.took(body)
		if announce and inbox.first_hearing(announce_id) and registry.global_away_mode:
			try:
				await backend.send_pr_push(announce, announce_id)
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
		return JSONResponse({"instance": inbox.instance, "commands": inbox.take_commands()})
	return commands
