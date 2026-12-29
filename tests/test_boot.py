"""The real server, started as a process of its own over a stand-in for Firebase (scripts/rig):
_run in server/main.py wires every route, loop and listener, and nothing else runs it.

A route or loop added there fails here until it has a check of its own. What this does not
show: the later rounds of the sweeps, which take minutes, and the token gate, since a
caller on this machine needs none."""
import ast
import asyncio
import json
import sys
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts" / "rig"))
from rig import Rig, until

from server.build_info import mod_fingerprint, source_fingerprint

LONG_AGO = (datetime.now(timezone.utc) - timedelta(days=30)).isoformat()


@contextmanager
def running(folder):
	"""A rig server in away mode, and in the end a clean stop: with exit code 0, and with no
	complaint in its log but that it started on an empty roster."""
	rig = Rig(folder)
	(folder / "projects" / "demo").mkdir(parents=True)
	(folder / "db.json").write_text(json.dumps({"admin_notifications": {"-old": {"text": "old", "timestamp": LONG_AGO}}}))
	try:
		rig.start()
		rig.away()
		yield rig
		assert rig.stop() == 0
		assert [e["detail"] for e in rig.log("surface_error")] == ["hydration_member_repair_skipped: roster not hydrated"]
		assert "Traceback" not in rig.output()
	finally:
		rig.kill()


@pytest.fixture(scope="module")
def pool():
	"""For the requests the server holds open."""
	with ThreadPoolExecutor() as pool:
		yield pool


@pytest.fixture(scope="module")
def rig(tmp_path_factory, pool):
	# After the pool, so that it goes first: what still waits in the pool ends with the server.
	with running(tmp_path_factory.mktemp("rig")) as rig:
		yield rig


def wait(check, seconds=10):
	value = until("", check, seconds, quiet=True)
	assert value, "it did not come about in time"
	return value


def ok(answer):
	status, body = answer
	assert status == 200, answer
	return body


def new_session(rig, **telemetry) -> str:
	sid = str(uuid.uuid4())
	ok(rig.request("POST", "/session_start", {"session_id": sid, "cwd": "C:/x/demo", "interactive": True}))
	if telemetry:
		ok(rig.request("POST", f"/sessions/{sid}/telemetry", telemetry))
	return sid


def record(rig, sid) -> dict:
	return rig.db(f"sessions/{sid}") or {}


def in_conversation(rig, **telemetry) -> tuple[str, str]:
	"""A session, and the conversation its first notice opened."""
	sid = new_session(rig, **telemetry)
	ok(rig.request("POST", f"/sessions/{sid}/notify", {"message": "Hello.", "cwd": "C:/x/demo"}))
	return sid, wait(lambda: record(rig, sid).get("conversation_id"))


def inbox(rig, sid) -> dict:
	return ok(rig.request("GET", f"/sessions/{sid}/inbox"))


def reply_to(rig, sid, **to) -> str:
	"""John answers a notification of the session's; the state of his reply's receipt."""
	key = rig.command("message_commands", conversation_id=to.pop("conversation_id", ""), text=to.pop("text"), via="notification", reply_to={
		"message_id": f"last-{sid}", "type": "last", "session_id": sid, "sender": "Claude", **to,
	})
	return wait(lambda: rig.db(f"reply_results/{key}/state"))


def reply_to_an_ended(rig, text) -> str:
	"""A session that has ended, with a reply kept for it."""
	sid = new_session(rig)
	ok(rig.request("POST", "/session_end", {"session_id": sid, "reason": "prompt_input_exit"}))
	assert reply_to(rig, sid, text=text) == "held"
	return sid


def opened_again(rig, sid) -> str:
	"""What waits for a session that John opens again."""
	ok(rig.request("POST", "/session_start", {"session_id": sid, "cwd": "C:/x/demo", "interactive": True}))
	return json.dumps(wait(lambda: inbox(rig, sid)["notices"]))


# --- What /healthz says of all of it ---


