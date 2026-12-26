"""Questions the mod holds open over HTTP (server/held_questions.py) and its
notices, driven through the route functions, the real ask_human and notify_human
handlers and the path a phone answer takes."""

import asyncio
import json
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock

import pytest
from starlette.requests import Request

from server.config import Config
from server.gateway import build_tool_handlers
from server.gateway.dispatch import resolve_open_question
from server.gateway.pending_lifecycle import park_pending
from server.held_questions import KEPT_SECONDS, HeldQuestions, held_request_id
from server.logging_jsonl import JsonlLogger
from server.main import (
	_build_away_mode_route,
	_build_fastmcp,
	_build_inbox_route,
	_build_notify_route,
	_build_question_withdraw_route,
	_build_questions_route,
)
from server.member_lifecycle import make_member_dormant
from server.registry import Registry
from server.service_stop import ServiceStop
from server.session_registry import SessionRegistry
from tests.conftest import make_active_conversation
from tests.test_approvals_routes import _request
from tests.test_gateway_notify_human import RecordingBackend

_AT_DESK = "ERROR: John is at his desk. Ask this question via the terminal."


class _Backend(RecordingBackend):
	"""write_gate, cancel_gate and remove_gate hold the question write, the
	card's cancel and the record removal until set."""

	def __init__(self) -> None:
		super().__init__()
		self.cancelled = []
		self.removed = []
		self.writing = 0
		self.cancelling = 0
		self.write_gate = None
		self.cancel_gate = None
		self.remove_gate = None

	async def write_conversation_message(self, conv_id, sender_or_message, message_type=None, text=None, **kwargs):
		if message_type == "question" and self.write_gate is not None:
			self.writing += 1
			await self.write_gate.wait()
		return await super().write_conversation_message(conv_id, sender_or_message, message_type, text, **kwargs)

	async def mark_question_cancelled(self, conversation_id, request_id):
		self.cancelling += 1
		if self.cancel_gate is not None:
			await self.cancel_gate.wait()
		self.cancelled.append(request_id)

	async def remove_pending_question_record(self, conversation_id, request_id):
		if self.remove_gate is not None:
			await self.remove_gate.wait()
		self.removed.append(request_id)

	async def delete_response_slot(self, slot):
		pass


class _Mono:
	def __init__(self) -> None:
		self.t = 1000.0

	def __call__(self) -> float:
		return self.t


class _Service:
	"""One life of the service: the session s1 is in conv-1, s2 in conv-2."""

	def __init__(self, tmp_path, backend=None, *, away=True, timeout_seconds=60) -> None:
		self.backend = backend or _Backend()
		self.registry = Registry()
		self.registry.global_away_mode = away
		self.sessions = SessionRegistry()
		self.registry.sessions = self.sessions
		for sid, conv_id in (("s1", "conv-1"), ("s2", "conv-2")):
			self.sessions.record_session_start(sid, cwd="C:/Work/X")
			self.registry.conversations[conv_id] = make_active_conversation(conv_id, sid)
			self.registry.bind_session(sid, conv_id)
		config = Config(
			host="127.0.0.1", port=9876, timeout_seconds=timeout_seconds, log_path=str(tmp_path / "log.jsonl"),
		)
		self.logger = JsonlLogger(config.log_path)
		self.stop = ServiceStop()
		self.mono = _Mono()
		self.handlers = build_tool_handlers(
			config, self.registry, self.backend, self.logger, session_registry=self.sessions, stop=self.stop,
		)
		self.held = HeldQuestions(
			self.handlers.ask_human, self.registry, self.sessions, self.backend, self.logger, mono=self.mono,
		)
		self.registry.held_questions = self.held
		self._ask_route = _build_questions_route(self.held, self.stop)
		self._withdraw_route = _build_question_withdraw_route(self.held)
		self._notify_route = _build_notify_route(self.handlers)

	def ask(self, question_id="toolu_1-0", *, sid="s1", question="Ship it?", gone=None, **extra) -> asyncio.Task:
		body = {"id": question_id, "question": question, "cwd": "C:/Work/X", **extra}
		return asyncio.create_task(self._ask_route(_request(body, gone or asyncio.Event(), {"sid": sid})))

	async def withdraw(self, question_id="toolu_1-0", *, sid="s1"):
		response = await self._withdraw_route(_request({"id": question_id}, asyncio.Event(), {"sid": sid}))
		return response.status_code, json.loads(response.body)

	async def notify(self, body, *, sid="s1"):
		response = await self._notify_route(_request(body, asyncio.Event(), {"sid": sid}))
		return response.status_code, json.loads(response.body)

	def record(self, question_id="toolu_1-0", *, sid="s1", conv_id="conv-1"):
		return self.registry.find_by_request_id(conv_id, held_request_id(sid, question_id))

	async def open(self, question_id="toolu_1-0", *, sid="s1", conv_id="conv-1"):
		"""Waits until the question is on the phone, its pending_questions record
		included, and its ask awaits the answer: until then ask_human still writes
		its log lines, and a cancel there withdraws the card even on a stop."""
		request_id = held_request_id(sid, question_id)

		def awaited() -> bool:
			record = self.record(question_id, sid=sid, conv_id=conv_id)
			return record is not None and record.future is not None and bool(record.future._callbacks)

		await _until(lambda: awaited() and any(r["request_id"] == request_id for r in self.backend.pending_question_records))

	async def answer(self, text, question_id="toolu_1-0", *, sid="s1", conv_id="conv-1") -> bool:
		return await resolve_open_question(
			self.registry, self.backend, self.logger, self.sessions, conv_id, held_request_id(sid, question_id), text,
		)

	def restarted(self, tmp_path, **kwargs) -> "_Service":
		"""The next life: the pending_questions records left open come back parked."""
		after = _Service(tmp_path, self.backend, **kwargs)
		for r in self.backend.pending_question_records:
			if r["request_id"] not in self.backend.cancelled + self.backend.removed:
				after.registry.add_parked(
					r["conversation_id"], r["cli_session_id"], r["sender"], r["request_id"], msg_id=r["msg_id"],
					question=r["question_text"], started_at=datetime.fromisoformat(r["asked_at"]),
				)
		return after


async def _until(condition) -> None:
	for _ in range(400):
		if condition():
			return
		await asyncio.sleep(0.005)
	raise AssertionError("condition never came true")


async def _answered(request: asyncio.Task):
	response = await asyncio.wait_for(request, 3)
	return response.status_code, json.loads(response.body)


