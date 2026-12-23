"""A session handing its conversation to a fresh one in the same window (server/handoff.py)."""

import asyncio
import json
import types
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock, MagicMock

import pytest

from server import handoff
from server.cli_session_end import handle_session_end
from server.clock import now_iso
from server.registry import Conversation, ConversationMember, Registry
from server.session_registry import SessionRegistry
from server.telemetry import parse_telemetry


def _world(*members, conv_id="conv-1"):
	registry, sessions = Registry(), SessionRegistry()
	registry.sessions = sessions
	conv = Conversation(id=conv_id, title="Fix the parser", state="active")
	registry.conversations[conv_id] = conv
	for sid, sender in members or (("old", "Claude Win"),):
		sessions.record_session_start(sid, cwd="C:/Work/X")
		sessions.apply_telemetry(sid, {"can_hand_off": True})
		conv.members_active[sid] = ConversationMember(cli_session_id=sid, sender=sender, cwd="C:/Work/X", surface="windows", joined_at=0.0)
		registry.bind_session(sid, conv_id)
		registry.set_session_home(sid, conv_id)
	backend = MagicMock(
		write_conversation_message=AsyncMock(return_value=("corr", "msg-1")), write_conversation_member=AsyncMock(),
		set_conversation_last_activity=AsyncMock(), mark_question_cancelled=AsyncMock(), set_session_home=AsyncMock(),
		set_pending_question_session=AsyncMock(), send_text=AsyncMock(), remove_pending_question_record=AsyncMock(),
	)
	logger = types.SimpleNamespace(info=AsyncMock(), surface_error=AsyncMock())
	return registry, sessions, conv, backend, logger


async def _pump():
	for _ in range(8):
		await asyncio.sleep(0)


def _written(backend):
	return [(c.args[1], c.args[2], c.args[3]) for c in backend.write_conversation_message.await_args_list if len(c.args) > 3]


async def _clear(registry, sessions, backend, logger, sid="old"):
	await handle_session_end(registry=registry, session_id=sid, reason="clear", now=now_iso, backend=backend, logger=logger, session_registry=sessions)


# -- the request ----------------------------------------------------------------

def test_refusals():
	_, sessions, *_ = _world()
	assert handoff.refusal(sessions, "old") is None
	assert "no longer running" in handoff.refusal(sessions, "nope")
	sessions.get("old").can_hand_off = False
	assert "cannot be handed off" in handoff.refusal(sessions, "old")
	sessions.get("old").state = "lost"
	assert "no longer running" in handoff.refusal(sessions, "old")


def test_the_mod_says_whether_it_can_and_a_new_start_forgets_it():
	assert parse_telemetry({"can_hand_off": True}) == {"can_hand_off": True}
	assert parse_telemetry({"can_hand_off": "yes"}) == {}
	_, sessions, *_ = _world()
	sessions.request_handoff("old")
	sessions.record_session_start("old", cwd="C:/Work/X")
	assert (sessions.get("old").can_hand_off, sessions.get("old").handoff_requested_at) == (False, None)


async def _dispatch(registry, sessions, backend, logger, *commands):
	from server.gateway.dispatch import dispatch_handoff_commands

	async def listen(handler):
		for cmd in commands:
			await handler(cmd)
	backend.start_handoff_command_listener = listen
	await dispatch_handoff_commands(registry, sessions, backend, logger, MagicMock())
	await _pump()


@pytest.mark.asyncio
async def test_only_the_session_asked_gets_the_request_and_the_thread_shows_it():
	registry, sessions, conv, backend, logger = _world(("old", "Claude Win"), ("peer", "Reviewer"))
	await _dispatch(registry, sessions, backend, logger, {"session_id": "old"})
	assert sessions.pop_notices("old") == [handoff.REQUEST_TEXT]
	assert sessions.pop_notices("peer") == []
	assert ("John", "human", "Hand off Claude Win to a fresh session.") in _written(backend)
	assert sessions.get("old").handoff_requested_at is not None


@pytest.mark.asyncio
async def test_the_request_reaches_an_agent_waiting_on_a_question():
	registry, sessions, conv, backend, logger = _world()
	future = registry.add("conv-1", "old", "Claude Win", "req-1")
	await _dispatch(registry, sessions, backend, logger, {"session_id": "old"})
	assert handoff.REQUEST_TEXT in future.result()
	backend.mark_question_cancelled.assert_awaited_with("conv-1", "req-1")
	assert sessions.pop_notices("old") == []


