"""Tests for the GET /stats endpoint (widget-facing roll-up)."""

import json
from datetime import datetime, timedelta, timezone

import pytest

from server.main import _build_stats_route, _compute_healthy
from server.registry import Conversation, Registry
from server.session_registry import SessionRegistry


def _make_request() -> "Request":
	from starlette.requests import Request
	scope = {"type": "http", "method": "GET", "headers": [], "query_string": b""}
	return Request(scope)


class _FakeLoopSup:
	"""Minimal stand-in for LoopSupervisor: health() returns an object with
	a consecutive_failures attribute, matching the real supervisor's contract."""

	def __init__(self, consecutive_failures: int) -> None:
		self._cf = consecutive_failures

	def health(self):
		class _H:
			pass
		h = _H()
		h.consecutive_failures = self._cf
		return h


class _FakeBackend:
	def __init__(self, listeners) -> None:
		self._listeners = listeners

	def listener_health(self):
		return list(self._listeners)


def _registry(active=0, ended=0, away=False):
	r = Registry()
	for i in range(active):
		r.conversations[f"a{i}"] = Conversation(id=f"a{i}", title="a", state="active")
	for i in range(ended):
		r.conversations[f"e{i}"] = Conversation(id=f"e{i}", title="e", state="ended")
	r.update_global_away_cache(away)
	return r


@pytest.mark.asyncio
async def test_stats_returns_all_keys_and_counts():
	registry = _registry(active=3, ended=2, away=True)
	registry.add(conversation_id="a0", cli_session_id="s-a0", sender="Claude", request_id="r1")
	registry.add(conversation_id="a1", cli_session_id="s-a1", sender="Claude WSL", request_id="r2")
	backend = _FakeBackend([{"name": "responses", "state": "live"}])
	loop_sups = {"dispatch_responses": _FakeLoopSup(0)}
	route = _build_stats_route(registry, backend, loop_sups)
	resp = await route(_make_request())
	body = json.loads(resp.body)
	assert set(body.keys()) == {
		"active_conversations", "pending_count",
		"oldest_pending_age_seconds", "away_mode", "healthy", "sessions", "needs_you", "quota",
	}
	assert body["active_conversations"] == 3
	assert body["pending_count"] == 2
	assert body["away_mode"] is True
	assert body["oldest_pending_age_seconds"] is not None
	assert body["healthy"] is True


@pytest.mark.asyncio
async def test_stats_empty_registry_oldest_is_null_and_healthy():
	registry = _registry()
	backend = _FakeBackend([])
	loop_sups = {"dispatch_responses": _FakeLoopSup(0)}
	route = _build_stats_route(registry, backend, loop_sups)
	resp = await route(_make_request())
	body = json.loads(resp.body)
	assert body["active_conversations"] == 0
	assert body["pending_count"] == 0
	assert body["oldest_pending_age_seconds"] is None
	assert body["away_mode"] is False
	assert body["healthy"] is True


@pytest.mark.asyncio
async def test_stats_unhealthy_when_listener_reconnecting():
	registry = _registry(active=1)
	backend = _FakeBackend([{"name": "responses", "state": "reconnecting"}])
	loop_sups = {"dispatch_responses": _FakeLoopSup(0)}
	route = _build_stats_route(registry, backend, loop_sups)
	resp = await route(_make_request())
	body = json.loads(resp.body)
	assert body["healthy"] is False


@pytest.mark.asyncio
async def test_stats_healthy_when_listener_stopped_or_starting():
	"""'stopped' is an intentional shutdown and 'starting' is transient; only
	'reconnecting' counts as unhealthy, matching _compute_healthy."""
	registry = _registry(active=1)
	backend = _FakeBackend([
		{"name": "responses", "state": "stopped"},
		{"name": "away_mode_global", "state": "starting"},
	])
	loop_sups = {"dispatch_responses": _FakeLoopSup(0)}
	route = _build_stats_route(registry, backend, loop_sups)
	resp = await route(_make_request())
	body = json.loads(resp.body)
	assert body["healthy"] is True


@pytest.mark.asyncio
async def test_stats_unhealthy_when_loop_has_consecutive_failures():
	registry = _registry(active=1)
	backend = _FakeBackend([{"name": "responses", "state": "live"}])
	loop_sups = {"dispatch_responses": _FakeLoopSup(2)}
	route = _build_stats_route(registry, backend, loop_sups)
	resp = await route(_make_request())
	body = json.loads(resp.body)
	assert body["healthy"] is False


