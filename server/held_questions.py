"""Questions the Claude Code mod holds open over HTTP: POST /sessions/{sid}/questions.

The ask_human handler runs in a task the server owns, so a question outlives the
request that asked it: whichever request with the same id is waiting when John
answers gets the reply. The question's Firebase request id is derived from the
session and the mod's own id for it, so after a service restart, which leaves
the question parked, the mod's next request finds it again instead of posting a
second card. An answer that comes while no request waits, since the mod may have
given up, reaches the session as a notice too, and so does an end without one:
the mod told the agent to wait for the answer and not to ask again.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import time
from dataclasses import dataclass

from server.gateway.handlers import _terminal_envelope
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


def parked_question(registry, conversation_id: str, cli_session_id: str) -> PendingRequest | None:
	"""The session's parked question of the mod's in this conversation. An agent's
	own parked ask is none."""
	return next((
		r for r in registry.pending_for_conversation(conversation_id)
		if r.cli_session_id == cli_session_id and r.future is None and not r.background and r.request_id.startswith(HELD_PREFIX)
	), None)


def closed_notice(question: str | None, reply: str) -> str | None:
	"""What the session is told of a question that ended with this terminal reply
	instead of an answer. None for an end that needs no word: the question was
	withdrawn or its session ended, or John force-ended the conversation."""
	closed = f"Your earlier question '{question or '(question unavailable)'}' closed without an answer: "
	if reply.startswith("ERROR:"):
		why = reply.removeprefix("ERROR:").strip().rstrip(".")
	else:
		end = json.loads(reply)
		if end["status"] == "withdrawn" or end.get("cause") == "force-ended":
			return None
		if end["status"] == "superseded":
			return closed + "a newer question from this session replaced it."
		if end["status"] == "timeout":
			why = "John did not reply in time"
		elif end.get("cause", "").startswith("combined into"):
			why = "the conversation it was asked in was combined into another"
		else:
			why = reply
	return f"{closed}{why}. Ask it again if you still need the answer."


@dataclass
class _Open:
	task: asyncio.Task  # the reference that keeps the running ask alive
	outcome: asyncio.Future  # its reply; every waiting request shares it
	cli_session_id: str
	question: str
	waiting: int = 0  # the requests that would collect the reply now
	record: PendingRequest | None = None  # as the last request left it; a handoff gives it to another session
	told: bool = False  # the answer reaches the session another way, so it needs no notice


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
		self._closing = False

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
			held.record = next(iter(self._records(request_id)), None)

	def has_reply(self, request_id: str) -> bool:
		self._prune()
		return request_id in self._kept

	def is_over(self, request_id: str) -> bool:
		"""Read by ask_human before it asks: the question already has its reply,
		or nobody will be here to wait for one."""
		return self._closing or self.has_reply(request_id)

	async def withdraw(self, cli_session_id: str, question_id: str) -> bool:
		"""End the question as a cancelled tool call does, and refuse the id from
		now on. True when an open question ended without a reply."""
		request_id = held_request_id(cli_session_id, question_id)
		self._prune()
		self._kept[request_id] = _Kept(WITHDRAWN_REPLY, self._mono() + KEPT_SECONDS)
		held = self._open.get(request_id)
		ended = False
		if held is not None:
			self._cancel(request_id, held)
			await asyncio.wait({held.outcome})
			ended = held.outcome.result() == WITHDRAWN_REPLY
		# Parked, or left open by the ask because the service is stopping.
		for record in self._records(request_id):
			if await terminate_pending(self._registry, self._backend, self._logger, record, remember_resolved=True):
				ended = True
		return ended

	def note_answer(self, record, text: str, notice: str | None) -> None:
		"""John answered a question, just resolved, or closed a parked one with a
		message, and its session is told apart from the reply: by notice, queued
		for it in case no request comes, or with None in a way that is not taken
		back. A parked question's next request gets the words as the reply."""
		if record.background or not record.request_id.startswith(HELD_PREFIX):
			return
		if record.future is None:
			self._keep(record.request_id, text, record.cli_session_id, notice)
		elif (held := self._open.get(record.request_id)) is not None:
			held.told = True

	def note_closed(self, record, sentinel: str) -> None:
		"""A parked question, just popped, ended without an answer. No ask runs to
		report it, so the session is told here, and the question's next request
		gets the end as its reply instead of asking John anew."""
		if record.background or record.future is not None or not record.request_id.startswith(HELD_PREFIX):
			return
		if self._records(record.request_id):
			return  # still open in another conversation
		reply = _terminal_envelope(sentinel)
		notice = closed_notice(record.question, reply)
		if notice is not None:
			self._session_registry.queue_notice(record.cli_session_id, notice)
		self._keep(record.request_id, reply, record.cli_session_id, notice)

	async def aclose(self, timeout: float = 5.0) -> None:
		"""End every running ask. The service's stop flag must be up, so that
		they leave their questions for hydration to park. Bounded, so a stuck
		Firebase write cannot hang the shutdown."""
		self._closing = True
		tasks = [held.task for held in self._open.values()]
		for request_id, held in self._open.items():
			self._cancel(request_id, held)
		if tasks:
			await asyncio.wait(tasks, timeout=timeout)

	def _cancel(self, request_id: str, held: _Open) -> None:
		"""Cancel the ask, unless it is already ending: no shield keeps a second
		cancel out of its cleanup, which would leave the card on the phone. An
		ending ask has popped its question's record, or was cancelled here. One
		that has not registered its question yet finds is_over, and ends."""
		if any(r.future is not None for r in self._records(request_id)) and not held.task.cancelling():
			held.task.cancel()

	def _records(self, request_id: str) -> list[PendingRequest]:
		"""The question's open records, a live one first. There is one as a rule,
		but nothing in the registry keeps an id from standing in two conversations."""
		found = [r for r in self._registry.all_pending() if r.request_id == request_id and not r.background]
		return sorted(found, key=lambda r: r.future is None)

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
		kept = self._kept.get(request_id)
		withdrawn = kept is not None and kept.reply == WITHDRAWN_REPLY
		if reply == PARKED_REPLY and withdrawn:
			reply = WITHDRAWN_REPLY
		if reply != PARKED_REPLY:
			session_id, notice = None, None
			if held.waiting == 0 and not held.told:
				record = held.record
				session_id = record.cli_session_id if record is not None else held.cli_session_id
				notice = self._end_notice(held, reply, withdrawn)
				if notice is not None:
					self._session_registry.queue_notice(session_id, notice)
			self._keep(request_id, reply, session_id, notice)
		held.outcome.set_result(reply)

	@staticmethod
	def _end_notice(held: _Open, reply: str, withdrawn: bool) -> str | None:
		answered = held.record is not None and held.record.answered
		# John's own words may start like an error of the ask's.
		if reply.startswith('{"status":') or (reply.startswith("ERROR:") and not answered):
			return None if withdrawn else closed_notice(held.question, reply)
		# A message that closed the question instead of answering it says so itself.
		return answered_notice(held.question, reply) if held.record is None or answered else reply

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
