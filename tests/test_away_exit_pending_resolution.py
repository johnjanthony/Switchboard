"""P1-8 (M09): set_away_mode(false) must resolve pending ask_human questions
with the at-desk notice (decided 2026-06-11: resolve-with-sentinel, unified
on _apply_bulk_respond_decision), so blocked askers wake in their own
terminals instead of blocking until the 24h timeout."""

from __future__ import annotations

from pathlib import Path
from unittest.mock import AsyncMock

import pytest

from server.config import Config
from server.gateway import build_tool_handlers
from server.gateway.bg_tasks import drain_bg_tasks
from server.logging_jsonl import JsonlLogger
from server.registry import Registry
from tests.conftest import make_active_conversation
from tests.test_gateway_notify_human import RecordingBackend

AT_DESK_NOTICE = "John is back at his desk; your question was not answered remotely. Re-ask in the terminal."


def _handlers(tmp_path: Path, registry: Registry, backend: RecordingBackend):
	cfg = Config(
		host="127.0.0.1",
		port=9876,
		timeout_seconds=5.0,
		log_path=str(tmp_path / "server.log"),
	)
	return build_tool_handlers(cfg, registry, backend, JsonlLogger(cfg.log_path))


@pytest.mark.asyncio
async def test_tool_side_away_exit_resolves_pendings_with_notice(tmp_path):
	registry = Registry()
	registry.global_away_mode = True
	conv = make_active_conversation(conversation_id="conv-x1", member_session_id="s-x1", sender="Claude")
	registry.conversations["conv-x1"] = conv
	registry.bind_session("s-x1", "conv-x1")
	backend = RecordingBackend()
	handlers = _handlers(tmp_path, registry, backend)

	future = registry.add("conv-x1", "s-x1", "Claude", request_id="req-1", msg_id="msg-1")

	result = await handlers.set_away_mode(False, cli_session_id="s-x1", cwd="C:/Work/X")

	assert registry.global_away_mode is False
	assert future.done() and not future.cancelled()
	assert future.result() == AT_DESK_NOTICE
	assert registry.pending_count == 0
	assert "1 pending" in result, f"return should report the resolution count, got: {result!r}"


@pytest.mark.asyncio
async def test_tool_side_away_exit_with_no_pendings_is_plain(tmp_path):
	registry = Registry()
	registry.global_away_mode = True
	conv = make_active_conversation(conversation_id="conv-x2", member_session_id="s-x2", sender="Claude")
	registry.conversations["conv-x2"] = conv
	registry.bind_session("s-x2", "conv-x2")
	backend = RecordingBackend()
	handlers = _handlers(tmp_path, registry, backend)

	result = await handlers.set_away_mode(False, cli_session_id="s-x2", cwd="C:/Work/X")
	assert result == "ok. away_mode=False"
	assert registry.global_away_mode is False


@pytest.mark.asyncio
async def test_away_exit_reply_is_attached_to_its_question(tmp_path):
	"""The bulk reply carries the question's msg_id: FirebaseBackend clears the
	question's phone notification on exactly that attached reply."""
	registry = Registry()
	registry.global_away_mode = True
	conv = make_active_conversation(conversation_id="conv-x3", member_session_id="s-x3", sender="Claude")
	registry.conversations["conv-x3"] = conv
	registry.bind_session("s-x3", "conv-x3")
	backend = RecordingBackend()
	handlers = _handlers(tmp_path, registry, backend)

	registry.add("conv-x3", "s-x3", "Claude", request_id="req-3", msg_id="msg-3")

	await handlers.set_away_mode(False, cli_session_id="s-x3", cwd="C:/Work/X")

	replies = [m for m in backend.channel_messages if m["message_type"] == "human"]
	assert [m["attached_to_msg_id"] for m in replies] == ["msg-3"]


async def _set_away_mode(tmp_path, value, backend) -> str:
	registry = Registry()
	registry.global_away_mode = not value
	result = await _handlers(tmp_path, registry, backend).set_away_mode(value, cli_session_id="s-x4", cwd="C:/Work/X")
	await drain_bg_tasks()
	assert registry.global_away_mode is value
	return result


@pytest.mark.asyncio
@pytest.mark.parametrize("value, sweeps", [(False, 1), (True, 0)])
async def test_only_leaving_away_mode_clears_the_unread_counts(tmp_path, value, sweeps):
	backend = RecordingBackend()
	backend.clear_unread_counts = AsyncMock()

	assert await _set_away_mode(tmp_path, value, backend) == f"ok. away_mode={value}"

	assert backend.clear_unread_counts.await_count == sweeps


@pytest.mark.asyncio
async def test_an_exit_that_was_not_persisted_leaves_the_unread_counts(tmp_path):
	backend = RecordingBackend()
	backend.clear_unread_counts = AsyncMock()
	backend.set_global_away_mode = AsyncMock(side_effect=RuntimeError("firebase down"))

	assert (await _set_away_mode(tmp_path, False, backend)).startswith("ERROR")

	backend.clear_unread_counts.assert_not_called()


@pytest.mark.asyncio
async def test_leaving_away_mode_succeeds_when_clearing_the_unread_counts_fails(tmp_path):
	backend = RecordingBackend()
	backend.clear_unread_counts = AsyncMock(side_effect=RuntimeError("firebase down"))

	assert await _set_away_mode(tmp_path, False, backend) == "ok. away_mode=False"

	assert "unread_sweep_failed: firebase down" in (tmp_path / "server.log").read_text(encoding="utf-8")


def test_operators_default_reply_is_the_tools_text():
	"""Operator's exit dialog starts from the text the tool's exit sends; the page cannot import it."""
	from pathlib import Path
	from server.gateway.bulk_respond import BACK_AT_DESK_REPLY
	page = (Path(__file__).resolve().parent.parent / "dashboard" / "components" / "StatusBar.js").read_text(encoding="utf-8")
	assert f'const BACK_AT_DESK_REPLY = "{BACK_AT_DESK_REPLY}";' in page
	assert "useState(BACK_AT_DESK_REPLY)" in page
