"""The phone's pull request lists: what the PR bridge posts, what is mirrored and pushed, and what the bridge is asked."""

import copy
import json
import types
from unittest.mock import AsyncMock, MagicMock

import pytest
from starlette.applications import Starlette
from starlette.testclient import TestClient

from server.pr_inbox import BRIDGE_SILENT_SECONDS, MAX_SNAPSHOT_BYTES, PrInbox, build_pr_commands_route, build_pr_snapshot_route


class _Clock:
	def __init__(self) -> None:
		self.t = 1000.0

	def __call__(self) -> float:
		return self.t


SNAPSHOT = {
	"v": 1, "cerebro": {"commit": "abc1234", "fingerprint": "f"},
	"read_at": {"mine": "2026-12-22T18:00:00.000Z", "bot": None},
	"errors": {"cerebro": None, "mine": None, "bot": "no login", "jira": None, "rounds": None},
	"lists": {"mine": [], "asked": [], "bot": None}, "hidden": {"mine": 0, "asked": 0, "bot": 0},
	"waiting": 2, "announce": None, "announce_id": None,
}


def _snapshot(**over):
	if over.get("announce") and "announce_id" not in over:
		over["announce_id"] = "a1"
	return {**copy.deepcopy(SNAPSHOT), **over}


def _app(*, away=False, inbox=None, peer="127.0.0.1", **backend_over):
	backend = MagicMock(
		write_pr_inbox=AsyncMock(), write_pr_bridge_alive=AsyncMock(), send_pr_push=AsyncMock(),
	)
	for name, value in backend_over.items():
		setattr(backend, name, value)
	logger = types.SimpleNamespace(info=AsyncMock(), surface_error=AsyncMock())
	inbox = inbox or PrInbox()
	registry = types.SimpleNamespace(global_away_mode=away)
	app = Starlette()
	app.add_route("/pr/snapshot", build_pr_snapshot_route(inbox, registry, backend, logger), methods=["POST"])
	app.add_route("/pr/commands", build_pr_commands_route(inbox, backend, logger), methods=["GET"])
	return types.SimpleNamespace(
		client=TestClient(app, client=(peer, 50000), raise_server_exceptions=False), backend=backend, logger=logger, inbox=inbox,
	)


def test_a_snapshot_is_mirrored_as_one_json_string():
	a = _app()
	title = 'Fix "a" <b> \U0001f680 café'
	item = {"kind": "pr", "key": None, "status": "Review", "prs": [{"title": title}]}
	answer = a.client.post("/pr/snapshot", json=_snapshot(announce="x", lists={"mine": [], "asked": [item], "bot": None}))
	assert (answer.status_code, answer.json()) == (200, {"ok": True})
	node = a.backend.write_pr_inbox.await_args.args[0]
	body = json.loads(node["body"])
	assert body["lists"] == {"mine": [], "asked": [item], "bot": None}
	assert "announce" not in body and "announce_id" not in body
	assert (node["waiting"], node["bridge_alive"]) == (2, True)
	assert node["published_at"]


@pytest.mark.parametrize("bad", [
	_snapshot(v=2), {k: v for k, v in SNAPSHOT.items() if k != "lists"}, _snapshot(lists={"mine": []}), _snapshot(lists={"mine": {}, "asked": [], "bot": []}),
	_snapshot(waiting=True), _snapshot(waiting=-1), _snapshot(announce=5), _snapshot(announce="x", announce_id=None), _snapshot(cerebro="x"), ["not", "an", "object"],
])
def test_a_bad_snapshot_is_refused_and_not_mirrored(bad):
	a = _app(away=True)
	answer = a.client.post("/pr/snapshot", json=bad)
	assert answer.status_code == 400 and answer.json()["error"]
	a.backend.write_pr_inbox.assert_not_awaited()
	a.backend.send_pr_push.assert_not_awaited()


def test_a_snapshot_too_large_or_not_json_is_refused():
	a = _app()
	assert a.client.post("/pr/snapshot", content=b"{").status_code == 400
	assert a.client.post("/pr/snapshot", json=_snapshot(pad="x" * MAX_SNAPSHOT_BYTES)).status_code == 400
	a.backend.write_pr_inbox.assert_not_awaited()


