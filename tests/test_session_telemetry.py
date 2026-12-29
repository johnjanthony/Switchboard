"""Telemetry reports from the Claude Code mod: validation and the session
fields they write."""

from datetime import datetime

import pytest

from server.session_registry import SessionRegistry
from server.telemetry import parse_telemetry


def _reg():
	return SessionRegistry(now=lambda: "2026-10-10T12:00:00+00:00")


def test_parse_keeps_a_valid_report():
	report = parse_telemetry({
		"context": {"tokens": 412000, "window": 1000000, "percent": 41},
		"rate_limits": [
			{"kind": "five_hour", "percent_used": 23.5, "resets_at": "2026-10-10T18:00:00Z"},
			{"kind": "seven_day", "percent_used": 61},
		],
		"model": "claude-opus-5-5",
		"effort": "high",
		"title": {"name": "Watchtower metrics reads", "source": "ai-title"},
	})
	assert report == {
		"context": {"tokens": 412000, "window": 1000000},
		"rate_limits": [
			{"kind": "five_hour", "percent_used": 23.5, "resets_at": "2026-10-10T18:00:00Z"},
			{"kind": "seven_day", "percent_used": 61, "resets_at": None},
		],
		"model": "claude-opus-5-5",
		"effort": "high",
		"title": {"name": "Watchtower metrics reads", "source": "ai-title"},
	}


def test_parse_drops_each_bad_field_and_keeps_the_rest():
	report = parse_telemetry({
		"context": {"tokens": 5, "window": 0},
		"rate_limits": [
			{"kind": "five_hour", "percent_used": 150},
			{"kind": "spend_limit", "percent_used": 10},
			{"kind": "seven_day", "percent_used": 40, "resets_at": "not a time"},
		],
		"model": "",
		"effort": "turbo",
		"title": {"name": "x", "source": "filename"},
		"unknown": 1,
	})
	assert report == {"rate_limits": [{"kind": "seven_day", "percent_used": 40, "resets_at": None}]}


def test_parse_drops_negative_tokens_but_keeps_the_window():
	assert parse_telemetry({"context": {"tokens": -1, "window": 200000}}) == {"context": {"tokens": None, "window": 200000}}


def test_parse_rejects_booleans_posing_as_numbers():
	assert parse_telemetry({"context": {"window": True}, "rate_limits": [{"kind": "five_hour", "percent_used": False}]}) == {}


def test_parse_keeps_a_null_effort_as_a_clear():
	assert parse_telemetry({"model": "claude-haiku-5-5", "effort": None}) == {"model": "claude-haiku-5-5", "effort": None}


def test_parse_ignores_a_body_that_is_not_an_object():
	assert parse_telemetry(["context"]) == {}
	assert parse_telemetry(None) == {}


def test_context_sets_tokens_window_and_a_fractional_pct():
	reg = _reg()
	reg.record_session_start("s1", cwd="C:/Work/X")
	rec = reg.apply_telemetry("s1", {"context": {"tokens": 412000, "window": 1000000}})
	assert (rec.context_tokens, rec.context_window, rec.context_pct) == (412000, 1000000, 0.412)


def test_context_without_tokens_clears_the_pct():
	reg = _reg()
	reg.apply_telemetry("s1", {"context": {"tokens": 1000, "window": 200000}})
	rec = reg.apply_telemetry("s1", {"context": {"tokens": None, "window": 200000}})
	assert (rec.context_tokens, rec.context_window, rec.context_pct) == (None, 200000, None)


def test_model_and_effort_set_and_a_null_effort_clears():
	reg = _reg()
	reg.apply_telemetry("s1", {"model": "claude-opus-5-5", "effort": "xhigh"})
	rec = reg.apply_telemetry("s1", {"model": "claude-haiku-5-5", "effort": None})
	assert (rec.model, rec.effort) == ("claude-haiku-5-5", None)


