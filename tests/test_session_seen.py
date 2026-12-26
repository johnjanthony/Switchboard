"""SessionRegistry.record_seen and POST /sessions/{sid}/seen: a process that is now under this session id."""
from datetime import datetime

import pytest
from starlette.applications import Starlette
from starlette.testclient import TestClient

from server.session_registry import SessionRegistry
from tests.test_main_routes import _assert_revived, _dormant_world
from tests.test_member_lifecycle import _Log, _pump

LATER = "2026-11-20T12:00:00+00:00"
ENDED_AT = "2026-11-19T12:00:00+00:00"


def _reg():
	clock = {"t": 100.0, "now": ENDED_AT}
	reg = SessionRegistry(now=lambda: clock["now"], mono=lambda: clock["t"])
	return reg, clock


def _app(sessions, registry=None, backend=None, logger=None):
	from server.main import _build_seen_route, _build_session_start_route
	logger = logger or _Log()
	app = Starlette()
	app.add_route("/sessions/{sid}/seen", _build_seen_route(sessions, logger, registry, backend), methods=["POST"])
	app.add_route("/session_start", _build_session_start_route(sessions, logger, registry, backend), methods=["POST"])
	return TestClient(app)


def _busy_session(reg):
	"""A session in the middle of a turn, with a pick and everything its mod reported."""
	reg.record_session_start("s", cwd="C:/Work/X", interactive=True)
	reg.upsert_from_hook("s", state="active", event="PreToolUse")
	reg.apply_telemetry("s", {
		"control": {"id": "x", "model": "sonnet", "effort": "low"}, "background_agents": 2, "can_hand_off": True,
	})
	reg.request_control("s", "opus", None)
	reg.request_stop("s")
	reg.request_handoff("s")


def _kept(rec):
	return (
		rec.state, rec.started_at, rec.control_supported, rec.control_model, rec.control_effort,
		rec.control_request["model"], rec.background_agents, rec.can_hand_off, rec.stop_pending,
		rec.handoff_requested_at,
	)


def _end(reg):
	reg.record_session_end("s", reason="logout", ended_at=ENDED_AT)


def test_an_unknown_session_gets_a_record_with_its_folder_and_surface():
	reg, _ = _reg()
	rec = reg.record_seen("s", cwd="/home/john/work/x", interactive=True)
	assert (rec.cwd, rec.surface, rec.interactive, rec.state) == ("/home/john/work/x", "wsl", True, "idle")
	assert reg.last_life("s") == 100.0
	assert reg.has_polled("s") is False


def test_a_record_a_poll_just_made_gets_its_folder_and_interactive():
	reg, _ = _reg()
	mirrored = []
	reg.note_poll("s")
	reg.set_mirror(lambda sid, payload: mirrored.append(payload))
	reg.record_seen("s", cwd="/home/john/work/x", interactive=True)
	rec = reg.get("s")
	assert (rec.cwd, rec.surface, rec.interactive) == ("/home/john/work/x", "wsl", True)
	assert [p["cwd"] for p in mirrored] == ["/home/john/work/x"]
	assert reg.has_polled("s") is True


def test_a_known_folder_and_surface_are_kept_and_an_unknown_interactive_changes_nothing():
	reg, clock = _reg()
	reg.record_session_start("s", cwd="C:/Work/X", interactive=True)
	clock["t"], clock["now"] = 250.0, LATER
	rec = reg.record_seen("s", cwd="/elsewhere", interactive=None)
	assert (rec.cwd, rec.surface, rec.interactive) == ("C:/Work/X", "windows", True)
	assert rec.last_event_at == LATER
	assert reg.last_life("s") == 250.0


@pytest.mark.parametrize("resumed", [False, True])
def test_a_session_that_is_not_ended_keeps_its_turn_and_what_its_mod_reported(resumed):
	reg, clock = _reg()
	_busy_session(reg)
	before = _kept(reg.get("s"))
	clock["now"] = LATER
	body = {"cwd": "C:/Work/X", "interactive": True, "resumed": resumed}
	assert _app(reg).post("/sessions/s/seen", json=body).status_code == 200
	assert _kept(reg.get("s")) == before
	assert reg.get("s").state == "active"


def test_a_reload_start_keeps_the_turn_and_what_the_mod_reported():
	reg, clock = _reg()
	_busy_session(reg)
	before = _kept(reg.get("s"))
	clock["now"] = LATER
	resp = _app(reg).post("/session_start", json={"session_id": "s", "cwd": "C:/Work/X", "reload": True})
	assert resp.status_code == 200
	assert _kept(reg.get("s")) == before


@pytest.mark.parametrize("path,body", [
	("/sessions/s/seen", {"cwd": "C:/Work/Y", "interactive": False, "resumed": False}),
	("/session_start", {"session_id": "s", "cwd": "C:/Work/Y", "reload": True}),
])
def test_an_ended_session_stays_ended(path, body):
	reg, clock = _reg()
	reg.record_session_start("s", cwd="C:/Work/X", interactive=True)
	_end(reg)
	before = reg.get("s").to_payload()
	clock["t"], clock["now"] = 300.0, LATER
	assert _app(reg).post(path, json=body).status_code == 200
	assert reg.get("s").to_payload() == before
	assert reg.last_life("s") == 300.0


