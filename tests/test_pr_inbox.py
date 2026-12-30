"""The phone's pull request lists: what the PR bridge posts, what is mirrored and pushed, and what the bridge is asked."""

import copy
import json
import types
from unittest.mock import AsyncMock, MagicMock

import pytest
from starlette.applications import Starlette
from starlette.testclient import TestClient

from datetime import datetime, timedelta, timezone

from server.pr_inbox import (
	BRIDGE_SILENT_SECONDS, MAX_SNAPSHOT_BYTES, PrInbox, build_pr_commands_route, build_pr_result_route, build_pr_snapshot_route,
)
from server.push_tokens import PushTokens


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
		write_pr_inbox=AsyncMock(), write_pr_bridge_alive=AsyncMock(), send_pr_push=AsyncMock(), write_pr_auto=AsyncMock(),
		update_pr_rounds=AsyncMock(), list_pr_round_nodes=AsyncMock(return_value=[]), write_pr_result=AsyncMock(),
	)
	for name, value in backend_over.items():
		setattr(backend, name, value)
	logger = types.SimpleNamespace(info=AsyncMock(), surface_error=AsyncMock())
	inbox = inbox or PrInbox()
	registry = types.SimpleNamespace(global_away_mode=away)
	app = Starlette()
	app.add_route("/pr/snapshot", build_pr_snapshot_route(inbox, registry, backend, logger), methods=["POST"])
	app.add_route("/pr/commands", build_pr_commands_route(inbox, backend, logger), methods=["GET"])
	app.add_route("/pr/commands/{id}/result", build_pr_result_route(inbox, backend, logger), methods=["POST"])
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
	a = _app()
	assert a.client.post("/pr/commands", json={"action": "refresh"}).status_code == 405
	a.client.post("/pr/commands/c1/result", json={"state": "done", "text": "x", "action": "approve", "args": {"key": "DM-7"}})
	assert a.client.get("/pr/commands").json()["commands"] == []


async def _dispatch(inbox, *commands):
	from server.gateway.dispatch import dispatch_pr_commands
	logger = types.SimpleNamespace(info=AsyncMock(), surface_error=AsyncMock())
	backend = MagicMock(send_text=AsyncMock(), write_pr_result=AsyncMock())

	async def listen(handler):
		for n, cmd in enumerate(commands, 1):
			await handler(cmd, command_id=f"c{n}")
	backend.start_pr_command_listener = listen
	await dispatch_pr_commands(inbox, backend, logger, MagicMock())
	logger.results = [c.args for c in backend.write_pr_result.await_args_list]
	return logger


@pytest.mark.asyncio
async def test_the_phones_refresh_is_queued_and_an_unknown_action_is_logged_and_dropped():
	inbox = PrInbox()
	logger = await _dispatch(inbox, {"action": "merge everything", "issued_at": "x"}, {"issued_at": "x"})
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


def _push_backend():
	from server import firebase as fb
	backend = fb.FirebaseBackend.__new__(fb.FirebaseBackend)
	backend._push_tokens = PushTokens()
	backend._push_tokens.replace(None)
	return backend


@pytest.mark.asyncio
async def test_the_push_opens_the_lists(monkeypatch):
	from server import firebase as fb
	sent = []
	monkeypatch.setattr(fb.messaging, "send", sent.append)
	backend = _push_backend()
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
	backend._start_command_listener.assert_called_once_with("pr_commands", handler, delete_before_dispatch=True, stale_notice=False, pass_command_id=True)


def _round(**over):
	return {"v": 1, "key": "DM-7", "round": 1, "rev": 7, "phase": "triage-ready", "rows": [], **over}


def _written(a):
	return [c.args[0] for c in a.backend.update_pr_rounds.await_args_list]