@pytest.mark.asyncio
async def test_the_phone_answer_reaches_the_waiting_request(tmp_path):
	service = _Service(tmp_path)
	request = service.ask(suggestions=["Yes", "No"])
	await service.open()
	(card,) = [m for m in service.backend.channel_messages if m["message_type"] == "question"]
	assert (card["sender"], card["content"], card["suggestions"], card["session_id"]) == (
		"Claude", "Ship it?", ["Yes", "No"], "s1")
	assert card["request_id"] == held_request_id("s1", "toolu_1-0")
	await service.answer("Yes")
	assert await _answered(request) == (200, {"reply": "Yes"})


def test_the_request_id_is_derived_from_the_session_and_the_question():
	request_id = held_request_id("s1", "toolu_1-0")
	assert request_id == "q-76f1a04567e6"
	assert request_id != held_request_id("s2", "toolu_1-0")
	assert request_id != held_request_id("s1", "toolu_1-1")


@pytest.mark.asyncio
async def test_a_dropped_request_leaves_the_question_open_for_the_next_one(tmp_path):
	service = _Service(tmp_path)
	gone = asyncio.Event()
	dropped = service.ask(gone=gone)
	await service.open()
	gone.set()
	await asyncio.wait_for(dropped, 3)
	assert service.record().future is not None
	again = service.ask()
	await asyncio.sleep(0.02)
	await service.answer("Yes")
	assert await _answered(again) == (200, {"reply": "Yes"})
	assert len(service.backend.sent_questions) == 1
	assert service.backend.cancelled == []


@pytest.mark.asyncio
async def test_a_reply_that_was_lost_on_the_way_is_given_again_for_fifteen_minutes(tmp_path):
	service = _Service(tmp_path)
	request = service.ask()
	await service.open()
	await service.answer("Yes")
	await _answered(request)
	service.mono.t += KEPT_SECONDS - 1
	assert await _answered(service.ask()) == (200, {"reply": "Yes"})
	assert len(service.backend.sent_questions) == 1
	service.mono.t += 2
	asked_anew = service.ask()
	await _until(lambda: len(service.backend.sent_questions) == 2)
	await service.answer("No")
	assert await _answered(asked_anew) == (200, {"reply": "No"})


_RID = held_request_id("s1", "toolu_1-0")
_NOTICE = "John answered your earlier question 'Ship it?': Yes"


async def _open_with_nobody_waiting(service) -> None:
	gone = asyncio.Event()
	dropped = service.ask(gone=gone)
	await service.open()
	gone.set()
	await asyncio.wait_for(dropped, 3)


async def _ended(service) -> None:
	request_id = held_request_id("s1", "toolu_1-0")
	await _until(lambda: service.held.has_reply(request_id))


@pytest.mark.asyncio
async def test_an_answer_nobody_waits_for_is_queued_as_a_notice_until_a_request_collects_it(tmp_path):
	service = _Service(tmp_path)
	await _open_with_nobody_waiting(service)
	await service.answer("Yes")
	await _ended(service)
	assert service.sessions.get("s1").pending_notices == [_NOTICE]
	assert await _answered(service.ask()) == (200, {"reply": "Yes"})
	assert service.sessions.get("s1").pending_notices == []


@pytest.mark.asyncio
async def test_an_answer_after_the_stop_released_its_request_is_queued_as_a_notice(tmp_path):
	service = _Service(tmp_path)
	request = service.ask()
	await service.open()
	service.stop.raise_()
	assert await _answered(request) == (503, {})
	await service.answer("Yes")
	await _ended(service)
	assert service.sessions.pop_notices("s1") == [_NOTICE]


@pytest.mark.asyncio
async def test_a_request_whose_hold_failed_no_longer_counts_as_waiting(tmp_path):
	service = _Service(tmp_path)
	request = service.ask()
	await service.open()
	request.cancel()
	with pytest.raises(asyncio.CancelledError):
		await request
	await service.answer("Yes")
	await _ended(service)
	assert service.sessions.pop_notices("s1") == [_NOTICE]


@pytest.mark.asyncio
async def test_an_answer_that_waiting_requests_collect_queues_no_notice(tmp_path):
	service = _Service(tmp_path)
	first = service.ask()
	await service.open()
	second = service.ask()
	await asyncio.sleep(0.02)
	await service.answer("Yes")
	assert await _answered(first) == (200, {"reply": "Yes"})
	assert await _answered(second) == (200, {"reply": "Yes"})
	assert service.sessions.pop_notices("s1") == []


@pytest.mark.asyncio
async def test_an_answer_collected_by_the_request_after_a_dropped_one_queues_no_notice(tmp_path):
	service = _Service(tmp_path)
	await _open_with_nobody_waiting(service)
	second = service.ask()
	await asyncio.sleep(0.02)
	await service.answer("Yes")
	assert await _answered(second) == (200, {"reply": "Yes"})
	assert service.sessions.pop_notices("s1") == []


@pytest.mark.asyncio
async def test_an_old_request_dropping_while_its_replacement_waits_queues_no_notice(tmp_path):
	service = _Service(tmp_path)
	gone = asyncio.Event()
	first = service.ask(gone=gone)
	await service.open()
	second = service.ask()
	await asyncio.sleep(0.02)
	gone.set()
	await asyncio.wait_for(first, 3)
	await service.answer("Yes")
	assert await _answered(second) == (200, {"reply": "Yes"})
	assert service.sessions.pop_notices("s1") == []


_CLOSED = "Your earlier question 'Ship it?' closed without an answer: "
_AGAIN = " Ask it again if you still need the answer."
_TIMED_OUT = _CLOSED + "John did not reply in time." + _AGAIN
_REPLACED = _CLOSED + "a newer question from this session replaced it."
_COMBINED = _CLOSED + "the conversation it was asked in was combined into another." + _AGAIN


async def _next_question(service) -> asyncio.Task:
	"""The session asks John something else, which supersedes an open question."""
	newer = asyncio.create_task(service.handlers.ask_human("Merge it?", "Claude", cli_session_id="s1", cwd="C:/Work/X"))
	await _until(lambda: any(p.question == "Merge it?" for p in service.registry.all_pending()))
	return newer


async def _combine(service) -> None:
	await service.handlers.combine_conversations("conv-1", "conv-2", cli_session_id="s2", cwd="C:/Work/X")


