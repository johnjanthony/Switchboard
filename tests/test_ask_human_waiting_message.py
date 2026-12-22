"""A phone message that reached the session's queue before its question must not wait behind that question."""

import asyncio

import pytest

from server.gateway.handlers import build_tool_handlers
from server.session_registry import SessionRegistry
from tests.conftest import make_registry_with_loopback
from tests.test_gateway_ask_human import RecordingBackend, cfg, logger  # noqa: F401  (fixtures)

MESSAGE = "John (from phone): do X instead"


def _handlers(cfg, logger, away=True):
	registry, sessions = make_registry_with_loopback(), SessionRegistry()
	registry.global_away_mode = away
	sessions.record_session_start("s1", cwd="C:/Work/X")
	sessions.queue_notice("s1", MESSAGE)
	backend = RecordingBackend()
	return build_tool_handlers(cfg, registry, backend, logger, session_registry=sessions), registry, sessions


@pytest.mark.asyncio
async def test_a_waiting_message_answers_a_blocking_question_at_once(cfg, logger):
	handlers, registry, sessions = _handlers(cfg, logger)
	reply = await asyncio.wait_for(handlers.ask_human("Which one?", "Claude Win", cli_session_id="s1", cwd="C:/Work/X"), 2)
	assert MESSAGE in reply and "was not sent" in reply
	assert registry.pending_count == 0
	assert sessions.pop_notices("s1") == []


@pytest.mark.asyncio
async def test_at_the_desk_the_message_keeps_waiting_for_the_poll(cfg, logger):
	handlers, registry, sessions = _handlers(cfg, logger, away=False)
	reply = await handlers.ask_human("Which one?", "Claude Win", cli_session_id="s1", cwd="C:/Work/X")
	assert reply.startswith("ERROR: John is at his desk")
	assert sessions.pop_notices("s1") == [MESSAGE]