def test_it_is_healthy_with_everything_running(rig):
	health = wait(lambda: (h := ok(rig.request("GET", "/healthz")))["mod"]["repo_fingerprint"] and h)
	assert health["healthy"]
	assert {l["state"] for l in health["listeners"]} == {"live"}
	assert {l["name"] for l in health["listeners"]} == {
		"away_mode_global", "conversation_answers", "push_tokens", "status_request", "away_mode_commands", "combine_commands",
		"convene_commands", "force_end_commands", "handoff_commands", "message_commands", "pr_commands", "session_control_commands",
		"spawn_commands", "stop_commands",
	}
	assert not [l for l in health["dispatch_loops"] if l["crash_count"]]
	assert health["service"]["source_fingerprint"] == source_fingerprint(ROOT / "server")
	assert health["mod"] == {"repo_fingerprint": mod_fingerprint(ROOT / "plugin" / "hooks"), "stale_sessions": []}
	assert health["push"]["topics_in_use"] and health["pr_bridge"]["alive"]


def test_a_session_on_another_mod_is_listed(rig):
	sid = new_session(rig, mod_fingerprint="0" * 64)
	assert ok(rig.request("GET", "/healthz"))["mod"]["stale_sessions"] == [sid]
	ok(rig.request("POST", "/session_end", {"session_id": sid, "reason": "clear"}))


# --- Every route ---

ROUTES = {}


def route(method, path):
	def add(check):
		ROUTES[method, path] = check
		return check
	return add


def _routes_in_main() -> set[tuple[str, str]]:
	found = set()
	for node in ast.walk(ast.parse((ROOT / "server" / "main.py").read_text(encoding="utf-8"))):
		if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "add_route":
			methods = next(ast.literal_eval(k.value) for k in node.keywords if k.arg == "methods")
			found.update((method, ast.literal_eval(node.args[0])) for method in methods)
	return found


def test_every_route_has_a_check():
	assert set(ROUTES) == _routes_in_main()


@pytest.mark.parametrize("method, path", sorted(_routes_in_main()))
def test_the_route_answers(rig, pool, method, path):
	ROUTES[method, path](rig, pool)


@route("GET", "/healthz")
def _(rig, pool):
	assert ok(rig.request("GET", "/healthz"))["service"]["started_at"]


@route("GET", "/widget-status")
def _(rig, pool):
	assert ok(rig.request("GET", "/widget-status"))["button"] == "check"


@route("POST", "/widget-status")
def _(rig, pool):
	assert ok(rig.request("POST", "/widget-status", {"action": "stop"}))["watch_state"] == "idle"


@route("GET", "/away-mode")
def _(rig, pool):
	assert ok(rig.request("GET", "/away-mode"))["active"] is True


@route("POST", "/away-mode")
def _(rig, pool):
	assert ok(rig.request("POST", "/away-mode", {"active": True}))["active"] is True
	wait(lambda: rig.db("global_settings/away_mode") is True)


@route("GET", "/stats")
def _(rig, pool):
	sid = new_session(rig)
	assert sid in [item["session_id"] for item in ok(rig.request("GET", "/stats"))["sessions"]["items"]]


@route("GET", "/document")
def _(rig, pool):
	assert rig.request("GET", "/document?conv=none&msg=none") == (404, "not found")


@route("POST", "/pr/snapshot")
def _(rig, pool):
	ok(rig.request("POST", "/pr/snapshot", {
		"v": 1, "cerebro": {"commit": "abc1234"}, "lists": {"mine": [], "asked": [], "bot": None}, "waiting": 3,
	}))
	assert rig.db("pr_inbox/waiting") == 3


@route("GET", "/pr/commands")
def _(rig, pool):
	assert ok(rig.request("GET", "/pr/commands"))["instance"]


@route("POST", "/pr/commands/{id}/result")
def _(rig, pool):
	assert rig.request("POST", "/pr/commands/none/result", {"state": "done", "text": "Done."})[0] == 404
	key = rig.command("pr_commands", action="triage", args='{"key": "X-1"}')
	wait(lambda: key in [c.get("id") for c in ok(rig.request("GET", "/pr/commands"))["commands"]])
	ok(rig.request("POST", f"/pr/commands/{key}/result", {"state": "done", "text": "Started."}))
	assert rig.db(f"pr_results/{key}/text") == "Started."