def test_a_round_is_written_once_until_it_changes():
	a = _app()
	both = {"DM-7": _round(), "DM-8": _round(key="DM-8")}
	assert a.client.post("/pr/snapshot", json=_snapshot(rounds=both)).status_code == 200
	a.client.post("/pr/snapshot", json=_snapshot(rounds=both))
	a.client.post("/pr/snapshot", json=_snapshot(rounds={**both, "DM-7": _round(rev=8)}))
	first, second = _written(a)
	assert sorted(first) == ["DM-7", "DM-8"] and list(second) == ["DM-7"]
	assert (second["DM-7"]["round"], second["DM-7"]["rev"]) == (1, 8)
	assert json.loads(second["DM-7"]["body"]) == _round(rev=8)


def test_the_lists_do_not_carry_the_rounds():
	a = _app()
	a.client.post("/pr/snapshot", json=_snapshot(rounds={"DM-7": _round()}, events=[{"id": "e", "key": "DM-7", "text": "x"}]))
	body = json.loads(a.backend.write_pr_inbox.await_args.args[0]["body"])
	assert "rounds" not in body and "events" not in body


def test_a_round_no_longer_reported_is_deleted():
	a = _app()
	a.client.post("/pr/snapshot", json=_snapshot(rounds={"DM-7": _round()}))
	a.client.post("/pr/snapshot", json=_snapshot(rounds={}))
	assert _written(a)[-1] == {"DM-7": None}


def test_a_restarted_service_deletes_what_the_last_one_left():
	a = _app(list_pr_round_nodes=AsyncMock(return_value=["DM-7", "DM-6"]))
	a.client.post("/pr/snapshot", json=_snapshot(rounds={"DM-7": _round()}))
	a.client.post("/pr/snapshot", json=_snapshot(rounds={"DM-7": _round()}))
	(changes,) = _written(a)
	assert changes["DM-6"] is None and changes["DM-7"]["rev"] == 7
	a.backend.list_pr_round_nodes.assert_awaited_once()


@pytest.mark.parametrize("over", [{"rounds": None}, {}])
def test_rounds_not_read_yet_leave_the_ones_there(over):
	a = _app(list_pr_round_nodes=AsyncMock(return_value=["DM-7"]))
	assert a.client.post("/pr/snapshot", json=_snapshot(**over)).status_code == 200
	a.backend.update_pr_rounds.assert_not_awaited()


def test_a_key_with_a_dot_is_a_legal_node():
	a = _app()
	a.client.post("/pr/snapshot", json=_snapshot(rounds={"DM-my.repo-7": _round(key="DM-my.repo-7")}))
	assert list(_written(a)[0]) == ["DM-my,repo-7"]


def test_rounds_that_were_not_mirrored_are_written_again():
	a = _app(update_pr_rounds=AsyncMock(side_effect=[RuntimeError("rtdb"), None]))
	body = _snapshot(rounds={"DM-7": _round()})
	assert a.client.post("/pr/snapshot", json=body).status_code == 503
	a.backend.write_pr_inbox.assert_not_awaited()
	assert a.client.post("/pr/snapshot", json=body).status_code == 200
	assert list(_written(a)[1]) == ["DM-7"]


@pytest.mark.parametrize("bad", [
	{"rounds": []}, {"rounds": {"DM-7": "x"}}, {"rounds": {"a/b": _round()}}, {"rounds": {"DM-7": _round(round="1")}},
	{"events": {}}, {"events": [{"id": "e"}]}, {"events": [{"id": "e", "key": "DM-7", "text": 5}]},
])
def test_bad_rounds_or_events_are_refused(bad):
	a = _app(away=True)
	assert a.client.post("/pr/snapshot", json=_snapshot(**bad)).status_code == 400
	a.backend.update_pr_rounds.assert_not_awaited()


EVENT = {"id": "triage:DM-7#1", "key": "DM-7", "text": "DM-7: the triage is ready"}


def test_events_are_pushed_once_and_only_in_away_mode():
	a = _app(away=True)
	for _ in range(2):
		assert a.client.post("/pr/snapshot", json=_snapshot(events=[EVENT, {**EVENT, "id": "failed:DM-7#1#t"}])).status_code == 200
	calls = a.backend.send_pr_push.await_args_list
	assert [c.args[1] for c in calls] == ["triage:DM-7#1", "failed:DM-7#1#t"]
	assert calls[0].args[0] == "the triage is ready" and calls[0].kwargs == {"title": "DM-7", "target": "round:DM-7"}
	desk = _app(away=False)
	desk.client.post("/pr/snapshot", json=_snapshot(events=[EVENT]))
	desk.backend.send_pr_push.assert_not_awaited()