def test_only_loopback_may_post_or_poll():
	a = _app(peer="172.20.0.5")
	assert a.client.post("/pr/snapshot", json=_snapshot()).status_code == 403
	assert a.client.get("/pr/commands").status_code == 403
	a.backend.write_pr_inbox.assert_not_awaited()
	assert a.inbox.health()["last_poll_seconds"] is None


@pytest.mark.parametrize("away, announce, pushed", [(True, "rpdmx #8", True), (False, "rpdmx #8", False), (True, None, False)])
def test_an_announcement_is_pushed_only_in_away_mode(away, announce, pushed):
	a = _app(away=away)
	assert a.client.post("/pr/snapshot", json=_snapshot(announce=announce)).status_code == 200
	if pushed:
		a.backend.send_pr_push.assert_awaited_once_with("rpdmx #8", "a1")
	else:
		a.backend.send_pr_push.assert_not_awaited()


def test_an_announcement_sent_again_is_pushed_once():
	"""The bridge sends again what it had no answer to in time, though the push went out."""
	a = _app(away=True)
	for announce_id in ("a1", "a1", "a2"):
		assert a.client.post("/pr/snapshot", json=_snapshot(announce="x", announce_id=announce_id)).status_code == 200
	assert [c.args[1] for c in a.backend.send_pr_push.await_args_list] == ["a1", "a2"]


@pytest.mark.asyncio
async def test_an_announcement_sent_again_while_the_first_is_still_going_out_is_pushed_once():
	import asyncio
	import httpx
	gate = asyncio.Event()
	pushes = []

	async def slow(body, announce_id):
		pushes.append(announce_id)
		await gate.wait()
	a = _app(away=True, send_pr_push=slow)
	transport = httpx.ASGITransport(app=a.client.app, client=("127.0.0.1", 1))
	async with httpx.AsyncClient(transport=transport, base_url="http://x") as client:
		first = asyncio.create_task(client.post("/pr/snapshot", json=_snapshot(announce="x")))
		await asyncio.sleep(0.05)
		assert (await client.post("/pr/snapshot", json=_snapshot(announce="x"))).status_code == 200
		gate.set()
		assert (await first).status_code == 200
	assert pushes == ["a1"]


def test_a_failed_push_does_not_fail_the_snapshot():
	a = _app(away=True, send_pr_push=AsyncMock(side_effect=RuntimeError("fcm")))
	assert a.client.post("/pr/snapshot", json=_snapshot(announce="x")).status_code == 200
	a.logger.surface_error.assert_awaited_once()


def test_a_failed_mirror_fails_the_snapshot_before_any_push():
	a = _app(away=True, write_pr_inbox=AsyncMock(side_effect=RuntimeError("rtdb")))
	assert a.client.post("/pr/snapshot", json=_snapshot(announce="x")).status_code == 503
	a.backend.send_pr_push.assert_not_awaited()


def test_a_refresh_reaches_the_bridge_once():
	a = _app()
	a.inbox.push_refresh()
	a.inbox.push_refresh()
	first = a.client.get("/pr/commands").json()
	assert first["commands"] == [{"action": "refresh"}]
	second = a.client.get("/pr/commands").json()
	assert second["commands"] == []
	assert first["instance"] == second["instance"] != PrInbox().instance


def test_no_http_route_creates_a_command():
	assert _app().client.post("/pr/commands", json={"action": "refresh"}).status_code == 405


async def _dispatch(inbox, *commands):
	from server.gateway.dispatch import dispatch_pr_commands
	logger = types.SimpleNamespace(info=AsyncMock(), surface_error=AsyncMock())
	backend = MagicMock(send_text=AsyncMock())

	async def listen(handler):
		for cmd in commands:
			await handler(cmd)
	backend.start_pr_command_listener = listen
	await dispatch_pr_commands(inbox, backend, logger, MagicMock())
	return logger


@pytest.mark.asyncio
async def test_the_phones_refresh_is_queued_and_an_unknown_action_is_logged_and_dropped():
	inbox = PrInbox()
	logger = await _dispatch(inbox, {"action": "approve", "issued_at": "x"}, {"issued_at": "x"})
	assert inbox.take_commands() == []
	assert logger.surface_error.await_count == 2
	await _dispatch(inbox, {"action": "refresh", "issued_at": "x"})
	assert inbox.take_commands() == [{"action": "refresh"}]