@pytest.mark.asyncio
async def test_a_question_that_times_out_with_nobody_waiting_is_told_until_a_request_collects_it(tmp_path):
	service = _Service(tmp_path, timeout_seconds=0.2)
	await _open_with_nobody_waiting(service)
	await _ended(service)
	assert service.sessions.get("s1").pending_notices == [_TIMED_OUT]
	assert await _answered(service.ask()) == (200, {"reply": '{"status": "timeout"}'})
	assert service.sessions.get("s1").pending_notices == []


@pytest.mark.asyncio
async def test_a_question_superseded_with_nobody_waiting_is_told(tmp_path):
	service = _Service(tmp_path)
	await _open_with_nobody_waiting(service)
	newer = await _next_question(service)
	await _ended(service)
	assert service.sessions.pop_notices("s1") == [_REPLACED]
	newer.cancel()


@pytest.mark.asyncio
async def test_a_question_whose_conversation_is_combined_with_nobody_waiting_is_told(tmp_path):
	service = _Service(tmp_path)
	await _open_with_nobody_waiting(service)
	await _combine(service)
	await _ended(service)
	assert service.sessions.pop_notices("s1") == [_COMBINED]


@pytest.mark.asyncio
async def test_a_question_that_fails_with_nobody_waiting_is_told_with_its_error(tmp_path):
	service = _Service(tmp_path, away=False)
	service.held.wait_for("s1", "toolu_1-0", question="Ship it?", suggestions=None, cwd="")
	await _ended(service)
	assert service.sessions.pop_notices("s1") == [
		_CLOSED + "John is at his desk. Ask this question via the terminal." + _AGAIN]


@pytest.mark.asyncio
async def test_an_end_that_a_waiting_request_collects_is_not_told(tmp_path):
	service = _Service(tmp_path, timeout_seconds=0.2)
	assert await _answered(service.ask()) == (200, {"reply": '{"status": "timeout"}'})
	assert service.sessions.pop_notices("s1") == []


@pytest.mark.asyncio
async def test_an_answer_that_reads_like_an_error_is_an_answer(tmp_path):
	service = _Service(tmp_path)
	await _open_with_nobody_waiting(service)
	await service.answer("ERROR: is what the build says")
	await _ended(service)
	assert service.sessions.pop_notices("s1") == [
		"John answered your earlier question 'Ship it?': ERROR: is what the build says"]


@pytest.mark.asyncio
@pytest.mark.parametrize("parked", [False, True])
async def test_a_question_john_force_ended_stays_quiet(tmp_path, parked):
	from server.gateway.dispatch import handle_force_end
	service = _Service(tmp_path)
	await _open_with_nobody_waiting(service)
	if parked:
		await park_pending(service.registry, service.logger, service.record())
	await handle_force_end(service.registry, "conv-1", service.backend, service.logger)
	await _ended(service)
	assert await _answered(service.ask()) == (200, {"reply": '{"status": "conversation_ended", "cause": "force-ended"}'})
	assert service.sessions.pop_notices("s1") == []


@pytest.mark.asyncio
@pytest.mark.parametrize("parked", [False, True])
async def test_the_end_of_the_session_stays_quiet(tmp_path, parked):
	from server.cli_session_end import end_pendings
	service = _Service(tmp_path)
	await _open_with_nobody_waiting(service)
	if parked:
		await park_pending(service.registry, service.logger, service.record())
	await end_pendings(service.registry, service.backend, service.logger, "conv-1", "s1", permanent=True)
	await _until(lambda: not service.held._open and service.backend.cancelled == [_RID])
	assert service.sessions.pop_notices("s1") == []


async def _expire(service) -> None:
	from server.gateway.dispatch import _parked_sweep_once
	later = datetime.now(timezone.utc) + timedelta(hours=73)
	assert await _parked_sweep_once(service.registry, service.backend, service.logger, max_age_hours=72, now=later) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("end, reply, notice", [
	(_expire, {"status": "timeout"}, _TIMED_OUT),
	(_next_question, {"status": "superseded"}, _REPLACED),
	(_combine, {"status": "conversation_ended", "cause": "combined into conv-2; re-ask your question there"}, _COMBINED),
])
async def test_a_parked_question_that_ends_without_an_answer_is_told_and_not_asked_again(tmp_path, end, reply, notice):
	service = _Service(tmp_path)
	service.registry.add_parked("conv-1", "s1", "Claude", _RID, msg_id="m1", question="Ship it?")
	newer = await end(service)
	assert service.sessions.get("s1").pending_notices == [notice]
	cards = len(service.backend.sent_questions)
	status, body = await _answered(service.ask())
	assert (status, json.loads(body["reply"])) == (200, reply)
	assert service.sessions.get("s1").pending_notices == []
	assert len(service.backend.sent_questions) == cards
	if newer is not None:
		newer.cancel()


@pytest.mark.asyncio
async def test_the_end_of_a_parked_twin_leaves_the_live_question_its_answer(tmp_path):
	service = _Service(tmp_path)
	await _open_with_nobody_waiting(service)
	service.registry.add_parked("conv-0", "s1", "Claude", _RID, msg_id="m0", question="Ship it?")
	await _expire(service)
	assert service.sessions.pop_notices("s1") == []
	await service.answer("Yes")
	await _until(lambda: service.sessions.get("s1").pending_notices == [_NOTICE])


@pytest.mark.asyncio
async def test_the_end_of_an_agent_s_own_parked_question_is_not_told(tmp_path):
	service = _Service(tmp_path)
	service.registry.add_parked("conv-1", "s1", "Claude", "abcd1234", msg_id="m1", question="Ship it?")
	await _expire(service)
	assert service.sessions.pop_notices("s1") == []


@pytest.mark.asyncio
async def test_a_withdrawn_question_that_was_timing_out_is_not_told(tmp_path):
	service = _Service(tmp_path, timeout_seconds=0.2)
	service.backend.cancel_gate = asyncio.Event()
	await _open_with_nobody_waiting(service)
	await _until(lambda: service.backend.cancelling == 1)
	withdrawal = asyncio.create_task(service.withdraw())
	await asyncio.sleep(0.02)
	service.backend.cancel_gate.set()
	await withdrawal
	assert service.sessions.pop_notices("s1") == []


async def _pending_ask(service, sid="s1") -> tuple[bool, bool]:
	"""What the inbox and GET /away-mode say of the session's question."""
	inbox = await _build_inbox_route(service.registry, service.sessions, service.backend, service.logger)(
		_request({}, asyncio.Event(), {"sid": sid}))
	away = await _build_away_mode_route(service.registry)(
		Request({"type": "http", "method": "GET", "headers": [], "query_string": f"session_id={sid}".encode()}))
	return json.loads(inbox.body)["pending_ask"], json.loads(away.body)["pending_ask"]


