"""Model and effort picks for a running session (server/session_control.py)."""

import types
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock, MagicMock

import pytest

from server.session_control import refusal
from server.session_registry import SessionRegistry
from server.spawn_catalog import build_catalog
from server.telemetry import parse_telemetry

CAT = build_catalog()


def _reg(tokens=None, supported=True):
	reg = SessionRegistry()
	reg.record_session_start("S1", cwd="C:/Work/X")
	report = {"model": "claude-opus-5-6", "effort": "high"}
	if tokens is not None:
		report["context"] = {"tokens": tokens, "window": 1_000_000}
	if supported:
		report["control"] = {"id": None, "model": None, "effort": None}
	reg.apply_telemetry("S1", report)
	return reg


def _other(reg, model, window, control=None):
	reg.record_session_start("S2", cwd="C:/Work/Y")
	reg.apply_telemetry("S2", {"model": model, "effort": None, "context": {"tokens": 1, "window": window}, "control": control or {"id": None, "model": None, "effort": None}})


def test_a_valid_pick_is_allowed_and_no_known_window_does_not_refuse():
	assert refusal(_reg(tokens=900_000), CAT, "S1", "sonnet", "high") is None
	assert refusal(_reg(), CAT, "S1", None, None) is None


def test_a_gone_or_unsupporting_session_and_a_bad_value_are_refused():
	reg = _reg()
	assert "no longer running" in refusal(reg, CAT, "S9", "opus", None)
	reg.get("S1").state = "lost"
	assert "no longer running" in refusal(reg, CAT, "S1", "opus", None)
	assert "older Switchboard mod" in refusal(_reg(supported=False), CAT, "S1", "opus", None)
	assert refusal(_reg(), CAT, "S1", "gpt", None).startswith("Cannot switch: unknown model")


def test_a_conversation_over_the_models_known_window_is_refused():
	reg = _reg(tokens=250_000)
	_other(reg, "claude-haiku-5-5", 200_000)
	assert "250,000 tokens and Haiku takes 200,000" in refusal(reg, CAT, "S1", "haiku", None)
	assert refusal(reg, CAT, "S1", "opus", None) is None


def test_a_session_on_a_pick_is_no_evidence_of_that_models_window():
	reg = _reg(tokens=250_000)
	_other(reg, "claude-haiku-5-5", 200_000, control={"id": None, "model": "haiku", "effort": None})
	assert refusal(reg, CAT, "S1", "haiku", None) is None


def test_a_request_repeats_until_its_own_id_is_confirmed():
	reg = _reg()
	rid = reg.request_control("S1", "sonnet", None)
	expected = {"id": rid, "model": "sonnet", "effort": None}
	assert reg.pending_control("S1") == expected == reg.pending_control("S1")
	reg.apply_telemetry("S1", {"control": {"id": None, "model": None, "effort": None}})
	assert reg.pending_control("S1") == expected
	reg.apply_telemetry("S1", {"control": expected})
	assert reg.pending_control("S1") is None
	assert (reg.get("S1").control_model, reg.get("S1").control_effort) == ("sonnet", None)
	assert reg.pending_control("S9") is None


def test_a_request_survives_a_restart_with_rtdbs_nulls_dropped():
	reg = _reg()
	rid = reg.request_control("S1", None, "low")
	payload = reg.get("S1").to_payload()
	payload["control_request"].pop("model")
	fresh = SessionRegistry()
	fresh.hydrate_record(payload)
	assert fresh.pending_control("S1") == {"id": rid, "model": None, "effort": "low"}
	assert fresh.get("S1").control_supported is True


def test_a_new_session_start_ends_the_pick():
	reg = _reg()
	reg.apply_telemetry("S1", {"control": {"id": "x", "model": "sonnet", "effort": "low"}})
	reg.record_session_start("S1", cwd="C:/Work/X")
	rec = reg.get("S1")
	assert (rec.control_supported, rec.control_model, rec.control_effort) == (False, None, None)


def test_a_new_session_start_drops_an_unconfirmed_request_and_a_reload_keeps_it():
	reg = _reg()
	reg.request_control("S1", "sonnet", None)
	reg.record_seen("S1", cwd="C:/Work/X", interactive=None, resumed=False)
	assert reg.pending_control("S1") is not None
	reg.record_session_start("S1", cwd="C:/Work/X")
	assert reg.pending_control("S1") is None


def test_an_unconfirmed_request_expires():
	reg = _reg()
	reg.request_control("S1", "sonnet", None)
	now = datetime.now(timezone.utc)
	assert reg.expire_controls(now.timestamp()) == []
	assert [r.cli_session_id for r in reg.expire_controls((now + timedelta(seconds=601)).timestamp())] == ["S1"]
	assert reg.pending_control("S1") is None


def test_the_control_report_is_validated():
	good = {"id": "x", "model": "sonnet", "effort": "low"}
	assert parse_telemetry({"control": good}) == {"control": good}
	for bad in ("x", {**good, "effort": "turbo"}, {**good, "model": 5}, {**good, "id": 5}):
		assert parse_telemetry({"control": bad}) == {}


async def _dispatch(reg, *commands):
	from server.gateway.dispatch import dispatch_session_control_commands
	backend = MagicMock(send_text=AsyncMock())
	logger = types.SimpleNamespace(info=AsyncMock(), surface_error=AsyncMock())

	async def listen(handler):
		for cmd in commands:
			await handler(cmd)
	backend.start_session_control_command_listener = listen
	await dispatch_session_control_commands(reg, CAT, backend, logger, MagicMock())
	return backend, logger


@pytest.mark.asyncio
async def test_a_command_queues_the_pick_and_a_refusal_goes_to_the_phone():
	reg = _reg()
	backend, _ = await _dispatch(reg, {"session_id": "S1", "model": "sonnet"})
	pick = reg.pending_control("S1")
	assert (pick["model"], pick["effort"]) == ("sonnet", None)
	backend.send_text.assert_not_awaited()
	backend, _ = await _dispatch(reg, {"session_id": "S9", "model": "sonnet"})
	assert "no longer running" in backend.send_text.await_args.args[0]


@pytest.mark.asyncio
async def test_a_command_without_a_session_is_logged_not_raised():
	_, logger = await _dispatch(_reg(), {"model": "sonnet"})
	logger.surface_error.assert_awaited_once()


@pytest.mark.asyncio
async def test_the_sweep_expires_a_request_and_tells_the_phone():
	from server.gateway.dispatch import _session_sweep_once
	reg = _reg()
	reg.request_control("S1", "sonnet", None)
	backend = MagicMock(send_text=AsyncMock())
	later = (datetime.now(timezone.utc) + timedelta(seconds=700)).timestamp()
	await _session_sweep_once(reg, lost_after_seconds=900, poll_lost_after_seconds=90, retention_hours=72, now_ts=later, backend=backend)
	assert "did not pick it up" in backend.send_text.await_args.args[0]
