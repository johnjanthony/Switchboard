"""POST /sessions/{sid}/commands: the slash commands the phone offers."""

from unittest.mock import MagicMock

import pytest
from starlette.applications import Starlette
from starlette.testclient import TestClient

from server.session_commands import MAX_COMMANDS, parse_commands
from server.session_registry import SessionRegistry

JIRA = {"name": "cerebro:jira", "description": "Read Jira"}


class _Backend:
	def __init__(self, fail: bool = False) -> None:
		self.writes: list = []
		self.fail = fail

	async def write_session_commands(self, sid, commands):
		if self.fail:
			raise RuntimeError("firebase down")
		self.writes.append((sid, commands))


class _Logger:
	def __init__(self) -> None:
		self.errors: list[str] = []

	async def surface_error(self, msg):
		self.errors.append(msg)


def _setup(fail: bool = False):
	from server.main import _build_session_commands_route
	sessions, backend, logger = SessionRegistry(), _Backend(fail), _Logger()
	sessions.record_session_start("S1", cwd="C:/Work/X")
	app = Starlette()
	app.add_route("/sessions/{sid}/commands", _build_session_commands_route(sessions, backend, logger), methods=["POST"])
	return TestClient(app), sessions, backend, logger


def test_parse_keeps_valid_entries_and_drops_the_rest():
	body = {"commands": [
		JIRA, {"name": "has space"}, {"name": 3}, "x", {"name": ""}, {"name": "cerebro:jira", "description": "again"},
		{"name": "loop"}, {"name": "long", "description": "a\n b" + "c" * 200},
	]}
	parsed = parse_commands(body)
	assert parsed[:2] == [JIRA, {"name": "loop", "description": ""}]
	assert parsed[2]["description"].startswith("a bcc") and len(parsed[2]["description"]) == 120
	assert len(parsed) == 3


def test_parse_keeps_an_argument_hint_and_omits_a_blank_or_bad_one():
	hinted = {**JIRA, "argument_hint": "<issue-key> | search <jql>"}
	assert parse_commands({"commands": [hinted]}) == [hinted]
	assert parse_commands({"commands": [{**JIRA, "argument_hint": " "}]}) == [JIRA]
	assert parse_commands({"commands": [{**JIRA, "argument_hint": 5}]}) == [JIRA]
	assert len(parse_commands({"commands": [{**JIRA, "argument_hint": "x" * 300}]})[0]["argument_hint"]) == 200


def test_parse_caps_the_list():
	assert len(parse_commands({"commands": [{"name": f"c{i}"} for i in range(MAX_COMMANDS + 5)]})) == MAX_COMMANDS


@pytest.mark.parametrize("body", [None, [], {}, {"commands": "x"}])
def test_parse_refuses_a_body_without_a_list(body):
	assert parse_commands(body) is None


def test_a_post_writes_the_sessions_commands():
	client, _, backend, _ = _setup()
	assert client.post("/sessions/S1/commands", json={"commands": [JIRA]}).status_code == 200
	assert backend.writes == [("S1", [JIRA])]


def test_an_unknown_or_ended_session_is_refused_so_no_orphan_node_is_left():
	client, sessions, backend, _ = _setup()
	assert client.post("/sessions/S9/commands", json={"commands": [JIRA]}).status_code == 404
	sessions.get("S1").state = "ended"
	assert client.post("/sessions/S1/commands", json={"commands": [JIRA]}).status_code == 404
	assert backend.writes == []


def test_a_malformed_body_is_400():
	client, _, backend, _ = _setup()
	assert client.post("/sessions/S1/commands", content=b"{").status_code == 400
	assert client.post("/sessions/S1/commands", json={}).status_code == 400
	assert backend.writes == []


def test_a_failed_write_is_logged_and_answered_503_so_the_mod_retries():
	client, _, _, logger = _setup(fail=True)
	assert client.post("/sessions/S1/commands", json={"commands": [JIRA]}).status_code == 503
	assert "firebase down" in logger.errors[0]


@pytest.mark.asyncio
async def test_firebase_writes_the_node(monkeypatch):
	from server import firebase as fb_module
	db = MagicMock()
	monkeypatch.setattr(fb_module, "db", db)
	be = fb_module.FirebaseBackend.__new__(fb_module.FirebaseBackend)
	await be.write_session_commands("S1", [JIRA])
	db.reference.assert_called_once_with("session_commands/S1")
	db.reference.return_value.set.assert_called_once_with({"commands": [JIRA]})