@pytest.mark.asyncio
async def test_a_question_parked_after_the_bridge_gave_up_still_ends_the_turn(tmp_path):
	before = _Service(tmp_path)
	await _open_with_nobody_waiting(before)
	assert await _pending_ask(before) == (True, True)
	before.stop.raise_()
	await before.held.aclose()
	after = before.restarted(tmp_path)
	assert after.record().future is None
	assert await _pending_ask(after) == (True, True)
	assert await _pending_ask(after, "s2") == (False, False)
	await after.answer("Yes")
	assert await _pending_ask(after) == (False, False)


@pytest.mark.asyncio
async def test_a_bridge_s_question_in_a_conversation_the_session_left_does_not_end_the_turn(tmp_path):
	service = _Service(tmp_path)
	await _convened_while_parked(service)
	assert await _pending_ask(service) == (False, False)
	service.ask()
	await _until(lambda: any(p.future is not None for p in service.registry.all_pending()))
	assert await _pending_ask(service) == (False, False)


async def _to_everyone(service, text) -> str:
	from server.inbound import INTERJECT_PREFIX, deliver_human_message
	await deliver_human_message(service.registry, service.backend, service.sessions, service.logger, "conv-1", text)
	return INTERJECT_PREFIX + text


async def _to_the_session(service, text) -> str:
	from server.inbound import deliver_to_session
	await deliver_to_session(service.registry, service.backend, service.sessions, service.logger, "conv-1", "s1", text)
	return text


@pytest.mark.asyncio
@pytest.mark.parametrize("deliver", [_to_everyone, _to_the_session])
async def test_a_message_closes_a_parked_question_of_the_bridge(tmp_path, deliver):
	service = _Service(tmp_path)
	await _open_with_nobody_waiting(service)
	await park_pending(service.registry, service.logger, service.record())
	assert await _pending_ask(service) == (True, True)
	service.record().notices.append("convened")
	told = await deliver(service, "Forget that")
	assert service.sessions.get("s1").pending_notices == ["convened", told]
	assert service.backend.cancelled == [_RID]
	assert service.registry.was_recently_resolved("conv-1", _RID)
	assert await _answered(service.ask()) == (200, {"reply": told})
	assert service.sessions.pop_notices("s1") == ["convened"]
	assert len(service.backend.sent_questions) == 1
	assert await _pending_ask(service) == (False, False)


@pytest.mark.asyncio
@pytest.mark.parametrize("deliver", [_to_everyone, _to_the_session])
async def test_a_message_leaves_an_agent_s_own_parked_question_open(tmp_path, deliver):
	service = _Service(tmp_path)
	service.registry.add_parked("conv-1", "s1", "Claude", "abcd1234", msg_id="m1", question="Ship it?")
	await deliver(service, "Forget that")
	assert service.registry.find_by_request_id("conv-1", "abcd1234") is not None
	assert service.backend.cancelled == []
	(notice,) = service.sessions.pop_notices("s1")
	assert notice.endswith("Forget that") and "interjected" not in notice


@pytest.mark.asyncio
@pytest.mark.parametrize("deliver", [_to_everyone, _to_the_session])
async def test_a_message_that_wakes_a_wait_closes_a_parked_question_and_is_told_once(tmp_path, deliver):
	service = _Service(tmp_path)
	service.registry.add_parked("conv-1", "s1", "Claude", _RID, msg_id="m1", question="Ship it?")
	conv = service.registry.conversations["conv-1"]
	woken = asyncio.get_running_loop().create_future()
	conv.wait_queue.append({
		"member": conv.members_active["s1"], "future": woken, "waiting_kind": "msg_and_await", "block_position": 0.0,
	})
	told = await deliver(service, "Forget that")
	assert "Forget that" in woken.result()
	assert service.sessions.pop_notices("s1") == []
	assert service.backend.cancelled == [_RID]
	assert await _answered(service.ask()) == (200, {"reply": told})


@pytest.mark.asyncio
async def test_a_message_closes_the_parked_question_of_a_lost_session(tmp_path):
	service = _Service(tmp_path)
	service.registry.add_parked("conv-1", "s1", "Claude", _RID, msg_id="m1", question="Ship it?")
	await make_member_dormant(
		service.registry, "s1", reason="lost", message_for=lambda m: "lost", now=lambda: "2026-12-26T12:00:00+00:00",
	)
	told = await _to_everyone(service, "Forget that")
	assert service.sessions.pop_notices("s1") == [told]
	assert service.registry.pending_count == 0 and service.backend.cancelled == [_RID]


@pytest.mark.asyncio
async def test_an_agent_s_own_parked_question_and_a_background_one_do_not_end_the_turn(tmp_path):
	service = _Service(tmp_path)
	service.registry.add_parked("conv-1", "s1", "Claude", "abcd1234", msg_id="m1", question="Ship it?")
	service.registry.add_background("conv-1", "s1", "Claude", "q-background", question="Later?")
	assert await _pending_ask(service) == (False, False)


@pytest.mark.asyncio
async def test_a_withdrawal_with_nobody_waiting_queues_no_notice(tmp_path):
	service = _Service(tmp_path)
	await _open_with_nobody_waiting(service)
	assert await service.withdraw() == (200, {"withdrawn": True})
	assert service.sessions.pop_notices("s1") == []


@pytest.mark.asyncio
async def test_a_message_that_closes_a_question_nobody_waits_for_is_not_called_an_answer(tmp_path):
	from server.inbound import INTERJECT_PREFIX, deliver_human_message
	service = _Service(tmp_path)
	await _open_with_nobody_waiting(service)
	await deliver_human_message(service.registry, service.backend, service.sessions, service.logger, "conv-1", "Stop that")
	await _ended(service)
	assert service.sessions.get("s1").pending_notices == [INTERJECT_PREFIX + "Stop that"]
	assert await _answered(service.ask()) == (200, {"reply": INTERJECT_PREFIX + "Stop that"})
	assert service.sessions.get("s1").pending_notices == []