def test_a_resumed_ended_session_starts_a_new_life_that_its_polls_count_for():
	reg, clock = _reg()
	_busy_session(reg)
	reg.note_poll("s")
	_end(reg)
	clock["t"], clock["now"] = 5000.0, LATER
	body = {"cwd": "C:/Work/X", "interactive": False, "resumed": True}
	assert _app(reg).post("/sessions/s/seen", json=body).status_code == 200
	rec = reg.get("s")
	assert (rec.state, rec.state_detail, rec.started_at, rec.end_reason) == ("idle", "resume", LATER, None)
	assert (rec.control_request, rec.background_agents, rec.can_hand_off) == (None, None, False)
	assert rec.interactive is False
	assert reg.has_polled("s") is False
	reg.note_poll("s")
	assert reg.has_polled("s") is True
	clock["t"] = 5091.0
	reg.sweep(now_ts=0, lost_after_seconds=900, poll_lost_after_seconds=90, retention_seconds=10**12)
	assert reg.get("s").state == "lost"


def test_a_lost_session_comes_back_and_its_old_poll_stamp_does_not_lose_it_again():
	reg, clock = _reg()
	reg.record_session_start("s", cwd="C:/Work/X")
	reg.note_poll("s")
	clock["t"] = 500.0
	sweep = dict(lost_after_seconds=900, poll_lost_after_seconds=90, retention_seconds=10**12)
	now_ts = datetime.fromisoformat(LATER).timestamp()
	reg.sweep(now_ts=now_ts, **sweep)
	assert reg.get("s").state == "lost"
	clock["now"] = LATER
	mirrored = []
	reg.set_mirror(lambda sid, payload: mirrored.append(payload))
	rec = reg.record_seen("s", cwd="C:/Work/X", interactive=None)
	assert (rec.state, rec.end_reason, rec.last_transition_source) == ("idle", None, "seen")
	assert [p["state"] for p in mirrored] == ["idle"]
	reg.sweep(now_ts=now_ts, **sweep)
	assert reg.get("s").state == "idle"


@pytest.mark.asyncio
async def test_seen_revives_the_member_of_a_resumed_lost_session():
	registry, backend, conv_id, sid, sessions = await _dormant_world()
	sessions.get(sid).state = "lost"
	log = _Log()
	body = {"cwd": "C:/X", "interactive": True, "resumed": True}
	assert _app(sessions, registry, backend, log).post(f"/sessions/{sid}/seen", json=body).status_code == 200
	_assert_revived(registry, conv_id, sid)
	assert log.infos[-1].endswith("trigger=load")


@pytest.mark.asyncio
async def test_a_reload_start_revives_as_a_reload():
	registry, backend, conv_id, sid, sessions = await _dormant_world()
	log = _Log()
	body = {"session_id": sid, "cwd": "C:/X", "reload": True}
	assert _app(sessions, registry, backend, log).post("/session_start", json=body).status_code == 200
	_assert_revived(registry, conv_id, sid)
	assert log.infos[-1].endswith("trigger=reload")


@pytest.mark.asyncio
async def test_a_resumed_ended_session_closes_the_window_of_its_last_life():
	registry, backend, conv_id, sid, sessions = await _dormant_world()
	sessions.record_session_end(sid, reason="logout", ended_at=ENDED_AT)
	registry.handoffs[sid] = "kept"
	body = {"cwd": "C:/X", "resumed": True}
	assert _app(sessions, registry, backend).post(f"/sessions/{sid}/seen", json=body).status_code == 200
	await _pump()
	member = registry.conversations[conv_id].members_active[sid]
	assert member.alive is False and member.session_end_reason == "restarted"
	assert sid not in registry.lost_dormant and sid not in registry.session_to_conversation_id
	assert sid not in registry.handoffs
	assert sessions.get(sid).state == "idle"


@pytest.mark.parametrize("content", [b"not json", b"", b"[1]", b'"s"'])
def test_a_malformed_body_changes_nothing_and_is_logged(content):
	reg, _ = _reg()
	log = _Log()
	assert _app(reg, logger=log).post("/sessions/s/seen", content=content).status_code == 200
	assert reg.get("s") is None
	assert len(log.infos) == 1 and log.infos[0].startswith("session_seen_malformed: session=s ")


def test_fields_of_the_wrong_type_are_left_out():
	reg, _ = _reg()
	body = {"cwd": 7, "interactive": "yes", "resumed": "yes"}
	client = _app(reg)
	assert client.post("/sessions/s/seen", json=body).status_code == 200
	rec = reg.get("s")
	assert (rec.cwd, rec.interactive) == ("", None)
	_end(reg)
	assert client.post("/sessions/s/seen", json=body).status_code == 200
	assert rec.state == "ended"