@route("POST", "/session_start")
def _(rig, pool):
	sid = new_session(rig)
	wait(lambda: record(rig, sid).get("cwd") == "C:/x/demo" and record(rig, sid)["interactive"] is True)


@route("POST", "/session_end")
def _(rig, pool):
	sid = new_session(rig)
	ok(rig.request("POST", "/session_end", {"session_id": sid, "reason": "prompt_input_exit"}))
	wait(lambda: record(rig, sid).get("state") == "ended")


@route("GET", "/sessions")
def _(rig, pool):
	sid = new_session(rig)
	assert sid[:8] + "..." in [s["cli_session_id"] for s in ok(rig.request("GET", "/sessions"))["sessions"]]


@route("GET", "/sessions/{sid}/inbox")
def _(rig, pool):
	answer = inbox(rig, new_session(rig))
	# By the week's usage, which another check may have reported.
	assert answer.pop("keep_warm") in (True, False)
	assert answer == {"notices": [], "stop": False, "control": None, "away": True, "pending_ask": False, "round_waits": False}


@route("POST", "/sessions/{sid}/seen")
def _(rig, pool):
	sid = str(uuid.uuid4())
	ok(rig.request("POST", f"/sessions/{sid}/seen", {"cwd": "C:/x/seen", "interactive": True}))
	wait(lambda: record(rig, sid).get("cwd") == "C:/x/seen")


@route("POST", "/sessions/{sid}/succeed")
def _(rig, pool):
	fresh = new_session(rig)
	assert rig.request("POST", f"/sessions/{fresh}/succeed", {"from": "none"}) == (404, {})
	old, conversation = in_conversation(rig, can_hand_off=True)
	call_tool(rig, "hand_off", {"summary": "Half done.", "next_prompt": "Go on.", "approved": True}, old)
	ok(rig.request("POST", "/session_end", {"session_id": old, "reason": "clear"}))
	assert reply_to(rig, old, text="And the docs?") == "held"
	assert ok(rig.request("POST", f"/sessions/{fresh}/succeed", {"from": old})) == {"conversation_id": conversation, "sender": "Claude"}
	assert "And the docs?" in json.dumps(inbox(rig, fresh)["notices"])
	wait(lambda: [m["cli_session_id"] for m in rig.db(f"conversations/{conversation}/members_active").values()] == [fresh])


@route("POST", "/sessions/{sid}/stop")
def _(rig, pool):
	sid = new_session(rig)
	assert ok(rig.request("POST", f"/sessions/{sid}/stop")) == {"queued": True}
	assert inbox(rig, sid)["stop"] is True


@route("POST", "/sessions/{sid}/telemetry")
def _(rig, pool):
	limits = [{"kind": "seven_day", "percent_used": 41, "resets_at": "2099-01-01T00:00:00+00:00"}]
	sid = new_session(rig, context={"tokens": 1234, "window": 200000}, rate_limits=limits)
	wait(lambda: record(rig, sid).get("context_tokens") == 1234)
	assert "41" in json.dumps(rig.db("quota"))


@route("POST", "/sessions/{sid}/commands")
def _(rig, pool):
	sid = new_session(rig)
	ok(rig.request("POST", f"/sessions/{sid}/commands", {"commands": [{"name": "proceed", "description": "Go on"}]}))
	assert "proceed" in json.dumps(rig.db(f"session_commands/{sid}"))


@route("POST", "/sessions/{sid}/last_words")
def _(rig, pool):
	sid = new_session(rig)
	ok(rig.request("POST", f"/sessions/{sid}/last_words", {"text": "All done.", "said_at": datetime.now().timestamp() * 1000}))
	assert rig.db(f"session_last/{sid}/text") == "All done."
	wait(lambda: record(rig, sid).get("last_line") == "All done.")


def _permission(rig, pool, **more):
	"""A held permission request: its answer to come, its session, and the question on the phone."""
	sid = new_session(rig)
	held = pool.submit(rig.request, "POST", "/approvals", {
		"session_id": sid, "tool_name": "Bash", "tool_input": {"command": "ls"}, "cwd": "C:/x/demo", **more,
	}, seconds=30)
	conversation = wait(lambda: record(rig, sid).get("conversation_id"))
	return held, sid, conversation, wait(lambda: next((r for c, r in rig.pendings() if c == conversation), None))