@pytest.mark.asyncio
async def test_after_a_handoff_the_notice_goes_to_the_session_that_took_over(tmp_path):
	from server.handoff import succeed
	service = _Service(tmp_path)
	await _open_with_nobody_waiting(service)
	service.sessions.record_session_start("s3", cwd="C:/Work/X")
	assert await succeed(service.registry, service.sessions, AsyncMock(), service.logger, old="s1", new="s3") is not None
	await service.answer("Yes")
	await _ended(service)
	assert service.sessions.pop_notices("s3") == [_NOTICE]
	assert service.sessions.pop_notices("s1") == []


@pytest.mark.asyncio
async def test_withdrawing_a_question_cancels_its_card(tmp_path):
	service = _Service(tmp_path)
	request = service.ask()
	await service.open()
	assert await service.withdraw() == (200, {"withdrawn": True})
	assert service.backend.cancelled == [held_request_id("s1", "toolu_1-0")]
	assert service.record() is None
	assert await _answered(request) == (200, {"reply": '{"status": "withdrawn"}'})


@pytest.mark.asyncio
async def test_a_question_withdrawn_before_it_arrived_is_refused(tmp_path):
	service = _Service(tmp_path)
	assert await service.withdraw() == (200, {"withdrawn": False})
	assert await _answered(service.ask()) == (200, {"reply": '{"status": "withdrawn"}'})
	assert service.backend.sent_questions == []


@pytest.mark.asyncio
async def test_a_question_withdrawn_in_the_moment_it_starts_posts_nothing(tmp_path):
	service = _Service(tmp_path)
	outcome = service.held.wait_for("s1", "toolu_1-0", question="Ship it?", suggestions=None, cwd="")
	assert await service.held.withdraw("s1", "toolu_1-0") is True
	assert outcome.result() == '{"status": "withdrawn"}'
	assert service.backend.sent_questions == []


@pytest.mark.asyncio
async def test_withdrawing_drops_a_kept_answer(tmp_path):
	service = _Service(tmp_path)
	request = service.ask()
	await service.open()
	await service.answer("Yes")
	await _answered(request)
	assert await service.withdraw() == (200, {"withdrawn": False})
	assert await _answered(service.ask()) == (200, {"reply": '{"status": "withdrawn"}'})


async def _cleaning_up(service, first) -> asyncio.Task:
	"""Starts the end of the open question and stops it inside the card's cancel."""
	service.backend.cancel_gate = asyncio.Event()
	ending = asyncio.create_task(first)
	await _until(lambda: service.backend.cancelling == 1)
	return ending


@pytest.mark.asyncio
async def test_a_second_withdrawal_leaves_the_first_one_s_cleanup_alone(tmp_path):
	service = _Service(tmp_path)
	service.ask()
	await service.open()
	first = await _cleaning_up(service, service.withdraw())
	second = asyncio.create_task(service.withdraw())
	await asyncio.sleep(0.02)
	assert not first.done() and not second.done()
	service.backend.cancel_gate.set()
	assert await first == await second == (200, {"withdrawn": True})
	assert service.backend.cancelled == [_RID]


@pytest.mark.asyncio
async def test_a_withdrawal_leaves_the_cleanup_of_an_ended_session_alone(tmp_path):
	from server.cli_session_end import end_pendings
	service = _Service(tmp_path)
	service.ask()
	await service.open()
	await _cleaning_up(service, end_pendings(
		service.registry, service.backend, service.logger, "conv-1", "s1", permanent=False))
	withdrawal = asyncio.create_task(service.withdraw())
	await asyncio.sleep(0.02)
	service.backend.cancel_gate.set()
	await withdrawal
	assert service.backend.cancelled == [_RID]


@pytest.mark.asyncio
async def test_a_stop_waits_for_the_cleanup_of_an_ended_session(tmp_path):
	from server.cli_session_end import end_pendings
	service = _Service(tmp_path)
	service.ask()
	await service.open()
	await _cleaning_up(service, end_pendings(
		service.registry, service.backend, service.logger, "conv-1", "s1", permanent=False))
	service.stop.raise_()
	closing = asyncio.create_task(service.held.aclose())
	await asyncio.sleep(0.02)
	assert not closing.done()
	service.backend.cancel_gate.set()
	await closing
	assert service.backend.cancelled == [_RID]


@pytest.mark.asyncio
async def test_a_stop_does_not_wait_for_a_stuck_cleanup_for_ever(tmp_path):
	service = _Service(tmp_path)
	service.ask()
	await service.open()
	withdrawal = await _cleaning_up(service, service.withdraw())
	service.stop.raise_()
	await asyncio.wait_for(service.held.aclose(timeout=0.05), 3)
	service.backend.cancel_gate.set()
	await withdrawal


@pytest.mark.asyncio
async def test_a_second_withdrawal_during_the_question_write_leaves_the_cleanup_alone(tmp_path):
	service = _Service(tmp_path)
	service.backend.write_gate = asyncio.Event()
	service.ask()
	await _until(lambda: service.backend.writing == 1)
	first = await _cleaning_up(service, service.withdraw())
	second = asyncio.create_task(service.withdraw())
	await asyncio.sleep(0.02)
	service.backend.cancel_gate.set()
	assert await first == await second == (200, {"withdrawn": True})
	assert service.backend.cancelled == [_RID]


@pytest.mark.asyncio
async def test_a_session_end_and_a_withdrawal_during_the_question_write_cancel_the_card(tmp_path):
	from server.cli_session_end import end_pendings
	service = _Service(tmp_path)
	service.backend.write_gate = asyncio.Event()
	service.ask()
	await _until(lambda: service.backend.writing == 1)
	await end_pendings(service.registry, service.backend, service.logger, "conv-1", "s1", permanent=False)
	withdrawal = asyncio.create_task(service.withdraw())
	await asyncio.sleep(0.02)
	service.backend.write_gate.set()
	await asyncio.wait_for(withdrawal, 3)
	assert service.backend.cancelled == [_RID]


@pytest.mark.asyncio
async def test_a_withdrawal_leaves_the_cleanup_of_a_timed_out_question_alone(tmp_path):
	service = _Service(tmp_path, timeout_seconds=0.2)
	request = service.ask()
	await service.open()
	service.backend.cancel_gate = asyncio.Event()
	await _until(lambda: service.backend.cancelling == 1)
	withdrawal = asyncio.create_task(service.withdraw())
	await asyncio.sleep(0.02)
	service.backend.cancel_gate.set()
	assert await withdrawal == (200, {"withdrawn": False})
	assert service.backend.cancelled == [_RID]
	assert await _answered(request) == (200, {"reply": '{"status": "timeout"}'})


