"""POST /sessions/{sid}/last_words: what a session last said, for the phone's
board and Operator."""

from __future__ import annotations

import asyncio
from unittest.mock import MagicMock

import pytest
from starlette.applications import Starlette
from starlette.testclient import TestClient

from server.last_words import MAX_LINE, MAX_TEXT, last_line, parse_last_words
from server.session_registry import SessionRegistry
from tests.test_firebase_document_upload import _make_backend

NOW = 1_767_000_000_000
T1, T2 = NOW - 60_000, NOW - 1_000


# -- the body ---------------------------------------------------------------------

def test_the_end_of_a_long_text_is_kept():
	words = parse_last_words({"text": "x" * MAX_TEXT + " Shall I push?", "said_at": T1}, NOW)
	assert len(words.text) == MAX_TEXT and words.text.endswith(" Shall I push?") and words.cut


def test_a_short_text_is_whole_and_a_failure_says_so():
	words = parse_last_words({"text": "  Done.\n", "said_at": T1, "failed": True}, NOW)
	assert (words.text, words.failed, words.cut, words.said_at_ms) == ("Done.", True, False, T1)


@pytest.mark.parametrize("body", [None, [], {}, {"text": 3}, {"text": " \n"}])
def test_a_body_without_words_is_none(body):
	assert parse_last_words(body, NOW) is None


@pytest.mark.parametrize("at", [None, "x", True, float("nan"), float("inf"), NOW + 3_600_000, -5])
def test_a_time_that_cannot_be_is_now(at):
	# One from the future would keep every later report out.
	assert parse_last_words({"text": "a", "said_at": at}, NOW).said_at_ms == NOW


# -- the line ---------------------------------------------------------------------

@pytest.mark.parametrize("text, line", [
	("All tests pass.", "All tests pass."),
	("## Done\n\n- one\n- two\n\nShall I push **both** `branches` now?\n", "Shall I push both branches now?"),
	("Pick one:\n\n1. Push it\n2. Leave it", "Leave it"),
	("See [the PR](https://example.com/1) first.", "See the PR first."),
	("> quoted words", "quoted words"),
	("Shall I go on?\n\n| a | b |\n|---|---|\n| 1 | 2 |\n", "Shall I go on?"),
	("Run this:\n\n```bash\ngit push\n```\n", "Run this:"),
	("Shall I?\n\n---\n", "Shall I?"),
	("snake_case_name and 2 * 3 * 4 stay", "snake_case_name and 2 * 3 * 4 stay"),
	("```\nonly code\n```", ""),
	("Shall I?\n\n````md\n# Draft\n```js\nfoo()\n```\nmore\n````\n", "Shall I?"),
	("Shall I?\n\n- ```\n  code\n  ```\n", "Shall I?"),
	("Shall I?\n\n~~~\n```\ncode\n~~~\n", "Shall I?"),
	("Look at src/*.ts and test/*.ts now", "Look at src/*.ts and test/*.ts now"),
	("See [it](https://en.wikipedia.org/wiki/Lock_(computer_science)) first", "See it first"),
	("(*really*) and ***so***", "(really) and so"),
	("| only | table |", ""),
	("", ""),
])
def test_the_line_is_the_last_thing_that_reads_as_a_sentence(text, line):
	assert last_line(text) == line


def test_a_long_last_paragraph_is_cut_at_its_start():
	line = last_line("Much was done here. " * 20 + "Shall I push?")
	assert len(line) <= MAX_LINE and line.startswith("...") and line.endswith("Shall I push?") and not line.startswith("... ")


def test_a_fence_the_cut_left_open_does_not_hide_the_words_after_it():
	assert last_line("rest of some code\n```\n\nShall I push?") == "Shall I push?"