def test_a_report_without_model_leaves_model_and_effort():
	reg = _reg()
	reg.apply_telemetry("s1", {"model": "claude-opus-5-5", "effort": "high"})
	rec = reg.apply_telemetry("s1", {"context": {"tokens": 1, "window": 10}})
	assert (rec.model, rec.effort) == ("claude-opus-5-5", "high")


def test_title_sets_name_and_source():
	reg = _reg()
	rec = reg.apply_telemetry("s1", {"title": {"name": "Fix undo", "source": "custom-title"}})
	assert (rec.name, rec.name_source) == ("Fix undo", "custom-title")


def test_a_report_for_an_unknown_session_creates_it_and_session_start_keeps_the_fields():
	# session.measure fires about 270 ms before session.start in interactive sessions.
	reg = _reg()
	reg.apply_telemetry("s1", {"context": {"tokens": 10, "window": 100}, "model": "claude-opus-5-5", "effort": "high"})
	assert reg.get("s1").source == "telemetry"
	rec = reg.record_session_start("s1", cwd="C:/Work/X")
	assert (rec.cwd, rec.context_tokens, rec.model, rec.effort) == ("C:/Work/X", 10, "claude-opus-5-5", "high")


def test_an_ended_record_ignores_reports():
	reg = _reg()
	reg.record_session_start("s1", cwd="C:/Work/X")
	reg.record_session_end("s1", reason="exit", ended_at="2026-10-10T11:00:00+00:00")
	assert reg.apply_telemetry("s1", {"model": "claude-opus-5-5"}) is None
	rec = reg.get("s1")
	assert (rec.model, rec.last_event_at) == (None, "2026-10-10T11:00:00+00:00")


def test_a_report_updates_a_lost_record_without_reviving_it():
	reg = _reg()
	rec = reg.record_session_start("s1", cwd="C:/Work/X")
	rec.state = "lost"
	reg.apply_telemetry("s1", {"model": "claude-opus-5-5"})
	assert (reg.get("s1").state, reg.get("s1").model) == ("lost", "claude-opus-5-5")


def test_an_identical_report_does_not_rewrite_the_mirror():
	calls = []
	reg = _reg()
	reg.set_mirror(lambda sid, payload: calls.append(payload))
	reg.apply_telemetry("s1", {"model": "claude-opus-5-5", "effort": "high"})
	n = len(calls)
	reg.apply_telemetry("s1", {"model": "claude-opus-5-5", "effort": "high"})
	assert len(calls) == n
	assert calls[-1]["model_label"] == "Opus 5.5 · high"


class _TickingNow:
	"""now() that moves a second on every call, as the real clock does between reports."""

	def __init__(self) -> None:
		self.seconds = 0

	def __call__(self) -> str:
		self.seconds += 1
		return f"2026-10-10T12:00:{self.seconds:02d}+00:00"


def test_an_unchanged_report_bumps_last_event_at_but_writes_no_mirror():
	calls = []
	reg = SessionRegistry(now=_TickingNow())
	reg.set_mirror(lambda sid, payload: calls.append(payload))
	reg.apply_telemetry("s1", {"model": "claude-opus-5-5", "effort": "high"})
	n, first = len(calls), reg.get("s1").last_event_at
	reg.apply_telemetry("s1", {"model": "claude-opus-5-5", "effort": "high"})
	# Rate limits go to the quota store, so a rate-limits-only report changes nothing here.
	reg.apply_telemetry("s1", {"rate_limits": [{"kind": "five_hour", "percent_used": 10, "resets_at": None}]})
	assert len(calls) == n
	assert reg.get("s1").last_event_at > first


def test_a_changed_report_under_a_moving_clock_still_writes_the_mirror():
	calls = []
	reg = SessionRegistry(now=_TickingNow())
	reg.set_mirror(lambda sid, payload: calls.append(payload))
	reg.apply_telemetry("s1", {"model": "claude-opus-5-5", "effort": "high"})
	n = len(calls)
	reg.apply_telemetry("s1", {"effort": "xhigh"})
	assert len(calls) == n + 1
	assert calls[-1]["effort"] == "xhigh"