@pytest.mark.asyncio
async def test_a_question_withdrawn_before_it_adopts_its_parked_record_ends_that_record(tmp_path):
	service = _Service(tmp_path)
	service.registry.add_parked("conv-1", "s1", "Claude", _RID, msg_id="m1", question="Ship it?")
	service.held.wait_for("s1", "toolu_1-0", question="Ship it?", suggestions=None, cwd="")
	assert await asyncio.wait_for(service.held.withdraw("s1", "toolu_1-0"), 3) is True
	assert service.registry.pending_count == 0
	assert service.backend.cancelled == [_RID]
	assert service.backend.sent_questions == []


@pytest.mark.asyncio
async def test_a_stop_in_the_moment_a_question_starts_posts_nothing(tmp_path):
	service = _Service(tmp_path)
	service.held.wait_for("s1", "toolu_1-0", question="Ship it?", suggestions=None, cwd="")
	service.stop.raise_()
	await service.held.aclose()
	assert not [t for t in asyncio.all_tasks() if t.get_name().startswith("held_question:")]
	assert service.backend.sent_questions == []


@pytest.mark.asyncio
async def test_a_question_handed_to_a_fresh_session_can_still_be_withdrawn(tmp_path):
	from server.handoff import succeed
	service = _Service(tmp_path)
	await _open_with_nobody_waiting(service)
	service.sessions.record_session_start("s3", cwd="C:/Work/X")
	await succeed(service.registry, service.sessions, AsyncMock(), service.logger, old="s1", new="s3")
	assert await asyncio.wait_for(service.withdraw(), 3) == (200, {"withdrawn": True})
	assert service.backend.cancelled == [_RID]


@pytest.mark.asyncio
async def test_withdrawn_ids_are_forgotten_after_fifteen_minutes(tmp_path):
	service = _Service(tmp_path)
	for i in range(5):
		await service.withdraw(f"toolu_{i}")
		service.mono.t += KEPT_SECONDS
	assert len(service.held._kept) == 1


@pytest.mark.asyncio
async def test_a_question_parked_by_a_restart_can_be_withdrawn(tmp_path):
	before = _Service(tmp_path)
	request = before.ask()
	await before.open()
	before.stop.raise_()
	await before.held.aclose()
	await _answered(request)
	after = before.restarted(tmp_path)
	assert after.record().future is None
	assert await after.withdraw(sid="s2") == (200, {"withdrawn": False})
	assert await after.withdraw() == (200, {"withdrawn": True})
	assert after.record() is None
	assert after.backend.cancelled == [held_request_id("s1", "toolu_1-0")]
	assert after.registry.was_recently_resolved("conv-1", held_request_id("s1", "toolu_1-0"))


@pytest.mark.asyncio
async def test_a_withdrawal_during_a_stop_still_cancels_the_card(tmp_path):
	"""A stop makes ask_human leave its card for hydration; nobody will ask for a withdrawn one again."""
	service = _Service(tmp_path)
	request = service.ask()
	await service.open()
	service.stop.raise_()
	assert await service.withdraw() == (200, {"withdrawn": True})
	assert service.backend.cancelled == [held_request_id("s1", "toolu_1-0")]
	await asyncio.wait_for(request, 3)


@pytest.mark.asyncio
async def test_a_stop_answers_503_and_leaves_the_question_for_hydration(tmp_path):
	service = _Service(tmp_path)
	request = service.ask()
	await service.open()
	service.stop.raise_()
	assert await _answered(request) == (503, {})
	await service.held.aclose()
	assert not [t for t in asyncio.all_tasks() if t.get_name().startswith("held_question:")]
	assert service.backend.cancelled == []
	assert service.backend.removed == []
	assert [r["request_id"] for r in service.backend.pending_question_records] == [held_request_id("s1", "toolu_1-0")]


@pytest.mark.asyncio
async def test_a_request_arriving_during_a_stop_gets_503_and_asks_nothing(tmp_path):
	service = _Service(tmp_path)
	service.stop.raise_()
	assert await _answered(service.ask()) == (503, {})
	await asyncio.sleep(0.02)
	assert service.backend.sent_questions == []


@pytest.mark.asyncio
async def test_a_question_left_by_a_restart_is_adopted_without_a_second_card(tmp_path):
	before = _Service(tmp_path)
	request = before.ask()
	await before.open()
	before.stop.raise_()
	await _answered(request)
	await before.held.aclose()

	after = before.restarted(tmp_path)
	parked = after.record()
	assert parked.future is None
	again = after.ask()
	await _until(lambda: after.registry.live_blocking_pending("conv-1", "s1") is not None)
	live = after.record()
	assert (live.msg_id, live.started_at, live.question) == (parked.msg_id, parked.started_at, "Ship it?")
	await after.answer("Yes")
	assert await _answered(again) == (200, {"reply": "Yes"})
	assert len(after.backend.sent_questions) == 1
	assert len(after.backend.pending_question_records) == 1
	assert after.sessions.pop_notices("s1") == []


async def _convened_while_parked(service) -> None:
	"""The question's card is in conv-1, and its session has moved to conv-2."""
	from server.conversation_ops import _perform_convene
	request = service.ask()
	await service.open()
	assert await park_pending(service.registry, service.logger, service.record()) is True
	assert await _answered(request) == (503, {})
	await _perform_convene(service.registry, service.sessions, {"session_ids": ["s1"], "target": "conv-2"}, service.logger)
	assert service.registry.session_to_conversation_id["s1"] == "conv-2"


@pytest.mark.asyncio
async def test_a_question_whose_session_was_convened_is_found_where_its_card_is(tmp_path):
	service = _Service(tmp_path)
	await _convened_while_parked(service)
	again = service.ask()
	await _until(lambda: any(p.future is not None for p in service.registry.all_pending()))
	assert [p.conversation_id for p in service.registry.all_pending()] == ["conv-1"]
	await service.answer("Yes")
	status, body = await _answered(again)
	assert status == 200 and body["reply"].endswith("\n\nYes")  # behind the convene's notice
	assert len(service.backend.sent_questions) == 1
	assert service.backend.cancelled == []


@pytest.mark.asyncio
async def test_a_question_whose_session_was_convened_can_be_withdrawn(tmp_path):
	service = _Service(tmp_path)
	await _convened_while_parked(service)
	again = service.ask()
	await _until(lambda: any(p.future is not None for p in service.registry.all_pending()))
	assert await asyncio.wait_for(service.withdraw(), 3) == (200, {"withdrawn": True})
	assert await _answered(again) == (200, {"reply": '{"status": "withdrawn"}'})
	assert service.registry.pending_count == 0
	assert service.backend.cancelled == [held_request_id("s1", "toolu_1-0")]