@pytest.mark.asyncio
async def test_a_session_in_no_conversation_is_asked_too_and_a_refusal_goes_to_the_phone():
	registry, sessions, conv, backend, logger = _world()
	sessions.record_session_start("lone", cwd="C:/Work/Y")
	sessions.apply_telemetry("lone", {"can_hand_off": True})
	await _dispatch(registry, sessions, backend, logger, {"session_id": "lone"}, {"session_id": "gone"}, {})
	assert sessions.pop_notices("lone") == [handoff.REQUEST_TEXT]
	backend.send_text.assert_awaited_once()
	logger.surface_error.assert_awaited_once()


def test_a_handoff_that_never_finishes_expires_once():
	_, sessions, *_ = _world()
	sessions.request_handoff("old")
	now = datetime.now(timezone.utc)
	assert sessions.expire_handoffs(now.timestamp()) == []
	late = (now + timedelta(seconds=handoff.REQUEST_SECONDS + 1)).timestamp()
	assert [r.cli_session_id for r in sessions.expire_handoffs(late)] == ["old"]
	assert sessions.expire_handoffs(late) == []


@pytest.mark.asyncio
async def test_the_sweep_tells_john_about_an_expired_handoff():
	from server.gateway.dispatch import _session_sweep_once
	_, sessions, _, backend, _ = _world()
	sessions.get("old").name = "Fix the parser"
	sessions.request_handoff("old")
	late = (datetime.now(timezone.utc) + timedelta(seconds=handoff.REQUEST_SECONDS + 1)).timestamp()
	await _session_sweep_once(sessions, lost_after_seconds=9e9, poll_lost_after_seconds=9e9, retention_hours=72, now_ts=late, backend=backend)
	backend.send_text.assert_awaited_once_with("Fix the parser was not handed off within 30 minutes. It is still the same session.")


# -- the tool -------------------------------------------------------------------

def _tool(registry, sessions, backend, logger, tmp_path):
	from server.gateway.handlers import build_tool_handlers
	config = types.SimpleNamespace(log_path=str(tmp_path / "log.jsonl"), timeout_seconds=1)
	return build_tool_handlers(config, registry, backend, logger, session_registry=sessions).hand_off


@pytest.mark.asyncio
async def test_the_tool_posts_the_summary_and_keeps_the_handoff(tmp_path):
	registry, sessions, conv, backend, logger = _world()
	logger.notify_sent = AsyncMock()
	tool = _tool(registry, sessions, backend, logger, tmp_path)
	out = json.loads(await tool("Claude Win", "Done: the parser.", "Write its tests.", True, cli_session_id="old", cwd="C:/Work/X"))
	assert (out["status"], out["conversation_id"]) == ("ok", "conv-1")
	sender, kind, text = _written(backend)[0]
	assert (sender, kind) == ("Claude Win", "notify")
	assert "Done: the parser." in text and "Write its tests." in text and "carries on" in text
	assert registry.handoffs == {"old": "Write its tests."}
	assert sessions.get("old").handoff_requested_at is not None
	assert "asks you first" in handoff.summary_message("s", "n", approved=False)


@pytest.mark.asyncio
async def test_the_tool_needs_a_summary_a_next_step_and_a_session_that_can(tmp_path):
	registry, sessions, conv, backend, logger = _world()
	tool = _tool(registry, sessions, backend, logger, tmp_path)
	for summary, prompt in (("", "next"), ("done", "  ")):
		assert (await tool("Claude Win", summary, prompt, False, cli_session_id="old", cwd="C:/Work/X")).startswith("ERROR")
	sessions.get("old").can_hand_off = False
	assert "cannot be handed off" in await tool("Claude Win", "done", "next", False, cli_session_id="old", cwd="C:/Work/X")
	assert registry.handoffs == {}


# -- the switch -----------------------------------------------------------------