def test_an_event_whose_push_fails_does_not_stop_the_next():
	a = _app(away=True, send_pr_push=AsyncMock(side_effect=[RuntimeError("fcm"), None]))
	assert a.client.post("/pr/snapshot", json=_snapshot(events=[EVENT, {**EVENT, "id": "e2"}])).status_code == 200
	assert a.backend.send_pr_push.await_count == 2


def _ago(seconds):
	return (datetime.now(timezone.utc) - timedelta(seconds=seconds)).isoformat()


def _command(action="approve", seconds=1, args='{"key": "DM-7", "pins": {"@plan": 3}}'):
	return {"action": action, "args": args, "issued_at": _ago(seconds)}


@pytest.mark.asyncio
async def test_a_command_is_handed_out_once_with_its_id():
	inbox = PrInbox()
	await _dispatch(inbox, _command())
	a = _app(inbox=inbox)
	(command,) = a.client.get("/pr/commands").json()["commands"]
	assert command["id"] == "c1" and command["action"] == "approve" and command["args"] == {"key": "DM-7", "pins": {"@plan": 3}}
	assert command["issued_at"]
	assert a.client.get("/pr/commands").json()["commands"] == []


@pytest.mark.asyncio
@pytest.mark.parametrize("action", ["triage", "approve", "send", "resolve", "auto_switch", "auto_limit", "auto_resume"])
async def test_a_press_older_than_a_minute_is_refused_on_arrival(action):
	inbox = PrInbox()
	logger = await _dispatch(inbox, _command(action, 61))
	assert inbox.take_commands() == []
	((command_id, state, text),) = logger.results
	assert (command_id, state) == ("c1", "refused") and "pressed 61 s ago" in text and "nothing was done" in text


@pytest.mark.asyncio
async def test_a_press_with_no_readable_time_is_refused():
	inbox = PrInbox()
	logger = await _dispatch(inbox, {**_command(), "issued_at": "nonsense"}, {k: v for k, v in _command().items() if k != "issued_at"})
	assert inbox.take_commands() == [] and [r[1] for r in logger.results] == ["refused", "refused"]


@pytest.mark.asyncio
async def test_an_edit_five_minutes_old_goes_through():
	inbox = PrInbox()
	logger = await _dispatch(inbox, _command("edit", 300))
	assert len(inbox.take_commands()) == 1 and logger.results == []


@pytest.mark.asyncio
@pytest.mark.parametrize("action", ["decline", "end_handoff", "earlier"])
async def test_what_is_no_press_of_the_round_goes_through_five_minutes_later(action):
	inbox = PrInbox()
	logger = await _dispatch(inbox, _command(action, 300))
	assert [c["action"] for c in inbox.take_commands()] == [action] and logger.results == []


def test_a_press_that_waited_too_long_for_the_bridge_is_refused_at_hand_out():
	inbox = PrInbox()
	inbox.push_command("c1", "send", {"key": "DM-7"}, _ago(75))
	inbox.push_command("c2", "edit", {"key": "DM-7"}, _ago(75))
	a = _app(inbox=inbox)
	assert [c["id"] for c in a.client.get("/pr/commands").json()["commands"]] == ["c2"]
	a.backend.write_pr_result.assert_awaited_once()
	assert a.backend.write_pr_result.await_args.args[:2] == ("c1", "refused")


@pytest.mark.asyncio
async def test_a_press_with_no_bridge_is_refused_at_once():
	clock = _Clock()
	inbox = PrInbox(clock=clock)
	clock.t += BRIDGE_SILENT_SECONDS + 1
	logger = await _dispatch(inbox, _command())
	assert inbox.take_commands() == []
	assert logger.results == [("c1", "refused", "The PR bridge on your PC is not running, so nothing was done.")]