@pytest.mark.asyncio
async def test_a_question_whose_session_was_convened_and_is_at_the_desk_leaves_the_phone(tmp_path):
	service = _Service(tmp_path)
	await _convened_while_parked(service)
	service.registry.global_away_mode = False
	assert await _answered(service.ask()) == (200, {"reply": _AT_DESK})
	assert service.registry.pending_count == 0
	assert service.backend.cancelled == [held_request_id("s1", "toolu_1-0")]


async def _live_beside_parked(service, *, parked_first: bool) -> None:
	service.ask()
	await service.open()
	live = service.record()
	service.registry.add_parked("conv-0", "s1", "Claude", live.request_id, msg_id="m0", question="Ship it?")
	if parked_first:
		pending = service.registry._pending
		pending[("conv-1", "s1")] = pending.pop(("conv-1", "s1"))
	assert (service.registry.all_pending()[0].future is None) is parked_first


@pytest.mark.asyncio
@pytest.mark.parametrize("parked_first", [True, False])
async def test_a_withdrawal_ends_a_live_and_a_parked_record_of_one_question(tmp_path, parked_first):
	service = _Service(tmp_path)
	await _live_beside_parked(service, parked_first=parked_first)
	assert await asyncio.wait_for(service.withdraw(), 3) == (200, {"withdrawn": True})
	assert service.registry.pending_count == 0
	assert service.backend.cancelled == [held_request_id("s1", "toolu_1-0")] * 2


@pytest.mark.asyncio
@pytest.mark.parametrize("parked_first", [True, False])
async def test_a_stop_ends_the_ask_of_a_live_record_beside_a_parked_one(tmp_path, parked_first):
	service = _Service(tmp_path)
	await _live_beside_parked(service, parked_first=parked_first)
	service.stop.raise_()
	await service.held.aclose(timeout=1)
	assert not [t for t in asyncio.all_tasks() if t.get_name().startswith("held_question:")]
	assert service.backend.cancelled == []


@pytest.mark.asyncio
async def test_an_adopted_question_times_out_at_its_own_age(tmp_path):
	service = _Service(tmp_path, timeout_seconds=600)
	service.registry.add_parked(
		"conv-1", "s1", "Claude", held_request_id("s1", "toolu_1-0"), msg_id="m1", question="Ship it?",
		started_at=datetime.now(timezone.utc) - timedelta(seconds=700),
	)
	assert await _answered(service.ask()) == (200, {"reply": '{"status": "timeout"}'})
	assert service.record() is None
	assert service.backend.cancelled == [held_request_id("s1", "toolu_1-0")]
	assert len(service.backend.sent_timeouts) == 1


@pytest.mark.asyncio
async def test_an_adopted_question_asked_at_the_desk_is_withdrawn_from_the_phone(tmp_path):
	service = _Service(tmp_path, away=False)
	service.registry.add_parked("conv-1", "s1", "Claude", held_request_id("s1", "toolu_1-0"), msg_id="m1", question="Ship it?")
	assert await _answered(service.ask()) == (200, {"reply": _AT_DESK})
	assert service.record() is None
	assert service.backend.cancelled == [held_request_id("s1", "toolu_1-0")]
	assert service.backend.channel_messages == []


@pytest.mark.asyncio
async def test_an_answer_given_while_parked_is_the_next_request_s_reply_and_its_notice_goes(tmp_path):
	service = _Service(tmp_path)
	service.registry.add_parked("conv-1", "s1", "Claude", held_request_id("s1", "toolu_1-0"), msg_id="m1", question="Ship it?")
	service.sessions.queue_notice("s1", "something else")
	await service.answer("Yes")
	assert service.sessions.get("s1").pending_notices == [
		"something else", "John answered your earlier question 'Ship it?': Yes"]
	assert await _answered(service.ask()) == (200, {"reply": "Yes"})
	assert service.sessions.pop_notices("s1") == ["something else"]
	assert service.backend.sent_questions == []


@pytest.mark.asyncio
async def test_an_answer_given_while_parked_is_still_the_reply_once_its_notice_was_delivered(tmp_path):
	service = _Service(tmp_path)
	service.registry.add_parked("conv-1", "s1", "Claude", held_request_id("s1", "toolu_1-0"), msg_id="m1", question="Ship it?")
	await service.answer("Yes")
	assert len(service.sessions.pop_notices("s1")) == 1
	assert await _answered(service.ask()) == (200, {"reply": "Yes"})
	assert service.backend.sent_questions == []


@pytest.mark.asyncio
async def test_an_answer_whose_record_is_still_being_removed_is_already_the_reply(tmp_path):
	service = _Service(tmp_path)
	service.registry.add_parked("conv-1", "s1", "Claude", held_request_id("s1", "toolu_1-0"), msg_id="m1", question="Ship it?")
	service.backend.remove_gate = asyncio.Event()
	answering = asyncio.create_task(service.answer("Yes"))
	await asyncio.sleep(0)
	assert await _answered(service.ask()) == (200, {"reply": "Yes"})
	service.backend.remove_gate.set()
	assert await answering is True
	assert service.sessions.pop_notices("s1") == []
	assert service.backend.sent_questions == []


@pytest.mark.asyncio
async def test_an_answer_that_overtakes_the_adopting_request_posts_no_second_card(tmp_path):
	"""The request found no reply, and John answers before its ask looks for the parked record."""
	service = _Service(tmp_path)
	service.registry.add_parked("conv-1", "s1", "Claude", held_request_id("s1", "toolu_1-0"), msg_id="m1", question="Ship it?")
	outcome = service.held.wait_for("s1", "toolu_1-0", question="Ship it?", suggestions=None, cwd="")
	await service.answer("Yes")
	assert await asyncio.wait_for(outcome, 3) == '{"status": "parked"}'
	assert await _answered(service.ask()) == (200, {"reply": "Yes"})
	assert service.backend.sent_questions == []


