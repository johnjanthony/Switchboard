"""GET /sessions/{sid}/inbox and POST /sessions/{sid}/stop: the Claude Code
mod's single read route, and the stop it carries."""

import json

import pytest
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.testclient import TestClient

from server.registry import Registry
from server.session_registry import STOP_FRESH_SECONDS, SessionRegistry
from tests.conftest import make_registry_with_loopback


class _Mono:
	def __init__(self) -> None:
		self.t = 1000.0

	def __call__(self) -> float:
		return self.t


def _app(registry, sessions):
	from server.main import _build_inbox_route, _build_stop_route
	app = Starlette()
	app.add_route("/sessions/{sid}/inbox", _build_inbox_route(registry, sessions), methods=["GET"])
	app.add_route("/sessions/{sid}/stop", _build_stop_route(sessions), methods=["POST"])
	return app


def _sessions(*ids: str, mono=None) -> SessionRegistry:
	sessions = SessionRegistry(mono=mono)
	for sid in ids:
		sessions.record_session_start(sid, cwd="C:/Work/X")
	return sessions


def test_inbox_pops_notices_once():
	sessions = _sessions("s1")
	sessions.queue_notice("s1", "John (from phone): hi")
	with TestClient(_app(Registry(), sessions)) as client:
		first = client.get("/sessions/s1/inbox").json()
		second = client.get("/sessions/s1/inbox").json()
	assert first == {"notices": ["John (from phone): hi"], "stop": False, "away": False, "pending_ask": False, "round_waits": False, "control": None, "keep_warm": False}
	assert second["notices"] == []


def test_inbox_repeats_an_unconfirmed_model_pick():
	sessions = _sessions("s1")
	request_id = sessions.request_control("s1", "sonnet", "low")
	with TestClient(_app(Registry(), sessions)) as client:
		for _ in range(2):
			assert client.get("/sessions/s1/inbox").json()["control"] == {"id": request_id, "model": "sonnet", "effort": "low"}


def test_inbox_reports_global_away_mode():
	registry = Registry()
	registry.global_away_mode = True
	with TestClient(_app(registry, _sessions("s1"))) as client:
		assert client.get("/sessions/s1/inbox").json()["away"] is True


def test_inbox_for_an_unknown_session_has_nothing_but_still_reads_away():
	registry = Registry()
	registry.global_away_mode = True
	with TestClient(_app(registry, _sessions())) as client:
		body = client.get("/sessions/nope/inbox").json()
	assert body == {"notices": [], "stop": False, "away": True, "pending_ask": False, "round_waits": False, "control": None, "keep_warm": False}


@pytest.mark.asyncio
async def test_inbox_reports_a_live_blocking_ask():
	from server.main import _build_inbox_route
	registry = make_registry_with_loopback()
	registry.bind_session("sess-live", "conv-1")
	registry.add("conv-1", "sess-live", "claude", "req-1")
	route = _build_inbox_route(registry, _sessions("sess-live"))
	scope = {"type": "http", "method": "GET", "headers": [], "query_string": b"", "path_params": {"sid": "sess-live"}}
	body = json.loads((await route(Request(scope))).body)
	assert body["pending_ask"] is True
	assert body["round_waits"] is False


def test_stop_is_queued_and_reported_once():
	sessions = _sessions("s1")
	with TestClient(_app(Registry(), sessions)) as client:
		assert client.post("/sessions/s1/stop").json() == {"queued": True}
		assert client.get("/sessions/s1/inbox").json()["stop"] is True
		assert client.get("/sessions/s1/inbox").json()["stop"] is False


def test_stop_for_an_unknown_session_is_not_queued():
	with TestClient(_app(Registry(), _sessions())) as client:
		assert client.post("/sessions/nope/stop").json() == {"queued": False}


def test_a_stop_older_than_the_window_is_dropped():
	mono = _Mono()
	sessions = _sessions("s1", mono=mono)
	assert sessions.request_stop("s1") is True
	mono.t += STOP_FRESH_SECONDS + 1
	assert sessions.take_stop("s1") is False
	assert sessions.take_stop("s1") is False


def test_a_stop_inside_the_window_is_taken():
	mono = _Mono()
	sessions = _sessions("s1", mono=mono)
	sessions.request_stop("s1")
	mono.t += STOP_FRESH_SECONDS - 1
	assert sessions.take_stop("s1") is True


def test_only_the_pending_flag_of_a_stop_is_persisted():
	sessions = _sessions("s1")
	sessions.request_stop("s1")
	assert [key for key in sessions.get("s1").to_payload() if "stop" in key] == ["stop_pending"]


def test_the_inbox_is_behind_the_bearer_gate_for_a_non_loopback_peer():
	from server.http_auth import TokenAuthMiddleware
	app = TokenAuthMiddleware(_app(Registry(), _sessions("s1")), token="tok")
	with TestClient(app) as client:
		assert client.get("/sessions/s1/inbox").status_code == 401
		assert client.get("/sessions/s1/inbox", headers={"Authorization": "Bearer tok"}).status_code == 200


def test_held_replies_arrive_with_the_first_poll():
	from server.held_replies import HeldReplies
	from server.main import _build_inbox_route
	from tests.test_held_replies import AT, FakeStore
	from tests.test_hydration import make_logger
	held = HeldReplies(FakeStore(), make_logger())
	held.load({"s1": {"-O1": {"text": "one", "at": AT}}})
	sessions = _sessions("s1")
	sessions.queue_notice("s1", "John (from phone): and this")
	app = Starlette()
	app.add_route("/sessions/{sid}/inbox", _build_inbox_route(Registry(), sessions, held=held), methods=["GET"])
	with TestClient(app) as client:
		first = client.get("/sessions/s1/inbox").json()["notices"]
		second = client.get("/sessions/s1/inbox").json()["notices"]
	assert first == ["John (said 2026-12-23 14:05 UTC, held until you ran again): one", "John (from phone): and this"]
	assert second == []


def test_inbox_asks_afresh_whether_caches_may_be_kept_warm():
	from server.main import _build_inbox_route
	allowed = [True, False]
	app = Starlette()
	app.add_route("/sessions/{sid}/inbox", _build_inbox_route(Registry(), _sessions("s1"), keep_warm=lambda: allowed.pop(0)), methods=["GET"])
	with TestClient(app) as client:
		assert [client.get("/sessions/s1/inbox").json()["keep_warm"] for _ in range(2)] == [True, False]