@pytest.mark.asyncio
async def test_the_fresh_session_takes_over_the_member():
	registry, sessions, conv, backend, logger = _world(("old", "Claude Win"), ("peer", "Reviewer"))
	sessions.get("old").name, sessions.get("old").name_source = "Fix the parser", "ai-title"
	registry.handoffs["old"] = "next"
	conv.messages.extend([{"seq": 0}, {"seq": 1}])
	conv.members_active["old"].last_seen_seq = 1
	sessions.get("old").spawn_model, sessions.get("old").spawn_effort = "opus", "high"
	registry.add_background("conv-1", "old", "Claude Win", "req-bg", question="Which one?")
	await _clear(registry, sessions, backend, logger)
	assert conv.members_active["old"].alive is True
	assert sessions.get("old").state == "ended"
	sessions.queue_notice("old", "John (from phone): one more thing")
	out = await handoff.succeed(registry, sessions, backend, logger, old="old", new="new")
	await _pump()
	assert out == {"conversation_id": "conv-1", "sender": "Claude Win"}
	assert set(conv.members_active) == {"new", "peer"}
	member = conv.members_active["new"]
	assert (member.sender, member.alive, member.last_seen_seq) == ("Claude Win", True, 1)
	assert registry.session_to_conversation_id == {"new": "conv-1", "peer": "conv-1"}
	assert registry.session_home_conversation_id["new"] == "conv-1"
	assert conv.messages[-1]["text"] == "Claude Win handed off to a fresh session."
	rec = sessions.get("new")
	assert (rec.name, rec.sender, rec.cwd) == ("Fix the parser", "Claude Win", "C:/Work/X")
	assert (rec.spawn_model, rec.spawn_effort) == ("opus", "high")
	assert sessions.pop_notices("new") == ["John (from phone): one more thing"]
	assert [p.cli_session_id for p in registry.pending_for_conversation("conv-1")] == ["new"]
	backend.set_pending_question_session.assert_awaited_with("conv-1", "req-bg", "new")
	assert registry.handoffs == {}
	assert await handoff.succeed(registry, sessions, backend, logger, old="old", new="new") == out


@pytest.mark.asyncio
async def test_a_thought_held_during_the_switch_goes_to_the_fresh_session():
	from server.held_replies import HeldReplies
	from tests.test_held_replies import AT, FakeStore
	registry, sessions, conv, backend, logger = _world()
	registry.handoffs["old"] = "next"
	held = HeldReplies(FakeStore(), logger)
	await _clear(registry, sessions, backend, logger)
	await held.add("old", "-O1", "one", AT)
	await handoff.succeed(registry, sessions, backend, logger, old="old", new="new", held=held)
	assert [t[-5:] for t in await held.take("new")] == [": one"]


@pytest.mark.asyncio
async def test_a_clear_without_a_handoff_still_ends_the_member():
	registry, sessions, conv, backend, logger = _world()
	await _clear(registry, sessions, backend, logger)
	assert (conv.members_active["old"].alive, conv.members_active["old"].session_lost_permanently) == (False, True)


@pytest.mark.asyncio
async def test_a_restart_in_the_middle_still_finds_the_conversation():
	registry, sessions, conv, backend, logger = _world()
	await _clear(registry, sessions, backend, logger)
	assert await handoff.succeed(registry, sessions, backend, logger, old="old", new="new") == {"conversation_id": "conv-1", "sender": "Claude Win"}
	assert conv.members_active["new"].alive is True
	assert await handoff.succeed(registry, sessions, backend, logger, old="unknown", new="other") is None


@pytest.mark.asyncio
async def test_a_successor_that_never_reports_is_told_to_john_with_the_prompt(monkeypatch):
	monkeypatch.setattr(handoff, "SUCCESSOR_SECONDS", 0.01)
	registry, sessions, conv, backend, logger = _world()
	registry.handoffs["old"] = "Write its tests."
	await _clear(registry, sessions, backend, logger)
	await asyncio.sleep(0.05)
	await _pump()
	assert conv.members_active["old"].session_lost_permanently is True
	text = [t for _, kind, t in _written(backend) if kind == "notify"][-1]
	assert "did not take over" in text and "Write its tests." in text


