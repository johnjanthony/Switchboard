"""Failures that used to tell John nothing: notices with no conversation, a mod
that did not load, and the task typed for an agent joining a conversation."""

from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from server.config import Config
from server.firebase import FirebaseBackend
from server.gateway import handlers as handlers_module
from server.gateway.handlers import build_tool_handlers
from server.logging_jsonl import JsonlLogger
from server.main import _build_notify_route
from server.registry import Conversation, Registry
from server.push_tokens import PushTokens
from server.spawn import SpawnHandler
from tests.test_approvals_routes import _request
from tests.test_gateway_notify_human import RecordingBackend


# -- send_text -------------------------------------------------------------------

@pytest.fixture
def pushed(monkeypatch):
	sent = []
	monkeypatch.setattr("server.firebase.messaging.send", sent.append)
	return sent


def _firebase() -> FirebaseBackend:
	backend = FirebaseBackend.__new__(FirebaseBackend)
	backend._logger = SimpleNamespace(info=AsyncMock(), surface_error=AsyncMock())
	backend.write_admin_notification = AsyncMock()
	backend._push_tokens = PushTokens()
	backend._push_tokens.replace(None)
	return backend


@pytest.mark.asyncio
async def test_a_notice_is_a_line_in_the_app_and_a_notification(pushed):
	backend = _firebase()
	await backend.send_text("Cannot resume: no one is logged in to the desktop.")
	backend.write_admin_notification.assert_awaited_once_with("Cannot resume: no one is logged in to the desktop.")
	assert [m.topic for m in pushed] == ["notifications"]
	data = pushed[0].data
	assert (data["title"], data["body"], data["sb_message_type"]) == ("Switchboard", "Cannot resume: no one is logged in to the desktop.", "notify")
	# With a conv_id the phone would open a conversation that does not exist.
	assert data["message_id"].startswith("admin-") and "conv_id" not in data


@pytest.mark.asyncio
async def test_a_notice_that_needs_nothing_from_him_is_only_the_line(pushed):
	backend = _firebase()
	await backend.send_text("Dropped stale away-mode command", push=False)
	backend.write_admin_notification.assert_awaited_once()
	assert pushed == []


@pytest.mark.asyncio
async def test_a_failed_push_is_logged_and_does_not_raise(monkeypatch):
	monkeypatch.setattr("server.firebase.messaging.send", MagicMock(side_effect=RuntimeError("no network")))
	backend = _firebase()
	await backend.send_text("x")
	backend._logger.surface_error.assert_awaited_once_with("firebase_fcm_error: no network")


# -- a call with no session id ----------------------------------------------------

@pytest.mark.asyncio
async def test_a_call_without_a_session_id_is_logged_each_time_and_pushed_once_an_hour(tmp_path, monkeypatch):
	backend = RecordingBackend()
	backend.send_text = AsyncMock()
	logger = JsonlLogger(tmp_path / "log.jsonl")
	config = Config(host="127.0.0.1", port=9876, timeout_seconds=60, log_path=str(tmp_path / "log.jsonl"))
	tools = build_tool_handlers(config, Registry(), backend, logger)
	now = {"t": 1000.0}
	monkeypatch.setattr(handlers_module.time, "monotonic", lambda: now["t"])

	for _ in range(3):
		assert "cli_session_id required" in await tools.ask_human("Ship it?", sender="Claude WSL")
	backend.send_text.assert_awaited_once()
	assert "Claude WSL" in backend.send_text.await_args.args[0]
	now["t"] += 3600
	await tools.notify_human("done", "Claude WSL")
	assert backend.send_text.await_count == 2

	logged = [json.loads(line)["detail"] for line in (tmp_path / "log.jsonl").read_text(encoding="utf-8").splitlines() if "missing_session_id" in line]
	assert logged[0] == "missing_session_id: tool=ask_human sender=Claude WSL" and len(logged) == 4


# -- the notify route's format -----------------------------------------------------

@pytest.mark.asyncio
@pytest.mark.parametrize("sent, status, used", [({}, 200, "plain"), ({"format": "markdown"}, 200, "markdown"), ({"format": "html"}, 400, None)])
async def test_the_mods_notice_may_be_markdown(sent, status, used):
	notify = AsyncMock(return_value="ok")
	route = _build_notify_route(SimpleNamespace(notify_human=notify))
	response = await route(_request({"message": "**Done**", "cwd": "C:/Work/X", **sent}, asyncio.Event(), {"sid": "s1"}))
	assert response.status_code == status
	assert [c.kwargs["format"] for c in notify.await_args_list] == ([used] if used else [])