@pytest.mark.asyncio
@pytest.mark.parametrize("args", ["{", "[]", None, '"x"'])
async def test_a_command_that_cannot_be_read_is_said_on_the_phone(args):
	inbox = PrInbox()
	logger = await _dispatch(inbox, _command(args=args), _command(action="merge everything"))
	assert inbox.take_commands() == [] and [r[1] for r in logger.results] == ["failed", "failed"]
	assert logger.surface_error.await_count == 2


def _handed(**over):
	inbox = PrInbox()
	inbox.push_command("c1", "edit", {"key": "DM-7"}, _ago(1))
	a = _app(inbox=inbox, **over)
	a.client.get("/pr/commands")
	return a


def test_a_result_is_written_for_the_phone_once():
	a = _handed()
	assert a.client.post("/pr/commands/c1/result", json={"state": "done", "text": "Saved."}).status_code == 200
	a.backend.write_pr_result.assert_awaited_once_with("c1", "done", "Saved.")
	assert a.client.post("/pr/commands/c1/result", json={"state": "done", "text": "Saved."}).status_code == 404


def test_a_result_that_was_not_mirrored_can_be_sent_again():
	a = _handed(write_pr_result=AsyncMock(side_effect=[RuntimeError("rtdb"), None]))
	assert a.client.post("/pr/commands/c1/result", json={"state": "done", "text": "x"}).status_code == 503
	assert a.client.post("/pr/commands/c1/result", json={"state": "done", "text": "x"}).status_code == 200


def test_a_result_for_an_unknown_id_or_of_a_bad_shape_is_refused():
	a = _handed()
	assert a.client.post("/pr/commands/zz/result", json={"state": "done", "text": "x"}).status_code == 404
	for bad in ({"state": "maybe", "text": "x"}, {"state": "done"}, ["x"]):
		assert a.client.post("/pr/commands/c1/result", json=bad).status_code == 400
	assert a.client.post("/pr/commands/c1/result", content=b"{").status_code == 400
	a.backend.write_pr_result.assert_not_awaited()


def test_the_result_route_is_loopback_only():
	inbox = PrInbox()
	inbox.push_command("c1", "edit", {}, _ago(1))
	inbox.take_commands()
	a = _app(inbox=inbox, peer="172.20.0.5")
	assert a.client.post("/pr/commands/c1/result", json={"state": "done", "text": "x"}).status_code == 403


@pytest.mark.asyncio
async def test_results_are_pruned_after_an_hour():
	from server.gateway.dispatch import _prune_pr_results_once
	backend = MagicMock(delete_pr_results=AsyncMock(), list_pr_results=AsyncMock(return_value={
		"old": {"at": _ago(3700)}, "new": {"at": _ago(3500)}, "odd": {"text": "no time"},
	}))
	assert sorted(await _prune_pr_results_once(backend)) == ["odd", "old"]
	assert sorted(backend.delete_pr_results.await_args.args[0]) == ["odd", "old"]
	backend.list_pr_results.return_value = {}
	assert await _prune_pr_results_once(backend) == []
	backend.delete_pr_results.assert_awaited_once()


@pytest.mark.asyncio
async def test_a_push_for_a_round_opens_it(monkeypatch):
	from server import firebase as fb
	sent = []
	monkeypatch.setattr(fb.messaging, "send", sent.append)
	backend = _push_backend()
	await backend.send_pr_push("the triage is ready", "triage:DM-7#1", title="DM-7", target="round:DM-7")
	assert (sent[0].data["title"], sent[0].data["pr_target"], sent[0].data["message_id"]) == ("DM-7", "round:DM-7", "pr-triage:DM-7#1")