def test_context_fields_survive_hydration():
	reg = _reg()
	reg.apply_telemetry("s1", {"context": {"tokens": 10, "window": 100}})
	reg2 = _reg()
	reg2.hydrate_record(reg.get("s1").to_payload())
	rec = reg2.get("s1")
	assert (rec.context_tokens, rec.context_window, rec.context_pct) == (10, 100, 0.1)


_FP = "32495c7f04ecccc8c3dddc24cf463335502ae7eb098a8cffce64442bb67c06b5"


def test_parse_keeps_a_valid_mod_fingerprint_and_drops_a_bad_one():
	assert parse_telemetry({"mod_fingerprint": _FP}) == {"mod_fingerprint": _FP}
	for bad in (_FP.upper(), _FP[:-1], 42, None, _FP + "0"):
		assert parse_telemetry({"mod_fingerprint": bad}) == {}


_OTHER = "0" * 64


def test_a_reported_fingerprint_is_judged_against_the_repo():
	reg = _reg()
	reg.set_repo_mod_fingerprint(_FP)
	rec = reg.apply_telemetry("S1", {"mod_fingerprint": _FP})
	assert (rec.mod_fingerprint, rec.mod_stale) == (_FP, False)
	rec = reg.apply_telemetry("S2", {"mod_fingerprint": _OTHER})
	assert rec.mod_stale is True
	assert reg.apply_telemetry("S3", {"model": "claude-opus-5-5"}).mod_stale is None


def test_a_null_repo_fingerprint_judges_nothing():
	reg = _reg()
	reg.apply_telemetry("S1", {"mod_fingerprint": _FP})
	assert reg.get("S1").mod_stale is None
	reg.set_repo_mod_fingerprint(None)
	assert reg.get("S1").mod_stale is None
	assert reg.mod_health() == {"repo_fingerprint": None, "stale_sessions": []}


def test_a_repo_change_rejudges_and_mirrors():
	reg = _reg()
	mirrored = []
	reg.set_mirror(lambda sid, payload: mirrored.append((sid, payload and payload["mod_stale"])))
	reg.set_repo_mod_fingerprint(_FP)
	reg.apply_telemetry("S1", {"mod_fingerprint": _FP})
	mirrored.clear()
	reg.set_repo_mod_fingerprint(_OTHER)
	assert reg.get("S1").mod_stale is True
	assert mirrored == [("S1", True)]
	reg.set_repo_mod_fingerprint(_OTHER)
	assert mirrored == [("S1", True)]


def test_a_record_hydrated_before_the_change_has_no_fingerprint():
	reg = _reg()
	reg.set_repo_mod_fingerprint(_FP)
	reg.hydrate_record({"cli_session_id": "S1", "state": "idle", "last_event_at": "2026-10-10T12:00:00+00:00"})
	rec = reg.get("S1")
	assert (rec.mod_fingerprint, rec.mod_stale) == (None, None)
	reg.apply_telemetry("S1", {"mod_fingerprint": _OTHER})
	assert rec.mod_stale is True


def test_mod_health_lists_live_and_lost_stale_sessions_never_ended_ones():
	reg = _reg()
	reg.set_repo_mod_fingerprint(_FP)
	for sid in ("S1", "S2", "S3", "S4"):
		reg.apply_telemetry(sid, {"mod_fingerprint": _OTHER})
	reg.apply_telemetry("S4", {"mod_fingerprint": _FP})
	reg.get("S2").state = "lost"
	reg.record_session_end("S3", reason="exit", ended_at="2026-10-10T12:00:00+00:00")
	assert reg.mod_health() == {"repo_fingerprint": _FP, "stale_sessions": ["S1", "S2"]}


@pytest.mark.parametrize("word", ["p", "permission prompt", "plan approval", "a word the engine adds later", "x" * 60, None])
def test_parse_keeps_what_a_session_waits_for(word):
	assert parse_telemetry({"waiting_for": word}) == {"waiting_for": word}