@route("POST", "/approvals")
def _(rig, pool):
	held, _sid, conversation, card = _permission(rig, pool)
	rig.answer(conversation, card, "Allow")
	assert '"allow"' in json.dumps(ok(held.result(30)))


@route("POST", "/sessions/{sid}/approvals/settled")
def _(rig, pool):
	held, sid, _conversation, _card = _permission(rig, pool)
	ok(rig.request("POST", f"/sessions/{sid}/approvals/settled", {"tool": "Bash", "input": {"command": "ls"}, "decision": "allow", "source": "tool_run"}))
	assert held.result(30)[0] == 204


def _question(rig, pool, sid, question_id="q1"):
	"""A held question of the mod's: its answer to come, and where the phone answers it."""
	held = pool.submit(rig.request, "POST", f"/sessions/{sid}/questions", {
		"id": question_id, "question": "Which fruit?", "suggestions": ["Apple", "Pear"], "cwd": "C:/x/demo",
	}, seconds=60)
	conversation = wait(lambda: record(rig, sid).get("conversation_id"))
	return held, conversation, wait(lambda: next((r for c, r in rig.pendings() if c == conversation), None))


@route("POST", "/sessions/{sid}/questions")
def _(rig, pool):
	held, conversation, card = _question(rig, pool, new_session(rig))
	rig.answer(conversation, card, "Pear")
	assert ok(held.result(30)) == {"reply": "Pear"}


@route("POST", "/sessions/{sid}/questions/withdraw")
def _(rig, pool):
	sid = new_session(rig)
	held, _conversation, card = _question(rig, pool, sid)
	assert ok(rig.request("POST", f"/sessions/{sid}/questions/withdraw", {"id": "q1"})) == {"withdrawn": True}
	assert held.result(30)[0] == 200
	wait(lambda: card not in [r for _c, r in rig.pendings()])


def _offers(rig):
	return [(m["text"], m.get("suggestions")) for m in rig.rows("notify")]


@route("POST", "/sessions/{sid}/notify")
def _(rig, pool):
	sid = new_session(rig)
	assert ok(rig.request("POST", f"/sessions/{sid}/notify", {"message": "The build is green.", "suggestions": ["Merge it", "x" * 65]})) == {"reply": "ok"}
	wait(lambda: ("The build is green.", ["Merge it"]) in _offers(rig))
	pushed = wait(lambda: next((p["data"] for p in rig.noted("pushes") if p["data"].get("body") == "The build is green."), None))
	assert json.loads(pushed["suggestions"]) == ["Merge it"]


@route("POST", "/agent_status")
def _(rig, pool):
	sid = new_session(rig)
	ok(rig.request("POST", "/agent_status", {"session_id": sid, "state": "running", "detail": "Bash", "event": "PreToolUse"}))
	wait(lambda: record(rig, sid).get("state") == "active")


def test_the_dashboard_is_served(rig):
	assert "<html" in ok(rig.request("GET", "/dashboard/"))


# --- The tools, over a real connection ---


def with_tools(rig, use):
	"""Whatever use() makes of a tool client."""
	from mcp import ClientSession
	from mcp.client.streamable_http import streamablehttp_client

	async def connected():
		async with streamablehttp_client(f"{rig.base}/mcp") as (read, write, _):
			async with ClientSession(read, write) as client:
				await client.initialize()
				return await use(client)
	return asyncio.run(asyncio.wait_for(connected(), 60))


def call_tool(rig, name, arguments, sid) -> str:
	async def call(client):
		return (await client.call_tool(name, {"sender": "Claude", "cli_session_id": sid, "cwd": "C:/x/demo", **arguments})).content[0].text
	return with_tools(rig, call)