@pytest.mark.asyncio
async def test_the_rounds_and_results_are_written_where_the_phone_looks(monkeypatch):
	from server import firebase as fb
	calls = []

	class _Ref:
		def __init__(self, path):
			self.path = path

		def set(self, value):
			calls.append(("set", self.path, value))

		def update(self, value):
			calls.append(("update", self.path, value))

		def get(self, shallow=False):
			calls.append(("get", self.path, shallow))
			return {"DM-7": True} if shallow else {"c1": {"at": "x"}}
	monkeypatch.setattr(fb.db, "reference", _Ref)
	backend = fb.FirebaseBackend.__new__(fb.FirebaseBackend)
	await backend.update_pr_rounds({"DM-7": None})
	await backend.write_pr_auto({"body": "{}"})
	await backend.write_pr_result("c1", "done", "Saved.")
	await backend.delete_pr_results(["c1"])
	assert await backend.list_pr_round_nodes() == ["DM-7"]
	assert await backend.list_pr_results() == {"c1": {"at": "x"}}
	assert calls[0] == ("update", "pr_rounds", {"DM-7": None})
	assert calls[1] == ("set", "pr_auto", {"body": "{}"})
	assert calls[2][:2] == ("set", "pr_results/c1") and calls[2][2]["state"] == "done" and calls[2][2]["at"]
	assert calls[3] == ("update", "pr_results", {"c1": None})


@pytest.mark.asyncio
async def test_a_press_from_a_phone_whose_clock_is_ahead_is_refused():
	inbox = PrInbox()
	logger = await _dispatch(inbox, _command("resolve", -90), _command("resolve", -5))
	assert [c["id"] for c in inbox.take_commands()] == ["c2"]
	assert "clock" in logger.results[0][2]


def test_a_session_whose_round_waits_on_a_press_is_held():
	clock = _Clock()
	inbox = PrInbox(clock=clock)
	inbox.touch()
	a = _app(inbox=inbox)
	assert a.client.post("/pr/snapshot", json=_snapshot(held_sessions=["s1"])).status_code == 200
	assert inbox.holds("s1") and not inbox.holds("s2")
	assert "held_sessions" not in json.loads(a.backend.write_pr_inbox.await_args.args[0]["body"])
	a.client.post("/pr/snapshot", json=_snapshot(held_sessions=None))
	assert inbox.holds("s1"), "rounds that were not read say nothing new"
	a.client.post("/pr/snapshot", json=_snapshot())
	assert inbox.holds("s1"), "nor does a bridge that does not know of it"
	a.client.post("/pr/snapshot", json=_snapshot(held_sessions=[]))
	assert not inbox.holds("s1")


def test_a_session_is_held_even_while_firebase_is_away():
	a = _app(write_pr_inbox=AsyncMock(side_effect=RuntimeError("rtdb")))
	assert a.client.post("/pr/snapshot", json=_snapshot(held_sessions=["s1"])).status_code == 503
	assert a.inbox.holds("s1")


def test_a_bridge_that_went_silent_holds_nobody():
	clock = _Clock()
	inbox = PrInbox(clock=clock)
	inbox.touch()
	inbox.hold(["s1"])
	clock.t += BRIDGE_SILENT_SECONDS + 1
	assert not inbox.holds("s1")


@pytest.mark.parametrize("bad", ["s1", [1], {"s1": True}])
def test_held_sessions_of_a_bad_shape_are_refused(bad):
	a = _app()
	assert a.client.post("/pr/snapshot", json=_snapshot(held_sessions=bad)).status_code == 400


def test_a_held_session_may_end_its_turn_in_away_mode():
	"""The mod reads pending_ask at a turn's end: true, and the agent gets no note."""
	from server.main import _build_inbox_route
	from server.registry import Registry
	from server.session_registry import SessionRegistry
	registry, sessions, inbox = Registry(), SessionRegistry(), PrInbox()
	registry.global_away_mode = True
	inbox.hold(["s1"])
	app = Starlette()
	app.add_route("/sessions/{sid}/inbox", _build_inbox_route(registry, sessions, pr_inbox=inbox), methods=["GET"])
	client = TestClient(app)
	# round_waits: no question of the agent's is open, so what it says to him still goes out.
	assert [client.get("/sessions/s1/inbox").json()[key] for key in ("pending_ask", "round_waits")] == [True, True]
	assert [client.get("/sessions/s2/inbox").json()[key] for key in ("pending_ask", "round_waits")] == [False, False]


AUTO = {"v": 1, "read_at": "t1", "pane_open": True, "reviews": None, "triage": None, "team": None, "errors": {"settings": None, "cerebro": None}}