@pytest.mark.asyncio
async def test_a_question_parked_by_the_sweep_answers_503_and_the_next_request_adopts_it(tmp_path):
	service = _Service(tmp_path)
	request = service.ask()
	await service.open()
	assert await park_pending(service.registry, service.logger, service.record()) is True
	await make_member_dormant(
		service.registry, "s1", reason="lost", message_for=lambda m: "lost", now=lambda: "2026-12-26T12:00:00+00:00",
	)
	assert await _answered(request) == (503, {})
	assert service.record().future is None
	again = service.ask()
	await _until(lambda: service.registry.live_blocking_pending("conv-1", "s1") is not None)
	await service.answer("Yes")
	assert await _answered(again) == (200, {"reply": "Yes"})
	assert len(service.backend.sent_questions) == 1
	assert service.backend.cancelled == []


@pytest.mark.asyncio
@pytest.mark.parametrize("decision, reply", [("send_default", "I am back"), ("skip", "Yes")])
async def test_away_mode_going_off_during_a_held_question(tmp_path, decision, reply):
	"""send_default answers it, skip leaves it on the phone for John to answer."""
	from server.gateway.bulk_respond import _apply_bulk_respond_decision
	service = _Service(tmp_path)
	request = service.ask()
	await service.open()
	assert await _apply_bulk_respond_decision(
		service.registry, service.backend, service.logger, decision, "I am back", session_registry=service.sessions,
	) is True
	service.registry.global_away_mode = False
	if decision == "skip":
		await asyncio.sleep(0.02)
		assert not request.done()
		await service.answer("Yes")
	assert await _answered(request) == (200, {"reply": reply})


@pytest.mark.asyncio
async def test_a_question_asked_at_the_desk_gets_the_at_desk_line(tmp_path):
	service = _Service(tmp_path, away=False)
	assert await _answered(service.ask()) == (200, {"reply": _AT_DESK})
	assert service.backend.sent_notifications == [("Claude", "Ship it?")]


@pytest.mark.asyncio
async def test_two_sessions_questions_do_not_mix(tmp_path):
	service = _Service(tmp_path)
	first, second = service.ask(sid="s1"), service.ask(sid="s2", question="Merge it?")
	await service.open()
	await service.open(sid="s2", conv_id="conv-2")
	await service.answer("merge", sid="s2", conv_id="conv-2")
	assert await _answered(second) == (200, {"reply": "merge"})
	assert not first.done()
	await service.answer("ship")
	assert await _answered(first) == (200, {"reply": "ship"})


@pytest.mark.asyncio
async def test_the_end_of_the_session_ends_its_question(tmp_path):
	from server.cli_session_end import end_pendings
	service = _Service(tmp_path)
	request = service.ask()
	await service.open()
	await end_pendings(service.registry, service.backend, service.logger, "conv-1", "s1", permanent=False)
	assert await _answered(request) == (200, {"reply": '{"status": "withdrawn"}'})
	assert service.backend.cancelled == [held_request_id("s1", "toolu_1-0")]


@pytest.mark.asyncio
async def test_a_question_that_raises_is_logged_and_told(tmp_path):
	service = _Service(tmp_path)

	async def broken(*_args, **_kwargs):
		raise RuntimeError("no conversation")

	held = HeldQuestions(broken, service.registry, service.sessions, service.backend, service.logger)
	outcome = held.wait_for("s1", "toolu_1-0", question="Ship it?", suggestions=None, cwd="")
	assert await asyncio.wait_for(outcome, 3) == "ERROR: no conversation"
	assert "no conversation" in (tmp_path / "log.jsonl").read_text(encoding="utf-8")


@pytest.mark.asyncio
async def test_the_mcp_tool_does_not_offer_a_request_id(tmp_path):
	tools = await _build_fastmcp(_Service(tmp_path).handlers).list_tools()
	ask = next(t for t in tools if t.name == "ask_human")
	assert "question" in ask.inputSchema["properties"]
	assert "request_id" not in ask.inputSchema["properties"]


@pytest.mark.asyncio
@pytest.mark.parametrize("body", [
	b"not json", [1], {"question": "Ship it?"}, {"id": "", "question": "Ship it?"}, {"id": "x" * 201, "question": "Ship it?"},
	{"id": 7, "question": "Ship it?"}, {"id": "a"}, {"id": "a", "question": ""}, {"id": "a", "question": ["Ship it?"]},
	{"id": "a", "question": "Ship it?", "suggestions": "Yes"}, {"id": "a", "question": "Ship it?", "suggestions": [1]},
	{"id": "a", "question": "Ship it?", "cwd": 5},
])
async def test_a_malformed_question_gets_400(tmp_path, body):
	service = _Service(tmp_path)
	response = await service._ask_route(_request(body, asyncio.Event(), {"sid": "s1"}))
	assert (response.status_code, json.loads(response.body)) == (400, {})
	assert service.backend.channel_messages == []


@pytest.mark.asyncio
async def test_a_question_needs_only_its_id_and_text(tmp_path):
	service = _Service(tmp_path)
	request = asyncio.create_task(
		service._ask_route(_request({"id": "x" * 200, "question": "Ship it?"}, asyncio.Event(), {"sid": "s1"})))
	await service.open("x" * 200)
	await service.answer("Yes", "x" * 200)
	assert await _answered(request) == (200, {"reply": "Yes"})


@pytest.mark.asyncio
@pytest.mark.parametrize("body", [b"not json", [1], {}, {"id": ""}, {"id": "x" * 201}, {"id": 7}])
async def test_a_malformed_withdrawal_gets_400(tmp_path, body):
	response = await _Service(tmp_path)._withdraw_route(_request(body, asyncio.Event(), {"sid": "s1"}))
	assert (response.status_code, json.loads(response.body)) == (400, {})


@pytest.mark.asyncio
@pytest.mark.parametrize("away, reply", [
	(True, "ok"), (False, "ERROR: John is at his desk (notification delivered to phone anyway)."),
])
async def test_a_notice_is_delivered_away_and_at_the_desk(tmp_path, away, reply):
	service = _Service(tmp_path, away=away)
	assert await service.notify({"message": "The build is done.", "cwd": "C:/Work/X"}) == (200, {"reply": reply})
	assert service.backend.sent_notifications == [("Claude", "The build is done.")]
	assert service.backend.channel_messages[0]["session_id"] == "s1"


@pytest.mark.asyncio
@pytest.mark.parametrize("body", [b"not json", [1], {}, {"message": ""}, {"message": 5}, {"message": "Hi", "cwd": 5}])
async def test_a_malformed_notice_gets_400(tmp_path, body):
	service = _Service(tmp_path)
	assert await service.notify(body) == (400, {})
	assert service.backend.channel_messages == []