@pytest.mark.asyncio
async def test_stats_listener_health_missing_treated_as_healthy():
	"""A backend without a listener_health method (or one that raises) must not
	500 the widget; absence of listener data rolls up as no-reconnecting-listener."""
	registry = _registry(active=1)

	class _NoHealthBackend:
		pass

	loop_sups = {"dispatch_responses": _FakeLoopSup(0)}
	route = _build_stats_route(registry, _NoHealthBackend(), loop_sups)
	resp = await route(_make_request())
	body = json.loads(resp.body)
	assert body["healthy"] is True


@pytest.mark.asyncio
async def test_stats_includes_sessions_block_with_counts_by_state():
	registry = _registry(active=1)
	backend = _FakeBackend([{"name": "responses", "state": "live"}])
	loop_sups = {"dispatch_responses": _FakeLoopSup(0)}
	session_registry = SessionRegistry()
	session_registry.record_session_start("sess-1", cwd="c:/work/sw")
	session_registry.upsert_from_hook("sess-2", state="active")
	session_registry.record_session_end("sess-2", reason="hook_sessionend", ended_at="t1")

	route = _build_stats_route(registry, backend, loop_sups, session_registry=session_registry)
	resp = await route(_make_request())
	body = json.loads(resp.body)

	assert body["sessions"]["total"] == 2
	assert body["sessions"]["by_state"] == {"idle": 1, "ended": 1}


@pytest.mark.asyncio
async def test_stats_sessions_block_defaults_when_session_registry_is_none():
	registry = _registry(active=1)
	backend = _FakeBackend([{"name": "responses", "state": "live"}])
	loop_sups = {"dispatch_responses": _FakeLoopSup(0)}

	route = _build_stats_route(registry, backend, loop_sups)
	resp = await route(_make_request())
	body = json.loads(resp.body)

	assert body["sessions"] == {"total": 0, "by_state": {}, "items": []}


def test_compute_healthy_true_when_no_reconnecting_and_no_failures():
	assert _compute_healthy([{"state": "live"}], [0]) is True


def test_compute_healthy_false_when_a_listener_is_reconnecting():
	assert _compute_healthy([{"state": "reconnecting"}], [0]) is False


def test_compute_healthy_true_for_stopped_or_starting_listeners():
	assert _compute_healthy([{"state": "stopped"}, {"state": "starting"}], [0]) is True


def test_compute_healthy_false_when_a_loop_has_consecutive_failures():
	assert _compute_healthy([{"state": "live"}], [0, 2]) is False


def test_compute_healthy_true_on_empty_inputs():
	assert _compute_healthy([], []) is True


def test_compute_healthy_ignores_non_dict_listener_entries():
	assert _compute_healthy([None, {"state": "live"}], [0]) is True


@pytest.mark.asyncio
async def test_stats_needs_you_live_pending_is_ask():
	registry = _registry(active=1)
	registry.add(conversation_id="a0", cli_session_id="s-live", sender="Claude", request_id="r1")
	route = _build_stats_route(registry, _FakeBackend([]), {"d": _FakeLoopSup(0)})
	body = json.loads((await route(_make_request())).body)
	assert body["needs_you"]["s-live"]["reason"] == "ask"
	assert 0.0 <= body["needs_you"]["s-live"]["age_seconds"] < 60.0


@pytest.mark.asyncio
async def test_stats_needs_you_includes_parked_pending():
	registry = _registry(active=1)
	registry.add_parked(conversation_id="a0", cli_session_id="s-parked", sender="Claude", request_id="r1",
		started_at=datetime.now(timezone.utc) - timedelta(seconds=300))
	route = _build_stats_route(registry, _FakeBackend([]), {"d": _FakeLoopSup(0)})
	body = json.loads((await route(_make_request())).body)
	assert body["needs_you"]["s-parked"]["reason"] == "ask"
	assert body["needs_you"]["s-parked"]["age_seconds"] >= 300.0


@pytest.mark.asyncio
async def test_stats_needs_you_oldest_age_wins_across_conversations():
	registry = _registry(active=2)
	registry.add(conversation_id="a0", cli_session_id="s-x", sender="Claude", request_id="r1")
	registry.add_parked(conversation_id="a1", cli_session_id="s-x", sender="Claude", request_id="r2",
		started_at=datetime.now(timezone.utc) - timedelta(seconds=500))
	route = _build_stats_route(registry, _FakeBackend([]), {"d": _FakeLoopSup(0)})
	body = json.loads((await route(_make_request())).body)
	assert body["needs_you"]["s-x"]["age_seconds"] >= 500.0