@pytest.mark.parametrize("word", ["", "x" * 61, 5, True, ["dialog open"]])
def test_parse_drops_a_bad_wait(word):
	assert parse_telemetry({"waiting_for": word, "model": "m"}) == {"model": "m"}


def _clocked():
	clock = {"now": "2026-10-10T12:00:00+00:00"}
	return SessionRegistry(now=lambda: clock["now"]), clock


def _waiting(reg, sid="s1"):
	rec = reg.get(sid)
	return rec.waiting_for, rec.waiting_since


def test_waiting_since_moves_only_when_the_word_changes():
	reg, clock = _clocked()
	reg.apply_telemetry("s1", {"waiting_for": "input needed"})
	assert _waiting(reg) == ("input needed", "2026-10-10T12:00:00+00:00")
	clock["now"] = "2026-10-10T12:01:00+00:00"
	reg.apply_telemetry("s1", {"waiting_for": "input needed"})
	reg.apply_telemetry("s1", {"model": "m"})
	assert _waiting(reg) == ("input needed", "2026-10-10T12:00:00+00:00")
	reg.apply_telemetry("s1", {"waiting_for": "dialog open"})
	assert _waiting(reg) == ("dialog open", "2026-10-10T12:01:00+00:00")
	reg.apply_telemetry("s1", {"waiting_for": None})
	assert _waiting(reg) == (None, None)


def test_a_report_of_only_a_wait_is_mirrored_when_it_changes():
	reg, clock = _clocked()
	reg.record_session_start("s1", cwd="C:/Work/X")
	writes = []
	reg.set_mirror(lambda sid, payload: writes.append((payload["waiting_for"], payload["waiting_since"])))
	reg.apply_telemetry("s1", {"waiting_for": "dialog open"})
	clock["now"] = "2026-10-10T12:01:00+00:00"
	reg.apply_telemetry("s1", {"waiting_for": "dialog open"})
	reg.apply_telemetry("s1", {"waiting_for": None})
	assert writes == [("dialog open", "2026-10-10T12:00:00+00:00"), (None, None)]


@pytest.mark.parametrize("end", [
	lambda reg: reg.record_session_start("s1", cwd="C:/Work/X"),
	lambda reg: reg.record_session_end("s1", reason="exit", ended_at="2026-10-10T12:00:00+00:00"),
	lambda reg: reg.sweep(
		now_ts=datetime.fromisoformat("2026-10-10T13:00:00+00:00").timestamp(),
		lost_after_seconds=900, poll_lost_after_seconds=90, retention_seconds=72 * 3600,
	),
	lambda reg: reg.succeed("s1", "s2"),
], ids=["new life", "session end", "lost", "succeeded"])
def test_a_wait_ends_with_the_session(end):
	reg, _ = _clocked()
	reg.apply_telemetry("s1", {"waiting_for": "permission prompt"})
	writes = {}
	reg.set_mirror(lambda sid, payload: writes.__setitem__(sid, payload))
	end(reg)
	assert _waiting(reg) == (None, None)
	assert (writes["s1"]["waiting_for"], writes["s1"]["waiting_since"]) == (None, None)


def test_a_successor_does_not_take_the_wait():
	reg, _ = _clocked()
	reg.apply_telemetry("s1", {"waiting_for": "permission prompt"})
	reg.succeed("s1", "s2")
	assert _waiting(reg, "s2") == (None, None)


def test_a_reload_or_a_swap_leaves_the_wait():
	reg, _ = _clocked()
	reg.apply_telemetry("s1", {"waiting_for": "input needed"})
	reg.record_seen("s1", cwd="C:/Work/X", interactive=True)
	assert _waiting(reg) == ("input needed", "2026-10-10T12:00:00+00:00")