@pytest.mark.asyncio
async def test_a_notice_sent_again_goes_out_once(tmp_path):
	"""The mod tries again when an answer is late, though the first try may still arrive."""
	held = asyncio.Event()

	async def slow(message, *_args, **_kwargs):
		sent.append(message)
		await held.wait()
		return "ok"

	sent: list[str] = []
	route = _build_notify_route(SimpleNamespace(notify_human=slow))

	def post(body, sid="s1"):
		return route(_request({"message": "Done", "cwd": "", **body}, asyncio.Event(), {"sid": sid}))

	first = asyncio.ensure_future(post({"id": "n1"}))
	await asyncio.sleep(0)
	again = await asyncio.wait_for(post({"id": "n1"}), 1)
	assert json.loads(again.body) == {"reply": "ok"} and sent == ["Done"]
	held.set()
	await first
	for body, sid in (({"id": "n2"}, "s1"), ({"id": "n1"}, "s2"), ({}, "s1"), ({}, "s1")):
		await post(body, sid)
	assert len(sent) == 5


@pytest.mark.asyncio
async def test_a_notice_that_broke_the_route_may_be_sent_again():
	notify = AsyncMock(side_effect=[RuntimeError("no"), "ok"])
	route = _build_notify_route(SimpleNamespace(notify_human=notify))
	body = {"message": "Done", "cwd": "", "id": "n1"}
	with pytest.raises(RuntimeError):
		await route(_request(body, asyncio.Event(), {"sid": "s1"}))
	await route(_request(body, asyncio.Event(), {"sid": "s1"}))
	assert notify.await_count == 2


# -- the replies a closing message offers --------------------------------------------

@pytest.mark.asyncio
@pytest.mark.parametrize("sent, passed, logged", [
	({}, None, []),
	({"suggestions": ["Merge it", " Leave it "]}, ["Merge it", "Leave it"], []),
	({"suggestions": []}, None, []),
	({"suggestions": "Merge it"}, None, ["notify_suggestions_dropped: sid=s1 str (not a list)"]),
	({"suggestions": [1, 2]}, None, ["notify_suggestions_dropped: sid=s1 element 0 is int, not str"]),
])
async def test_closing_words_arrive_whatever_their_replies(sent, passed, logged):
	notify, logger = AsyncMock(return_value="ok"), SimpleNamespace(info=AsyncMock())
	route = _build_notify_route(SimpleNamespace(notify_human=notify), logger)
	response = await route(_request({"message": "Done", "cwd": "", **sent}, asyncio.Event(), {"sid": "s1"}))
	assert response.status_code == 200 and notify.await_args.kwargs["suggestions"] == passed
	assert [call.args[0] for call in logger.info.await_args_list] == logged


# -- a task for an agent that joins a conversation -----------------------------------

def _join_prompt(tmp_path, prompt) -> str:
	config = Config(host="127.0.0.1", port=9876, timeout_seconds=60, log_path=str(tmp_path / "log.jsonl"), windows_spawn_root=tmp_path)
	handler = SpawnHandler(config, AsyncMock(), JsonlLogger(config.log_path), Registry())
	conv = Conversation(id="conv-1", title="CER-1")
	conv.messages.append({"type": "notify", "sender": "Claude Win", "text": "Half done."})
	return handler._format_fresh_prompt({"prompt": prompt}, conv, join_existing=True)


def test_a_task_typed_for_an_agent_joining_a_conversation_reaches_it(tmp_path):
	said = _join_prompt(tmp_path, "Review PR 12.")
	assert said.endswith("\n\nINITIAL TASK:\nReview PR 12.")
	assert "post_agent_message" in said and "message_and_await_agent" not in said
	assert "[Claude Win] Half done." in said


def test_with_no_task_it_introduces_itself_and_waits(tmp_path):
	said = _join_prompt(tmp_path, None)
	assert "message_and_await_agent, which blocks until a peer speaks" in said and "INITIAL TASK" not in said


# -- a session started with nothing to do ----------------------------------------------

def test_a_session_with_no_task_is_not_told_to_ask_for_one(tmp_path):
	config = Config(host="127.0.0.1", port=9876, timeout_seconds=60, log_path=str(tmp_path / "log.jsonl"), windows_spawn_root=tmp_path)
	handler = SpawnHandler(config, AsyncMock(), JsonlLogger(config.log_path), Registry())
	said = [
		handler._format_fresh_prompt({}, Conversation(id="conv-1", title="X"), join_existing=False),
		handler._format_resume_session_prompt({}, SimpleNamespace(cwd="C:/Work/X"), "Claude Win", None, 0),
		handler._format_resume_session_prompt({}, SimpleNamespace(cwd="C:/Work/X"), "Claude Win", Conversation(id="conv-1", title="X"), 0),
	]
	for prompt in said:
		assert "notify_human" in prompt and "end your turn" in prompt
		assert "what's next" not in prompt and "recommended" not in prompt