def _ask(rig, pool, sid, question):
	"""An agent's ask_human, which waits: its answer to come, None once the server is gone,
	and where the phone answers it."""
	server = rig.process

	async def ask(client):
		call = asyncio.ensure_future(client.call_tool("ask_human", {"question": question, "sender": "Claude", "cli_session_id": sid, "cwd": "C:/x/demo"}))
		# The client itself waits for ever when the connection breaks off.
		while not call.done() and server.poll() is None:
			await asyncio.wait({call}, timeout=0.2)
		if call.done():
			return call.result().content[0].text
		call.cancel()
		return None
	asked = pool.submit(with_tools, rig, ask)
	conversation = wait(lambda: record(rig, sid).get("conversation_id"))
	return asked, conversation, wait(lambda: next((r for c, r in rig.pendings() if c == conversation), None))


def test_the_tools_are_listed_and_send(rig):
	async def names(client):
		return {tool.name for tool in (await client.list_tools()).tools}
	assert with_tools(rig, names) == {
		"ask_human", "notify_human", "send_document_human", "message_and_await_agent", "post_agent_message", "join_conversation",
		"combine_conversations", "lookup_conversation_ids", "leave_conversation", "set_away_mode", "hand_off",
	}
	sid = new_session(rig)
	assert call_tool(rig, "notify_human", {"message": "Under way."}, sid) == "ok"
	assert call_tool(rig, "notify_human", {"message": "Built.", "suggestions": ["Ship it"]}, sid) == "ok"
	assert {("Under way.", None), ("Built.", ("Ship it",))} <= {(text, offered and tuple(offered)) for text, offered in _offers(rig)}


def test_an_agent_waits_for_the_answer_from_the_phone(rig, pool):
	asked, conversation, card = _ask(rig, pool, new_session(rig), "Which color?")
	rig.answer(conversation, card, "Teal")
	assert asked.result(30) == "Teal"


# --- Every loop: what the phone asks for, and the sweeps ---

LOOPS = {}


def loop(name):
	def add(check):
		LOOPS[f"dispatch_{name}"] = check
		return check
	return add


def test_every_loop_has_a_check(rig):
	assert set(LOOPS) == {l["name"] for l in ok(rig.request("GET", "/healthz"))["dispatch_loops"]}


@loop("responses")
def _(rig, pool):
	held, conversation, card = _question(rig, pool, new_session(rig))
	rig.answer(conversation, card, "Apple")
	assert ok(held.result(30)) == {"reply": "Apple"}
	wait(lambda: not rig.db(f"answers/{conversation}/{card}"))


@loop("combine_commands")
def _(rig, pool):
	(sid, source), (_other, target) = in_conversation(rig), in_conversation(rig)
	rig.command("combine_commands", source_conversation_id=source, target_conversation_id=target)
	wait(lambda: rig.db(f"conversations/{source}/meta/state") == "ended" and record(rig, sid)["conversation_id"] == target)


@loop("message_commands")
def _(rig, pool):
	sid, conversation = in_conversation(rig)
	rig.command("message_commands", conversation_id=conversation, text="How is it going?")
	assert "How is it going?" in json.dumps(wait(lambda: inbox(rig, sid)["notices"]))
	# A reply to a notification: to a permission request, and to a session that has ended.
	held, sid, conversation, card = _permission(rig, pool)
	assert reply_to(rig, sid, text="Yes", conversation_id=conversation, request_id=card, type="question") == "delivered"
	assert '"allow"' in json.dumps(ok(held.result(30)))
	assert "And tomorrow?" in opened_again(rig, reply_to_an_ended(rig, "And tomorrow?"))


@loop("session_control_commands")
def _(rig, pool):
	sid = new_session(rig, control={"id": None, "model": None, "effort": None})
	rig.command("session_control_commands", session_id=sid, effort="high")
	assert wait(lambda: inbox(rig, sid)["control"])["effort"] == "high"


@loop("handoff_commands")
def _(rig, pool):
	sid, _conversation = in_conversation(rig, can_hand_off=True)
	rig.command("handoff_commands", session_id=sid)
	assert "hand_off" in json.dumps(wait(lambda: inbox(rig, sid)["notices"]))


@loop("session_stop_commands")
def _(rig, pool):
	sid = new_session(rig, background_agents=0)
	rig.command("stop_commands", session_id=sid)
	wait(lambda: inbox(rig, sid)["stop"])


@loop("pr_commands")
def _(rig, pool):
	rig.command("pr_commands", action="refresh")
	wait(lambda: {"action": "refresh"} in ok(rig.request("GET", "/pr/commands"))["commands"])


