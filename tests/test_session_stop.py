"""A stop John presses on the phone or Operator, from its command to the session's inbox poll."""

import types
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock, MagicMock

import pytest

from server.session_control import stop_refusal
from server.session_registry import STOP_FRESH_SECONDS, SessionRegistry
from server.telemetry import parse_telemetry


class _Mono:
	def __init__(self) -> None:
		self.t = 1000.0

	def __call__(self) -> float:
		return self.t


def _reg(agents=0, mono=None):
	reg = SessionRegistry(mono=mono)
	reg.record_session_start("S1", cwd="C:/Work/X")
	if agents is not None:
		reg.apply_telemetry("S1", {"background_agents": agents})
	return reg


def test_the_agent_count_is_validated():
	for good in (0, 2):
		assert parse_telemetry({"background_agents": good}) == {"background_agents": good}
	for bad in (-1, True, "2", None, 1.5):
		assert parse_telemetry({"background_agents": bad}) == {}


def test_a_report_sets_the_count_and_a_new_start_forgets_it():
	reg = _reg(agents=2)
	assert reg.get("S1").background_agents == 2
	reg.record_session_start("S1", cwd="C:/Work/X")
	assert reg.get("S1").background_agents is None


def test_a_stop_shows_as_pending_until_a_poll_takes_it():
	reg = _reg()
	assert reg.request_stop("S1") is True
	assert reg.get("S1").to_payload()["stop_pending"] is True
	assert reg.take_stop("S1") is True
	assert reg.get("S1").to_payload()["stop_pending"] is False


def test_a_second_tap_after_the_poll_leaves_no_expired_stop():
	mono = _Mono()
	reg = _reg(mono=mono)
	reg.request_stop("S1")
	reg.request_stop("S1")
	assert reg.take_stop("S1") is True
	mono.t += STOP_FRESH_SECONDS + 1
	assert reg.expire_stops() == []


def test_a_stop_no_poll_took_expires_once_and_clears_the_flag():
	mono = _Mono()
	reg = _reg(mono=mono)
	reg.request_stop("S1")
	assert reg.expire_stops() == []
	mono.t += STOP_FRESH_SECONDS + 1
	assert [r.cli_session_id for r in reg.expire_stops()] == ["S1"]
	assert reg.get("S1").stop_pending is False
	assert reg.expire_stops() == []
	assert reg.take_stop("S1") is False


def test_a_stop_taken_too_late_is_told_to_john_not_applied():
	mono = _Mono()
	reg = _reg(mono=mono)
	reg.request_stop("S1")
	mono.t += STOP_FRESH_SECONDS + 1
	assert reg.take_stop("S1") is False
	assert [r.cli_session_id for r in reg.expire_stops()] == ["S1"]


def test_a_session_end_drops_the_stop_without_a_notice():
	mono = _Mono()
	reg = _reg(mono=mono)
	reg.request_stop("S1")
	reg.record_session_end("S1", reason="other", ended_at="")
	assert reg.get("S1").stop_pending is False
	mono.t += STOP_FRESH_SECONDS + 1
	assert reg.expire_stops() == []


def test_a_restart_clears_a_stored_pending_flag_and_applies_no_stop():
	reg = _reg(agents=1)
	reg.request_stop("S1")
	fresh, written = SessionRegistry(), []
	fresh.set_mirror(lambda sid, payload: written.append((sid, payload)))
	fresh.hydrate_record(reg.get("S1").to_payload())
	assert fresh.get("S1").background_agents == 1
	assert fresh.take_stop("S1") is False
	assert [(sid, payload["stop_pending"]) for sid, payload in written] == [("S1", False)]


def test_refusals():
	assert stop_refusal(_reg(), "S1", 59.0) is None
	assert "no longer running" in stop_refusal(_reg(), "S9", 0.0)
	for state in ("ended", "lost"):
		reg = _reg()
		reg.get("S1").state = state
		assert "no longer running" in stop_refusal(reg, "S1", 0.0)
	assert "older Switchboard mod" in stop_refusal(_reg(agents=None), "S1", 0.0)
	for late in (61.0, None):
		assert "more than a minute" in stop_refusal(_reg(), "S1", late)


async def _dispatch(reg, *commands):
	from server.gateway.dispatch import dispatch_session_stop_commands
	backend = MagicMock(send_text=AsyncMock())
	logger = types.SimpleNamespace(info=AsyncMock(), surface_error=AsyncMock())

	async def listen(handler):
		for cmd in commands:
			await handler(cmd)
	backend.start_session_stop_command_listener = listen
	await dispatch_session_stop_commands(reg, backend, logger, MagicMock())
	return backend, logger


def _ago(seconds):
	return (datetime.now(timezone.utc) - timedelta(seconds=seconds)).isoformat()


@pytest.mark.asyncio
async def test_a_command_queues_the_stop_and_a_refusal_goes_to_the_phone():
	reg = _reg()
	backend, _ = await _dispatch(reg, {"session_id": "S1", "issued_at": _ago(1)})
	assert reg.take_stop("S1") is True
	backend.send_text.assert_not_awaited()
	backend, _ = await _dispatch(reg, {"session_id": "S1", "issued_at": _ago(90)})
	assert reg.take_stop("S1") is False
	assert "more than a minute" in backend.send_text.await_args.args[0]


@pytest.mark.asyncio
async def test_a_command_without_a_session_is_logged_not_raised():
	_, logger = await _dispatch(_reg(), {"issued_at": _ago(1)})
	logger.surface_error.assert_awaited_once()


@pytest.mark.asyncio
async def test_the_sweep_tells_the_phone_a_stop_was_not_picked_up():
	from server.gateway.dispatch import _session_sweep_once
	mono = _Mono()
	reg = _reg(mono=mono)
	reg.get("S1").name = "Fix the parser"
	reg.request_stop("S1")
	mono.t += STOP_FRESH_SECONDS + 1
	backend = MagicMock(send_text=AsyncMock())
	await _session_sweep_once(reg, lost_after_seconds=900, poll_lost_after_seconds=90, retention_hours=72, backend=backend)
	backend.send_text.assert_awaited_once_with("Not stopped: Fix the parser did not pick up the stop within 30 seconds.")


def test_a_cancelled_wait_does_not_wake_a_session_whose_turn_already_ended():
	reg = _reg()
	reg.upsert_from_hook("S1", event="PreToolUse", state="awaiting_human")
	assert reg.get("S1").state == "awaiting_human"
	reg.mark_wait_cancelled("S1")
	assert reg.get("S1").state == "active"
	# A stop, or Esc, ends the turn first; the cancel of its question comes after.
	reg.upsert_from_hook("S1", event="Stop", state="idle")
	reg.mark_wait_cancelled("S1")
	assert reg.get("S1").state == "idle"