@pytest.mark.asyncio
async def test_a_silent_bridge_goes_stale_once_and_comes_back():
	clock = _Clock()
	inbox = PrInbox(clock=clock)
	backend = MagicMock(write_pr_bridge_alive=AsyncMock())
	inbox.touch()
	await inbox.mirror_alive(backend)
	await inbox.mirror_alive(backend)
	clock.t += BRIDGE_SILENT_SECONDS + 1
	await inbox.mirror_alive(backend)
	await inbox.mirror_alive(backend)
	inbox.touch()
	await inbox.mirror_alive(backend)
	assert [c.args[0] for c in backend.write_pr_bridge_alive.await_args_list] == [True, False, True]


@pytest.mark.asyncio
async def test_a_failed_write_of_the_flag_is_tried_again():
	inbox = PrInbox()
	backend = MagicMock(write_pr_bridge_alive=AsyncMock(side_effect=[RuntimeError("rtdb"), None]))
	with pytest.raises(RuntimeError):
		await inbox.mirror_alive(backend)
	await inbox.mirror_alive(backend)
	assert backend.write_pr_bridge_alive.await_count == 2


def test_a_start_gives_the_bridge_as_long_as_a_silence_before_calling_it_gone():
	clock = _Clock()
	inbox = PrInbox(clock=clock)
	assert inbox.alive() is True
	clock.t += BRIDGE_SILENT_SECONDS + 1
	assert inbox.alive() is False


def test_a_poll_brings_a_silent_bridge_back_at_once():
	clock = _Clock()
	inbox = PrInbox(clock=clock)
	a = _app(inbox=inbox)
	a.client.get("/pr/commands")
	a.client.get("/pr/commands")
	a.backend.write_pr_bridge_alive.assert_awaited_once_with(True)


@pytest.mark.asyncio
async def test_the_sweep_mirrors_the_flag():
	from server.gateway.dispatch import _session_sweep_once
	from server.session_registry import SessionRegistry
	inbox = MagicMock(mirror_alive=AsyncMock())
	backend = MagicMock()
	logger = types.SimpleNamespace(info=AsyncMock(), surface_error=AsyncMock())
	kwargs = dict(lost_after_seconds=900, poll_lost_after_seconds=90, retention_hours=72, in_grace=True, backend=backend, logger=logger)
	await _session_sweep_once(SessionRegistry(), pr_inbox=inbox, **kwargs)
	inbox.mirror_alive.assert_awaited_once_with(backend)
	inbox.mirror_alive.side_effect = RuntimeError("rtdb")
	await _session_sweep_once(SessionRegistry(), pr_inbox=inbox, **kwargs)
	logger.surface_error.assert_awaited_once()


def test_health_names_the_clone_the_lists_come_from():
	a = _app()
	assert a.inbox.health() == {"alive": True, "last_poll_seconds": None, "cerebro_commit": None}
	a.client.post("/pr/snapshot", json=_snapshot())
	a.client.get("/pr/commands")
	health = a.inbox.health()
	assert health["cerebro_commit"] == "abc1234" and health["last_poll_seconds"] >= 0


@pytest.mark.asyncio
async def test_the_push_opens_the_lists(monkeypatch):
	from server import firebase as fb
	sent = []
	monkeypatch.setattr(fb.messaging, "send", sent.append)
	backend = fb.FirebaseBackend.__new__(fb.FirebaseBackend)
	await backend.send_pr_push("rpdmx #8 - Ann commented", "a1")
	await backend.send_pr_push("é" * 3000, "a2")
	data = sent[0].data
	assert {k: data[k] for k in ("sb_message_type", "title", "body", "pr_target")} == {
		"sb_message_type": "pr", "title": "Pull requests", "body": "rpdmx #8 - Ann commented", "pr_target": "list",
	}
	assert data["message_id"] == "pr-a1" and "conv_id" not in data
	# FCM refuses a message whose data passes 4 KB.
	assert len(sent[1].data["body"].encode("utf-8")) < 3000 and sent[1].data["body"].endswith("...")
	assert sent[0].topic == "notifications"


@pytest.mark.asyncio
async def test_the_phones_commands_are_deleted_before_they_run():
	from server import firebase as fb
	backend = fb.FirebaseBackend.__new__(fb.FirebaseBackend)
	backend._start_command_listener = MagicMock()
	handler = AsyncMock()
	await backend.start_pr_command_listener(handler)
	backend._start_command_listener.assert_called_once_with("pr_commands", handler, delete_before_dispatch=True, stale_notice=False)