@pytest.mark.asyncio
async def test_a_successor_in_time_leaves_no_notice(monkeypatch):
	monkeypatch.setattr(handoff, "SUCCESSOR_SECONDS", 0.01)
	registry, sessions, conv, backend, logger = _world()
	registry.handoffs["old"] = "next"
	await _clear(registry, sessions, backend, logger)
	await handoff.succeed(registry, sessions, backend, logger, old="old", new="new")
	await asyncio.sleep(0.05)
	assert [t for _, kind, t in _written(backend) if kind == "notify"] == []


@pytest.mark.asyncio
async def test_the_old_session_ends_even_if_its_own_end_was_lost():
	registry, sessions, conv, backend, logger = _world()
	await handoff.succeed(registry, sessions, backend, logger, old="old", new="new")
	assert (sessions.get("old").state, sessions.get("old").end_reason) == ("ended", "clear")


@pytest.mark.asyncio
async def test_open_questions_end_with_a_session_nobody_took_over(monkeypatch):
	monkeypatch.setattr(handoff, "SUCCESSOR_SECONDS", 0.01)
	registry, sessions, conv, backend, logger = _world()
	registry.handoffs["old"] = "next"
	registry.add_background("conv-1", "old", "Claude Win", "req-bg", question="Which one?")
	await _clear(registry, sessions, backend, logger)
	await asyncio.sleep(0.05)
	await _pump()
	assert registry.pending_for_conversation("conv-1") == []
	backend.mark_question_cancelled.assert_awaited_with("conv-1", "req-bg")


def _telemetry_client(registry, sessions, backend, logger):
	from starlette.applications import Starlette
	from starlette.testclient import TestClient
	from server.main import _build_telemetry_route
	app = Starlette()
	quota = MagicMock(apply=MagicMock(return_value=False), confirm=MagicMock(return_value=False))
	app.add_route("/sessions/{sid}/telemetry", _build_telemetry_route(sessions, quota, backend, logger, registry=registry), methods=["POST"])
	return TestClient(app)


def test_a_cancelled_handoff_is_forgotten_and_can_be_asked_for_again():
	registry, sessions, conv, backend, logger = _world()
	sessions.request_handoff("old")
	registry.handoffs["old"] = "next"
	with _telemetry_client(registry, sessions, backend, logger) as client:
		client.post("/sessions/old/telemetry", json={"handoff_cancelled": True})
	assert (sessions.get("old").handoff_requested_at, registry.handoffs) == (None, {})


@pytest.mark.asyncio
async def test_an_old_handoff_never_changes_a_later_end(monkeypatch):
	from server.gateway.dispatch import _session_sweep_once
	registry, sessions, conv, backend, logger = _world()
	sessions.request_handoff("old")
	registry.handoffs["old"] = "next"
	late = (datetime.now(timezone.utc) + timedelta(seconds=handoff.REQUEST_SECONDS + 1)).timestamp()
	backend.write_quota = AsyncMock()
	await _session_sweep_once(sessions, lost_after_seconds=9e9, poll_lost_after_seconds=9e9, retention_hours=72, now_ts=late, backend=backend, registry=registry, logger=logger)
	assert registry.handoffs == {}
	registry.handoffs["old"] = "next"
	await handle_session_end(registry=registry, session_id="old", reason="logout", now=now_iso, backend=backend, logger=logger, session_registry=sessions)
	assert registry.handoffs == {}


@pytest.mark.asyncio
async def test_a_second_press_says_it_is_under_way():
	registry, sessions, conv, backend, logger = _world()
	await _dispatch(registry, sessions, backend, logger, {"session_id": "old"}, {"session_id": "old"})
	assert sessions.pop_notices("old") == [handoff.REQUEST_TEXT]
	backend.send_text.assert_awaited_once_with("That session is already handing off.")


def test_the_succeed_route():
	from starlette.applications import Starlette
	from starlette.testclient import TestClient
	from server.main import _build_succeed_route
	registry, sessions, conv, backend, logger = _world()
	app = Starlette()
	app.add_route("/sessions/{sid}/succeed", _build_succeed_route(registry, sessions, backend, logger), methods=["POST"])
	with TestClient(app) as client:
		assert client.post("/sessions/new/succeed", json={"from": "old"}).json() == {"conversation_id": "conv-1", "sender": "Claude Win"}
		assert client.post("/sessions/new2/succeed", json={"from": "nope"}).status_code == 404
		assert client.post("/sessions/new2/succeed", json={}).status_code == 400
