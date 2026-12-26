"""Questions the Claude Code mod holds open over HTTP: POST /sessions/{sid}/questions.

The ask_human handler runs in a task the server owns, so a question outlives the
request that asked it: whichever request with the same id is waiting when John
answers gets the reply. The question's Firebase request id is derived from the
session and the mod's own id for it, so after a service restart, which leaves
the question parked, the mod's next request finds it again instead of posting a
second card. An answer that comes while no request waits, since the mod may have
given up, reaches the session as a notice too.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import time
from dataclasses import dataclass

from server.gateway.parked import answered_notice
from server.gateway.pending_lifecycle import terminate_pending
from server.registry import PendingRequest

HELD_PREFIX = "q-"
# How long the reply to a finished question waits for a request that lost it on
# the way, and how long a withdrawn id stays refused.
KEPT_SECONDS = 900.0

WITHDRAWN_REPLY = json.dumps({"status": "withdrawn"})
# The question is still on the phone with nobody waiting on it: ask again with the same id.
PARKED_REPLY = json.dumps({"status": "parked"})


def held_request_id(cli_session_id: str, question_id: str) -> str:
	digest = hashlib.sha256(f"{cli_session_id}\n{question_id}".encode()).hexdigest()
	return f"{HELD_PREFIX}{digest[:12]}"


@dataclass
class _Open:
	task: asyncio.Task  # the reference that keeps the running ask alive
	outcome: asyncio.Future  # its reply; every waiting request shares it
	cli_session_id: str
	question: str
	waiting: int = 0  # the requests that would collect the reply now
	record: PendingRequest | None = None  # as the last request left it; a handoff gives it to another session


@dataclass
class _Kept:
	reply: str
	until: float
	cli_session_id: str | None = None
	notice: str | None = None  # queued for the session as well, to take back when the reply is handed out


class HeldQuestions:
	"""Both maps are keyed by held_request_id."""

	def __init__(self, ask, registry, session_registry, backend, logger, *, mono=time.monotonic) -> None:
		self._ask = ask
		self._registry = registry
		self._session_registry = session_registry
		self._backend = backend
		self._logger = logger
		self._mono = mono
		self._open: dict[str, _Open] = {}
		self._kept: dict[str, _Kept] = {}

	def wait_for(self, cli_session_id: str, question_id: str, *, question: str, suggestions, cwd: str) -> asyncio.Future:
		"""The question's reply to come, asking it first if nobody has. Cancelling
		or dropping the caller leaves the question open."""
		request_id = held_request_id(cli_session_id, question_id)
		if self.has_reply(request_id):
			return self._hand_out(self._kept[request_id])
		held = self._open.get(request_id)
		if held is None:
			held = self._start(request_id, cli_session_id, question, suggestions, cwd)
		return held.outcome

	@contextlib.contextmanager
	def waiting(self, cli_session_id: str, question_id: str):
		"""Entered by a request right after wait_for, for as long as it can still
		hand the reply on."""
		request_id = held_request_id(cli_session_id, question_id)
		held = self._open.get(request_id)
		if held is None:
			yield
			return
		held.waiting += 1
		try:
			yield
		finally:
			held.waiting -= 1
			held.record = self._record(request_id, cli_session_id) or held.record

	def has_reply(self, request_id: str) -> bool:
		self._prune()
		return request_id in self._kept

	async def withdraw(self, cli_session_id: str, question_id: str) -> bool:
		"""End the question as a cancelled tool call does, and refuse the id from
		now on. True when there was a question to end."""
		request_id = held_request_id(cli_session_id, question_id)
		self._kept[request_id] = _Kept(WITHDRAWN_REPLY, self._mono() + KEPT_SECONDS)
		held = self._open.get(request_id)
		ended = False
		if held is not None:
			ended = held.task.cancel()
			await asyncio.wait({held.outcome})
		# Parked, or left open by the ask because the service is stopping.
		record = self._record(request_id, cli_session_id)
		if record is not None:
			if await terminate_pending(self._registry, self._backend, self._logger, record, remember_resolved=True):
				ended = True
		return ended

	def note_answer(self, record, text: str, notice: str) -> None:
		"""John answered a parked question. Its next request gets the answer as
		the reply; notice tells the session meanwhile, in case none comes."""
		if record.background or not record.request_id.startswith(HELD_PREFIX):
			return
		self._keep(record.request_id, text, record.cli_session_id, notice)

	async def aclose(self, timeout: float = 5.0) -> None:
		"""Cancel every running ask. The service's stop flag must be up, so that
		they leave their questions for hydration to park. Bounded, so a stuck
		Firebase write cannot hang the shutdown."""
		tasks = [held.task for held in self._open.values()]
		for task in tasks:
			task.cancel()
		if tasks:
			await asyncio.wait(tasks, timeout=timeout)

	def _record(self, request_id: str, cli_session_id: str) -> PendingRequest | None:
		for record in self._registry.all_pending():
			if record.request_id == request_id and record.cli_session_id == cli_session_id and not record.background:
				return record
		return None

	def _start(self, request_id: str, cli_session_id: str, question: str, suggestions, cwd: str) -> _Open:
		task = asyncio.create_task(
			self._run(question, suggestions, request_id, cli_session_id, cwd), name=f"held_question:{request_id}",
		)
		held = _Open(task, asyncio.get_running_loop().create_future(), cli_session_id, question)
		self._open[request_id] = held
		# A callback, since a task cancelled before its first step runs none of its own code.
		task.add_done_callback(lambda done: self._ended(request_id, held))
		return held

	async def _run(self, question: str, suggestions, request_id: str, cli_session_id: str, cwd: str) -> str:
		try:
			return await self._ask(
				question, "Claude", suggestions=suggestions, request_id=request_id,
				cli_session_id=cli_session_id, cwd=cwd,
			)
		except Exception as exc:
			await self._logger.surface_error(f"held_question_failed: request_id={request_id} {exc!r}")
			return f"ERROR: {exc}"

	def _ended(self, request_id: str, held: _Open) -> None:
		del self._open[request_id]
		reply = WITHDRAWN_REPLY if held.task.cancelled() else held.task.result()
		if reply != PARKED_REPLY:
			session_id, notice = None, None
			if held.waiting == 0 and not reply.startswith(('{"status":', "ERROR:")):
				session_id = held.record.cli_session_id if held.record is not None else held.cli_session_id
				notice = answered_notice(held.question, reply)
				self._session_registry.queue_notice(session_id, notice)
			self._keep(request_id, reply, session_id, notice)
		held.outcome.set_result(reply)

	def _keep(self, request_id: str, reply: str, cli_session_id: str | None = None, notice: str | None = None) -> None:
		"""The first reply stands: a withdrawal is not undone by an answer that crossed it."""
		self._prune()
		self._kept.setdefault(request_id, _Kept(reply, self._mono() + KEPT_SECONDS, cli_session_id, notice))

	def _hand_out(self, kept: _Kept) -> asyncio.Future:
		if kept.notice is not None:
			self._session_registry.drop_notice(kept.cli_session_id, kept.notice)
			kept.notice = None
		outcome = asyncio.get_running_loop().create_future()
		outcome.set_result(kept.reply)
		return outcome

	def _prune(self) -> None:
		now = self._mono()
		for request_id in [request_id for request_id, kept in self._kept.items() if now >= kept.until]:
			del self._kept[request_id]
