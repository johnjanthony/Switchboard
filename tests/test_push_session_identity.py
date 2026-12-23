"""Every tool that puts a message on the phone names the session it came from,
so that a reply to the notification can go back to that one session."""

from __future__ import annotations

import asyncio

import pytest

from server.gateway import build_tool_handlers
from tests.test_gateway_notify_human import RecordingBackend
from tests.test_message_and_await_agent import _make_registry_with_two_alive_members, cfg, logger


async def _notify(h, tmp_path):
	await h.notify_human("hi", "Claude-A", cli_session_id="s-A", cwd="C:/X")


async def _document(h, tmp_path):
	(tmp_path / "report.txt").write_text("hello")
	await h.send_document_human("report.txt", "Claude-A", cli_session_id="s-A", cwd=str(tmp_path), _cwd_path=tmp_path)


async def _ask(h, tmp_path):
	task = asyncio.create_task(h.ask_human("Deploy?", "Claude-A", cli_session_id="s-A", cwd="C:/X"))
	await asyncio.wait({task}, timeout=0.2)
	task.cancel()
	await asyncio.gather(task, return_exceptions=True)


async def _ask_in_background(h, tmp_path):
	await h.ask_human("Deploy?", "Claude-A", background=True, cli_session_id="s-A", cwd="C:/X")


async def _post(h, tmp_path):
	await h.post_agent_message("Claude-A", "hello", cli_session_id="s-A", cwd="C:/X")


async def _message_and_await(h, tmp_path):
	task = asyncio.create_task(h.message_and_await_agent("Claude-A", "hello", cli_session_id="s-A", cwd="C:/X"))
	await asyncio.wait({task}, timeout=0.2)
	task.cancel()
	await asyncio.gather(task, return_exceptions=True)


async def _leave(h, tmp_path):
	await h.leave_conversation("Claude-A", "bye", cli_session_id="s-A", cwd="C:/X")
	await asyncio.sleep(0.05)


@pytest.mark.asyncio
@pytest.mark.parametrize("away", [True, False])
@pytest.mark.parametrize("call, kinds", [
	(_notify, {"notify"}), (_document, {"document"}), (_ask, {"question", "notify"}),
	(_ask_in_background, {"question", "notify"}), (_post, {"agent_msg"}), (_message_and_await, {"agent_msg"}),
	(_leave, {"parting"}),
])
async def test_the_message_names_its_session(cfg, logger, tmp_path, call, kinds, away):
	registry, _ = _make_registry_with_two_alive_members()
	registry.update_global_away_cache(away)
	backend = RecordingBackend()
	await call(build_tool_handlers(cfg, registry, backend, logger), tmp_path)
	written = [m for m in backend.channel_messages if m["message_type"] in kinds]
	assert written, "the tool wrote no message"
	assert [m.get("session_id") for m in written] == ["s-A"] * len(written)