def test_a_wait_survives_a_restart():
	before, _ = _clocked()
	stored = before.apply_telemetry("s1", {"waiting_for": "plan approval"}).to_payload()
	after, _ = _clocked()
	writes = []
	after.set_mirror(lambda sid, payload: writes.append(sid))
	after.hydrate_record(stored)
	assert _waiting(after) == ("plan approval", "2026-10-10T12:00:00+00:00")
	assert writes == []


def test_a_report_of_only_a_wait_leaves_last_event_at():
	reg, clock = _clocked()
	started = reg.record_session_start("s1", cwd="C:/Work/X").last_event_at
	writes = []
	reg.set_mirror(lambda sid, payload: writes.append((payload["waiting_for"], payload["last_event_at"])))
	for minute, word in enumerate(["dialog open", "dialog open", None], start=1):
		clock["now"] = f"2026-10-10T12:0{minute}:00+00:00"
		reg.apply_telemetry("s1", {"waiting_for": word})
		assert reg.get("s1").last_event_at == started
	assert writes == [("dialog open", started), (None, started)]


def test_a_report_of_a_wait_and_another_field_moves_last_event_at():
	reg, clock = _clocked()
	reg.record_session_start("s1", cwd="C:/Work/X")
	clock["now"] = "2026-10-10T12:01:00+00:00"
	reg.apply_telemetry("s1", {"waiting_for": "dialog open", "model": "m"})
	assert reg.get("s1").last_event_at == "2026-10-10T12:01:00+00:00"


def test_a_record_created_by_a_wait_has_a_last_event_at():
	reg, _ = _clocked()
	rec = reg.apply_telemetry("s1", {"waiting_for": None})
	assert rec.last_event_at == "2026-10-10T12:00:00+00:00"


def test_a_report_of_only_a_wait_is_proof_of_life():
	mono = {"now": 100.0}
	reg = SessionRegistry(now=lambda: "2026-10-10T12:00:00+00:00", mono=lambda: mono["now"])
	reg.record_session_start("s1", cwd="C:/Work/X")
	mono["now"] = 200.0
	reg.apply_telemetry("s1", {"waiting_for": None})
	assert reg.last_life("s1") == 200.0


def test_parse_keeps_a_folder_and_drops_a_bad_one():
	assert parse_telemetry({"cwd": "C:\\Work\\X"}) == {"cwd": "C:\\Work\\X"}
	for bad in ("", "  ", None, 5, "x" * 5000):
		assert parse_telemetry({"cwd": bad}) == {}


def test_a_reported_folder_replaces_the_one_the_session_started_in():
	mirrored = []
	reg = _reg()
	reg.set_mirror(lambda sid, payload: mirrored.append(payload))
	reg.record_session_start("s1", cwd="C:\\Users\\J\\.claude\\spares\\spare-x", interactive=False)
	mirrored.clear()
	reg.apply_telemetry("s1", {"cwd": "/home/john/work/x"})
	rec = reg.get("s1")
	assert (rec.cwd, rec.surface) == ("/home/john/work/x", "wsl")
	assert len(mirrored) == 1


def test_a_report_without_a_folder_leaves_it():
	reg = _reg()
	reg.record_session_start("s1", cwd="C:/Work/X")
	reg.apply_telemetry("s1", {"model": "claude-opus-5-6"})
	assert reg.get("s1").cwd == "C:/Work/X"


PING = {"nth": 1, "tokens": 428000, "read": 427998, "written": 4, "outcome": "warm"}


def test_parse_keeps_a_cache_ping():
	assert parse_telemetry({"cache_ping": {**PING, "extra": 1}}) == {"cache_ping": PING}


@pytest.mark.parametrize("bad", [
	None, "warm", {}, {**PING, "read": -1}, {**PING, "nth": True}, {**PING, "written": "4"}, {**PING, "outcome": ""}, {**PING, "outcome": "x" * 61},
])
def test_parse_drops_a_malformed_cache_ping(bad):
	assert parse_telemetry({"cache_ping": bad}) == {}