@loop("convene_commands")
def _(rig, pool):
	sids = [new_session(rig), new_session(rig)]
	rig.command("convene_commands", session_ids=sids, target="new", title="A meeting")
	conversation = wait(lambda: record(rig, sids[0]).get("conversation_id"))
	assert record(rig, sids[1])["conversation_id"] == conversation
	wait(lambda: rig.db(f"conversations/{conversation}/meta/title") == "A meeting")


@loop("force_end_commands")
def _(rig, pool):
	_sid, conversation = in_conversation(rig)
	rig.command("force_end_commands", conversation_id=conversation)
	wait(lambda: rig.db(f"conversations/{conversation}/meta/state") == "ended")


@loop("spawn_commands")
def _(rig, pool):
	rig.command("spawn_commands", type="fresh", surface="windows", project="demo", prompt="Say hi.")
	wait(lambda: rig.noted("launches"))
	assert "demo" in next((rig.folder / "log").glob("spawn-pending-*.json")).read_text(encoding="utf-8")


@loop("away_mode_commands")
def _(rig, pool):
	held, *_ = _permission(rig, pool, agent_id="a1")
	try:
		rig.command("away_mode_commands", type="exit_global")
		wait(lambda: ok(rig.request("GET", "/away-mode"))["active"] is False)
		# A subagent's request is not held at the desk.
		assert held.result(30)[0] == 204
	finally:
		rig.command("away_mode_commands", type="enter_global")
		wait(lambda: ok(rig.request("GET", "/away-mode"))["active"] is True)


@loop("status_request_commands")
def _(rig, pool):
	"""It asks Claude's status page, which the rig's guard refuses."""
	rig.command("widget/status_request", type="check")
	wait(lambda: "status.claude.com" in [r["what"] for r in rig.noted("refused")])
	wait(lambda: (rig.db("widget/status") or {}).get("description") == "Status unavailable")


@loop("session_sweep")
def _(rig, pool):
	"""Its first round reads the repo's mod."""
	wait(lambda: ok(rig.request("GET", "/healthz"))["mod"]["repo_fingerprint"])


@loop("conversation_sweep")
def _(rig, pool):
	"""Its first round takes out the notice from a month ago."""
	wait(lambda: '"old"' not in json.dumps(rig.db("admin_notifications")))


@loop("presence")
def _(rig, pool):
	wait(lambda: rig.db("presence/server_at"))


@pytest.mark.parametrize("name", sorted(LOOPS))
def test_the_loop_runs(rig, pool, name):
	LOOPS[name](rig, pool)


# --- And out again ---


def test_a_restart_keeps_away_mode_and_what_was_asked(tmp_path, pool):
	with running(tmp_path) as rig:
		sid, agent, ended = new_session(rig), new_session(rig), reply_to_an_ended(rig, "And tomorrow?")
		held, conversation, card = _question(rig, pool, sid, "kept")
		asked, agents_conversation, agents_card = _ask(rig, pool, agent, "Which color?")
		permission, *_ = _permission(rig, pool)
		assert rig.stop() == 0
		# Both ask again after the start, the mod and the permission hook.
		assert held.result(30)[0] == 503 and permission.result(30)[0] == 503
		assert asked.result(30) is None

		rig.start()
		assert ok(rig.request("GET", "/away-mode"))["active"] is True
		assert {r for _c, r in rig.pendings()} >= {card, agents_card}
		assert ok(rig.request("GET", "/healthz"))["pending"]["parked"] == 2
		# The phone shows its reply box by this count.
		wait(lambda: rig.db(f"conversations/{conversation}/pending_responses") == 1)
		held, _conversation, same_card = _question(rig, pool, sid, "kept")
		assert same_card == card
		rig.answer(conversation, card, "Quince")
		assert ok(held.result(30)) == {"reply": "Quince"}
		# The agent's call is gone, so its answer comes as a message.
		rig.answer(agents_conversation, agents_card, "Teal")
		assert "Teal" in json.dumps(wait(lambda: inbox(rig, agent)["notices"]))
		assert "And tomorrow?" in opened_again(rig, ended)