@pytest.mark.parametrize("line", ["a" + "`" * (MAX_TEXT - 1), "*a" * (MAX_TEXT // 2), "[" * MAX_TEXT, "[a](" * (MAX_TEXT // 4), "> " * (MAX_TEXT // 2), "- " * (MAX_TEXT // 2)])
def test_no_text_holds_the_server_up(line):
	import time
	start = time.perf_counter()
	last_line(line)
	assert time.perf_counter() - start < 0.2


# -- the record -------------------------------------------------------------------

def _sessions():
	sessions = SessionRegistry()
	sessions.record_session_start("S1", cwd="C:/Work/X")
	return sessions


def test_the_line_is_no_event_of_the_session():
	sessions = _sessions()
	mirrored = MagicMock()
	sessions.set_mirror(mirrored)
	rec = sessions.get("S1")
	before = (rec.last_event_at, rec.state)
	assert sessions.note_last_words("S1", "Shall I push?", "2026-12-29T15:00:00+00:00")
	assert (rec.last_event_at, rec.state) == before
	assert mirrored.call_args.args[1]["last_line"] == "Shall I push?"
	assert mirrored.call_args.args[1]["last_said_at"] == "2026-12-29T15:00:00+00:00"


def test_an_unknown_or_ended_session_takes_none():
	sessions = _sessions()
	assert not sessions.note_last_words("S9", "x", "2026-12-29T15:00:00+00:00") and sessions.get("S9") is None
	sessions.record_session_end("S1", reason="logout", ended_at="2026-12-29T14:00:00+00:00")
	assert not sessions.note_last_words("S1", "x", "2026-12-29T15:00:00+00:00") and sessions.get("S1").last_line is None


def test_the_line_survives_a_restart():
	sessions = _sessions()
	sessions.note_last_words("S1", "Shall I push?", "2026-12-29T15:00:00+00:00")
	fresh = SessionRegistry()
	fresh.hydrate_record(sessions.get("S1").to_payload())
	assert (fresh.get("S1").last_line, fresh.get("S1").last_said_at) == ("Shall I push?", "2026-12-29T15:00:00+00:00")


# -- the route ---------------------------------------------------------------------

class _Backend:
	def __init__(self) -> None:
		self.writes: list = []
		self.fail = False

	async def write_session_last(self, sid, node):
		if self.fail:
			raise RuntimeError("firebase down")
		self.writes.append((sid, node))


class _Logger:
	def __init__(self) -> None:
		self.errors: list[str] = []

	async def surface_error(self, msg):
		self.errors.append(msg)


@pytest.fixture
def rig():
	from server.main import _build_last_words_route
	sessions, backend, logger = _sessions(), _Backend(), _Logger()
	app = Starlette()
	app.add_route("/sessions/{sid}/last_words", _build_last_words_route(sessions, backend, logger, clock_ms=lambda: NOW), methods=["POST"])
	client = TestClient(app)
	return lambda body, sid="S1": client.post(f"/sessions/{sid}/last_words", json=body).status_code, sessions, backend, logger


def test_the_text_goes_to_its_node_and_the_line_to_the_record(rig):
	post, sessions, backend, _ = rig
	assert post({"text": "Built.\n\nShall I push?", "said_at": T1}) == 200
	[(sid, node)] = backend.writes
	said_at = "2025-12-29T09:19:00+00:00"
	assert sid == "S1" and node == {"text": "Built.\n\nShall I push?", "failed": False, "cut": False, "said_at": said_at}
	assert (sessions.get("S1").last_line, sessions.get("S1").last_said_at) == ("Shall I push?", said_at)


def test_a_failed_turn_says_that_it_stopped(rig):
	post, sessions, backend, _ = rig
	assert post({"text": "API Error: 529 overloaded", "failed": True, "said_at": T1}) == 200
	assert backend.writes[0][1]["failed"] is True
	assert sessions.get("S1").last_line == "Stopped: API Error: 529 overloaded"


def test_a_text_that_is_all_table_still_has_a_line(rig):
	post, sessions, _, _ = rig
	assert post({"text": "| a | b |", "said_at": T1}) == 200
	assert sessions.get("S1").last_line == "(a table or code)"


def test_an_older_report_changes_nothing(rig):
	post, sessions, backend, _ = rig
	assert post({"text": "new", "said_at": T2}) == 200 and post({"text": "old", "said_at": T1}) == 200
	assert post({"text": "new", "said_at": T2}) == 200
	assert len(backend.writes) == 1 and sessions.get("S1").last_line == "new"


def test_refusals(rig):
	post, sessions, backend, logger = rig
	assert post({"text": ""}) == 400 and post({"text": "x"}, sid="S9") == 404
	backend.fail = True
	assert post({"text": "x", "said_at": T1}) == 503
	assert sessions.get("S1").last_line is None and "firebase down" in logger.errors[0]
	# The mod sends the same one again, and it must not count as an old one.
	backend.fail = False
	assert post({"text": "x", "said_at": T1}) == 200 and sessions.get("S1").last_line == "x"
	sessions.record_session_end("S1", reason="logout", ended_at="2026-12-29T14:00:00+00:00")
	assert post({"text": "y", "said_at": T2}) == 404


@pytest.mark.asyncio
async def test_a_stalled_write_never_lands_on_a_newer_text():
	"""The mod gives up on a post after 1.5 s and sends it again, while the write goes on."""
	from server.main import _build_last_words_route
	sessions, gates, node = _sessions(), [], {}

	class Stalling:
		async def write_session_last(self, sid, value):
			gate = asyncio.Event()
			gates.append(gate)
			await gate.wait()
			node.update(value)
	route = _build_last_words_route(sessions, Stalling(), _Logger(), clock_ms=lambda: NOW)

	def post(text, at):
		async def body():
			return {"text": text, "said_at": at}
		return asyncio.create_task(route(MagicMock(path_params={"sid": "S1"}, json=body)))
	posts = [post("old", T1), post("old", T1), post("new", T2)]
	for _ in range(20):
		await asyncio.sleep(0)
	assert len(gates) == 1
	while not all(p.done() for p in posts):
		gates[-1].set()
		for _ in range(5):
			await asyncio.sleep(0)
	assert node["text"] == "new" and sessions.get("S1").last_line == "new"
	assert len(gates) == 2 and [p.result().status_code for p in posts] == [200, 200, 200]


# -- the node ------------------------------------------------------------------------

@pytest.mark.asyncio
async def test_the_node_goes_with_the_record(monkeypatch):
	be = _make_backend(monkeypatch, asyncio.get_running_loop())
	from server import firebase as fb_module
	await be.write_session_last("S1", {"text": "x"})
	fb_module.db.reference.assert_called_with("session_last/S1")
	fb_module.db.reference.return_value.set.assert_called_once_with({"text": "x"})
	fb_module.db.reference.reset_mock()
	await be.delete_session_record("S1")
	assert "session_last/S1" in [c.args[0] for c in fb_module.db.reference.call_args_list]