def test_the_usage_page_is_written_beside_the_lists_and_only_when_it_changed():
	a = _app()
	for auto in (AUTO, AUTO, {**AUTO, "pane_open": False}):
		assert a.client.post("/pr/snapshot", json=_snapshot(auto=auto)).status_code == 200
	written = [json.loads(c.args[0]["body"]) for c in a.backend.write_pr_auto.await_args_list]
	assert written == [AUTO, {**AUTO, "pane_open": False}]
	assert "auto" not in json.loads(a.backend.write_pr_inbox.await_args.args[0]["body"])


@pytest.mark.parametrize("over", [{}, {"auto": None}])
def test_a_snapshot_with_no_usage_page_leaves_the_last_one(over):
	"""An older bridge sends none, and a bridge that has not read it yet sends null."""
	a = _app()
	assert a.client.post("/pr/snapshot", json=_snapshot(**over)).status_code == 200
	a.backend.write_pr_auto.assert_not_awaited()


def test_a_usage_page_that_was_not_mirrored_is_written_again():
	a = _app(write_pr_auto=AsyncMock(side_effect=[RuntimeError("away"), None]))
	assert a.client.post("/pr/snapshot", json=_snapshot(auto=AUTO)).status_code == 503
	a.backend.write_pr_inbox.assert_not_awaited()
	assert a.client.post("/pr/snapshot", json=_snapshot(auto=AUTO)).status_code == 200
	assert a.backend.write_pr_auto.await_count == 2


@pytest.mark.parametrize("bad", [[], "x", 3, {"v": 2}])
def test_a_usage_page_of_a_bad_shape_is_refused(bad):
	a = _app()
	assert a.client.post("/pr/snapshot", json=_snapshot(auto=bad)).status_code == 400
	a.backend.write_pr_auto.assert_not_awaited()


@pytest.mark.asyncio
async def test_the_pages_refresh_reaches_the_bridge_once_and_apart_from_the_lists():
	inbox = PrInbox()
	logger = await _dispatch(inbox, *[{"action": "auto_refresh", "issued_at": _ago(0)}] * 2)
	assert inbox.take_commands() == [{"action": "auto_refresh"}] and logger.results == []
	assert inbox.take_commands() == []


@pytest.mark.asyncio
async def test_a_change_from_the_page_is_handed_out_once_with_what_it_asks():
	inbox = PrInbox()
	await _dispatch(inbox, _command("auto_limit", args='{"set": "review", "window": "five_hour", "cushion": 10}'))
	(command,) = inbox.take_commands()
	assert (command["id"], command["action"], command["args"]) == ("c1", "auto_limit", {"set": "review", "window": "five_hour", "cushion": 10})
	assert inbox.take_commands() == []


def test_a_change_of_the_usage_page_alone_does_not_send_the_lists_again():
	a = _app()
	a.client.get("/pr/commands")
	for auto in (AUTO, {**AUTO, "pane_open": False}):
		assert a.client.post("/pr/snapshot", json=_snapshot(auto=auto)).status_code == 200
	assert (a.backend.write_pr_auto.await_count, a.backend.write_pr_inbox.await_count) == (2, 1)
	assert a.client.post("/pr/snapshot", json=_snapshot(auto=AUTO, waiting=3)).status_code == 200
	assert a.backend.write_pr_inbox.await_count == 2


def test_the_same_lists_are_written_again_after_the_bridge_was_called_gone():
	clock = _Clock()
	a = _app(inbox=PrInbox(clock=clock))
	a.client.post("/pr/snapshot", json=_snapshot())
	a.inbox._mirrored_alive = False
	a.client.post("/pr/snapshot", json=_snapshot())
	assert a.backend.write_pr_inbox.await_count == 2
	assert a.backend.write_pr_inbox.await_args.args[0]["bridge_alive"] is True


def test_lists_that_were_not_mirrored_are_written_again():
	a = _app(write_pr_inbox=AsyncMock(side_effect=[RuntimeError("away"), None]))
	assert [a.client.post("/pr/snapshot", json=_snapshot()).status_code for _ in range(2)] == [503, 200]
	assert a.backend.write_pr_inbox.await_count == 2