@pytest.mark.asyncio
async def test_stats_needs_you_empty_when_nothing_pending():
	registry = _registry(active=1)
	route = _build_stats_route(registry, _FakeBackend([]), {"d": _FakeLoopSup(0)})
	body = json.loads((await route(_make_request())).body)
	assert body["needs_you"] == {}


@pytest.mark.asyncio
async def test_stats_lists_live_sessions_with_their_telemetry():
	session_registry = SessionRegistry()
	session_registry.record_session_start("sess-1", cwd="C:/Work/Switchboard")
	session_registry.apply_telemetry("sess-1", {
		"context": {"tokens": 412000, "window": 1000000}, "model": "claude-opus-5-5", "effort": "high",
		"title": {"name": "Watchtower metrics reads", "source": "ai-title"},
	})
	session_registry.record_session_start("sess-2", cwd="C:/Work/X")
	session_registry.record_session_end("sess-2", reason="exit", ended_at="t")
	route = _build_stats_route(_registry(), _FakeBackend([]), {}, session_registry=session_registry)
	body = json.loads((await route(_make_request())).body)
	assert body["sessions"]["items"] == [{
		"session_id": "sess-1", "name": "Watchtower metrics reads", "cwd": "C:/Work/Switchboard",
		"surface": "windows", "state": "idle", "model_label": "Opus 5.5 · high", "effort": "high",
		"context_pct": 0.412, "context_tokens": 412000, "context_window": 1000000,
	}]


@pytest.mark.asyncio
async def test_stats_carries_the_quota_reading_or_null():
	from server.quota_store import QuotaStore
	quota = QuotaStore()
	route = _build_stats_route(_registry(), _FakeBackend([]), {}, quota_store=quota)
	assert json.loads((await route(_make_request())).body)["quota"] is None
	quota.apply([{"kind": "five_hour", "percent_used": 10, "resets_at": None}], "t1")
	body = json.loads((await route(_make_request())).body)
	assert body["quota"] == {"five_hour": {"percent_used": 10, "resets_at": None}, "received_at": "t1"}


@pytest.mark.asyncio
async def test_stats_needs_you_ignores_a_record_from_before_the_approval_marker_was_retired():
	sreg = SessionRegistry()
	sreg.hydrate_record({
		"cli_session_id": "s-old", "cwd": "C:/Work/X", "state": "active",
		"last_event_at": "2026-10-10T12:00:00+00:00",
		"in_tool": True, "title_state": "star", "blocked_on_approval": True,
	})
	route = _build_stats_route(_registry(), _FakeBackend([]), {"d": _FakeLoopSup(0)}, session_registry=sreg)
	body = json.loads((await route(_make_request())).body)
	assert body["needs_you"] == {}


async def _needs_you(registry, sessions):
	route = _build_stats_route(registry, _FakeBackend([]), {"d": _FakeLoopSup(0)}, session_registry=sessions)
	return json.loads((await route(_make_request())).body)["needs_you"]


@pytest.mark.asyncio
async def test_stats_needs_you_names_what_a_session_waits_for_at_its_terminal():
	since = datetime.now(timezone.utc) - timedelta(seconds=300)
	sessions = SessionRegistry(now=since.isoformat)
	sessions.apply_telemetry("s1", {"waiting_for": "plan approval"})
	entry = (await _needs_you(_registry(), sessions))["s1"]
	assert (entry["reason"], entry["waiting_for"]) == ("waiting", "plan approval")
	assert 300.0 <= entry["age_seconds"] < 360.0
	assert set(entry) == {"reason", "waiting_for", "age_seconds"}


@pytest.mark.asyncio
async def test_stats_needs_you_puts_an_ask_then_an_approval_before_the_wait():
	registry = _registry(active=1)
	registry.add(conversation_id="a0", cli_session_id="s-ask", sender="Claude", request_id="r1")
	sessions = SessionRegistry()
	for sid in ("s-ask", "s-approval"):
		sessions.apply_telemetry(sid, {"waiting_for": "permission prompt"})
	sessions.set_awaiting_approval("s-approval", datetime.now(timezone.utc).isoformat())
	body = await _needs_you(registry, sessions)
	assert [body[sid]["reason"] for sid in ("s-ask", "s-approval")] == ["ask", "approval"]
	assert all("waiting_for" not in entry for entry in body.values())


@pytest.mark.asyncio
async def test_stats_needs_you_leaves_out_the_wait_of_a_session_that_is_over():
	sessions = SessionRegistry()
	for sid in ("s-ended", "s-lost"):
		sessions.apply_telemetry(sid, {"waiting_for": "dialog open"})
	sessions.get("s-ended").state = "ended"
	sessions.get("s-lost").state = "lost"
	assert await _needs_you(_registry(), sessions) == {}
