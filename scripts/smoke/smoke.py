"""Live smoke harness for the deployed Switchboard service. A raw MCP client
plus a firebase_admin RTDB witness, standing in for an agent and John -
exercises the running service end to end over its public surfaces (HTTP,
MCP, RTDB). No server imports; run from the repo root."""
from __future__ import annotations
import argparse, asyncio, dataclasses, json, sys, time, uuid
from datetime import datetime, timezone
from pathlib import Path

from _smoke_lib import (
	FlowSkip, Reporter, RunContext, SmokeFailure,
	assert_service_fresh, await_task, crash_counts, http_get_json, http_post_json, init_firebase, load_env, make_context,
	mcp_call, poll_until, restart_service, rtdb, start_blocking_ask,
)


def build_arg_parser() -> argparse.ArgumentParser:
	parser = argparse.ArgumentParser(description=__doc__)
	parser.add_argument("--skip-restart", action="store_true", help="skip the restart-survival flow")
	parser.add_argument("--skip-killed-session", action="store_true", help="skip the killed-session flow (about 2.5 minutes of waiting on the sweep)")
	parser.add_argument("--force", action="store_true", help="proceed even if away mode is already ON")
	parser.add_argument("--keep", action="store_true", help="skip cleanup, leaving run residue for debugging")
	parser.add_argument("--preflight-only", action="store_true", help="run Flow 0 only and exit (fully read-only)")
	parser.add_argument("--base-url", default="http://127.0.0.1:9876", help="base URL of the deployed service")
	return parser


async def flow_preflight(ctx, rep, args):
	hz = http_get_json(f"{ctx.base_url}/healthz")
	# First: every later check, and every flow, is meaningless against a
	# service that is healthy but running code older than this tree.
	assert_service_fresh(hz, ctx.repo_root / "server")
	print(f"service matches the working tree (started {hz['service']['started_at']}, HEAD {(hz['service']['git_head'] or 'unknown')[:7]})")
	bad =[l["name"] for l in hz.get("listeners", []) if l.get("state") != "live"]
	if bad:
		raise SmokeFailure(f"listeners not live: {bad}")
	ctx.crash_snapshot = crash_counts(hz)
	away = http_get_json(f"{ctx.base_url}/away-mode")
	ctx.prior_away = bool(away.get("active"))
	if ctx.prior_away and not args.force:
		raise SmokeFailure("away mode is already ON (a real away session may be live) - rerun with --force to proceed")
	if args.preflight_only:
		return
	status = http_post_json(f"{ctx.base_url}/session_start",
		{"session_id": ctx.cli_session_id, "cwd": ctx.cwd, "source": "startup"})
	if status != 200:
		raise SmokeFailure(f"/session_start returned {status}")
	ctx.session_started = True


async def flow_away_mode_roundtrip(ctx, rep, args):
	await mcp_call(ctx, "set_away_mode", {"value": True})
	await poll_until("GET /away-mode active=True after set_away_mode(True)",
		lambda: True if http_get_json(f"{ctx.base_url}/away-mode").get("active") is True else None, 10)
	await poll_until("RTDB global_settings/away_mode=True after set_away_mode(True)",
		lambda: True if rtdb(ctx, "global_settings/away_mode").get() is True else None, 10)

	await mcp_call(ctx, "set_away_mode", {"value": False})
	await poll_until("GET /away-mode active=False after set_away_mode(False)",
		lambda: True if http_get_json(f"{ctx.base_url}/away-mode").get("active") is False else None, 10)
	await poll_until("RTDB global_settings/away_mode=False after set_away_mode(False)",
		lambda: True if rtdb(ctx, "global_settings/away_mode").get() is False else None, 10)


async def flow_atdesk_redirect(ctx, rep, args):
	question = f"smoke at-desk probe {ctx.run_id}"
	text = await mcp_call(ctx, "ask_human", {"question": question, "sender": ctx.sender, "title": ctx.title})
	expected = "ERROR: John is at his desk. Ask this question via the terminal."
	if text != expected:
		raise SmokeFailure(f"at-desk sentinel mismatch: expected {expected!r}, got {text!r}")

	def _find_conv():
		convs = rtdb(ctx, "conversations").get() or {}
		for cid, node in convs.items():
			if isinstance(node, dict) and ctx.sender in (node.get("members_active") or {}):
				return cid
		return None
	ctx.conversation_id = await poll_until("conversation minted for smoke sender", _find_conv, 15)

	def _find_notify():
		msgs = rtdb(ctx, f"messages/{ctx.conversation_id}").get() or {}
		for mid, node in msgs.items():
			if isinstance(node, dict) and node.get("type") == "notify" and question in (node.get("text") or ""):
				return mid
		return None
	await poll_until("at-desk question landed as notify message", _find_notify, 15)


async def flow_live_ask_answer(ctx, rep, args):
	await mcp_call(ctx, "set_away_mode", {"value": True})

	hz0 = http_get_json(f"{ctx.base_url}/healthz")
	pending0 = hz0["pending"]["count"]
	answered0 = hz0["pending"]["total_answered"]

	question = f"smoke live ask {ctx.run_id}"
	task = start_blocking_ask(ctx, question, suggestions=["yes", "no"])

	def _find_pending():
		pendings = rtdb(ctx, f"conversations/{ctx.conversation_id}/pending_questions").get() or {}
		for rid, node in pendings.items():
			if isinstance(node, dict) and node.get("sender") == ctx.sender:
				return rid
		return None
	ctx.request_id = await poll_until("pending question recorded for smoke sender", _find_pending, 15)

	record = rtdb(ctx, f"conversations/{ctx.conversation_id}/pending_questions/{ctx.request_id}").get() or {}
	if record.get("suggestions") != ["yes", "no"]:
		raise SmokeFailure(f"pending_questions suggestions mismatch: expected ['yes', 'no'], got {record.get('suggestions')!r}")

	hz1 = http_get_json(f"{ctx.base_url}/healthz")
	if not (hz1["pending"]["count"] > pending0):
		raise SmokeFailure(f"pending.count did not increase: before={pending0}, after={hz1['pending']['count']}")

	expected_reply = f"smoke-answer-{ctx.run_id}"
	rtdb(ctx, f"answers/{ctx.conversation_id}/{ctx.request_id}").set({
		"text": expected_reply, "sender": "John",
		"request_id": ctx.request_id, "written_at": datetime.now(timezone.utc).isoformat(),
	})

	reply = await await_task("the answered blocking ask to return", task, 20)
	if reply != expected_reply:
		raise SmokeFailure(f"blocked ask returned {reply!r}, expected {expected_reply!r}")

	def _find_human_message():
		msgs = rtdb(ctx, f"messages/{ctx.conversation_id}").get() or {}
		for mid, node in msgs.items():
			if isinstance(node, dict) and node.get("type") == "human" and node.get("text") == expected_reply:
				return mid
		return None
	await poll_until("human-type answer message landed", _find_human_message, 15)

	def _pending_gone():
		gone = rtdb(ctx, f"conversations/{ctx.conversation_id}/pending_questions/{ctx.request_id}").get() is None
		return True if gone else None
	await poll_until("pending_questions record cleared", _pending_gone, 15)

	def _healthz_settled():
		hz = http_get_json(f"{ctx.base_url}/healthz")
		if hz["pending"]["total_answered"] > answered0 and hz["pending"]["count"] == pending0:
			return hz
		return None
	await poll_until("healthz pending settled (total_answered incremented, count back to baseline)", _healthz_settled, 15)

	notif = await mcp_call(ctx, "notify_human", {"message": f"smoke flow 3 complete {ctx.run_id}", "sender": ctx.sender})
	if notif != "ok":
		raise SmokeFailure(f"notify_human expected 'ok', got {notif!r}")


async def flow_fast_answer(ctx, rep, args):
	"""Live bound for the register-first fix: answer the instant the question
	message is visible - the fastest answer reality can produce. This is a
	happy-path bound, not a deterministic race proof (that is the event-gated
	unit test): post-fix, ANY answer speed must resolve the ask, and no
	'withdrawn' system message may appear. Inherits away mode ON from the
	previous flow."""
	question = f"smoke fastest-answer probe {ctx.run_id}"
	msgs_before = set((rtdb(ctx, f"messages/{ctx.conversation_id}").get() or {}).keys())
	task = start_blocking_ask(ctx, question)

	def _find_question_request_id():
		msgs = rtdb(ctx, f"messages/{ctx.conversation_id}").get() or {}
		for mid, node in msgs.items():
			if mid in msgs_before or not isinstance(node, dict):
				continue
			if node.get("type") == "question" and node.get("text") == question:
				return node.get("request_id")
		return None
	request_id = await poll_until("question message visible", _find_question_request_id, 15, interval=0.05)

	expected_reply = f"smoke-fast-answer-{ctx.run_id}"
	rtdb(ctx, f"answers/{ctx.conversation_id}/{request_id}").set({
		"text": expected_reply, "sender": "John",
		"request_id": request_id, "written_at": datetime.now(timezone.utc).isoformat(),
	})

	reply = await await_task("the fast-answered blocking ask to return", task, 20)
	if reply != expected_reply:
		raise SmokeFailure(f"fastest answer returned {reply!r}, expected {expected_reply!r}")

	def _no_withdrawn_notice():
		msgs = rtdb(ctx, f"messages/{ctx.conversation_id}").get() or {}
		for node in msgs.values():
			if isinstance(node, dict) and "withdrawn" in (node.get("text") or ""):
				return None
		return True
	if await asyncio.to_thread(_no_withdrawn_notice) is None:
		raise SmokeFailure("a 'withdrawn' system message appeared - the fast answer was discarded as unknown correlation")


async def flow_message_inject(ctx, rep, args):
	"""Free-form phone message pushed to /message_commands while a blocking
	ask is live: it interjects rather than answering, so the ask resolves
	with the interjection prefix, the raw text lands as its own human-type
	message carrying the command's key as command_id, and the interjected
	question's own message is marked cancelled with its pending_questions
	record removed (cancellation is a resolution,
	not a plain flag flip - see mark_question_cancelled). Inherits away mode
	ON and reuses the harness's one conversation."""
	question = f"smoke message-inject probe {ctx.run_id}"
	task = start_blocking_ask(ctx, question)

	def _find_pending():
		# Match the question text, not just the sender: every flow shares one
		# sender, and the preceding flow's record is deleted fire-and-forget, so
		# a sender-only match can capture its still-lingering record instead.
		pendings = rtdb(ctx, f"conversations/{ctx.conversation_id}/pending_questions").get() or {}
		for rid, node in pendings.items():
			if isinstance(node, dict) and node.get("sender") == ctx.sender and node.get("questionText") == question:
				return rid
		return None
	ctx.request_id = await poll_until("pending question recorded for message-inject probe", _find_pending, 15)

	inject_text = f"smoke interjection {ctx.run_id}"
	cmd_key = rtdb(ctx, "message_commands").push({
		"conversation_id": ctx.conversation_id, "text": inject_text,
		"issued_at": datetime.now(timezone.utc).isoformat(),
	}).key

	reply = await await_task("the interjection to resolve the blocking ask", task, 20)
	if not reply.startswith("[John interjected"):
		raise SmokeFailure(f"interjected ask did not carry the interject prefix: {reply!r}")

	def _find_human_message():
		msgs = rtdb(ctx, f"messages/{ctx.conversation_id}").get() or {}
		for node in msgs.values():
			if isinstance(node, dict) and node.get("type") == "human" and node.get("text") == inject_text:
				return node
		return None
	human = await poll_until("interjection landed as a human-type message", _find_human_message, 15)
	if human.get("command_id") != cmd_key:
		raise SmokeFailure(
			f"interjection row carries command_id {human.get('command_id')!r}, expected the command key {cmd_key!r}"
		)

	def _question_cancelled():
		msgs = rtdb(ctx, f"messages/{ctx.conversation_id}").get() or {}
		for node in msgs.values():
			if isinstance(node, dict) and node.get("request_id") == ctx.request_id:
				return True if node.get("cancelled") is True else None
		return None
	await poll_until("interjected question message flagged cancelled", _question_cancelled, 15)

	def _pending_gone():
		gone = rtdb(ctx, f"conversations/{ctx.conversation_id}/pending_questions/{ctx.request_id}").get() is None
		return True if gone else None
	await poll_until("pending_questions record removed after interjection", _pending_gone, 15)


async def flow_notification_reply(ctx, rep, args):
	"""John's reply to a question's notification: it arrives through
	/message_commands with via "notification" and answers the question, where a
	message typed in the app would interject. What he says next, about the same
	question, reaches the agent as a notice. Each leaves a receipt. Inherits
	away mode ON."""
	question = f"smoke notification-reply probe {ctx.run_id}"
	task = start_blocking_ask(ctx, question)

	def _find_pending():
		pendings = rtdb(ctx, f"conversations/{ctx.conversation_id}/pending_questions").get() or {}
		for rid, node in pendings.items():
			if isinstance(node, dict) and node.get("questionText") == question:
				return rid, node.get("msgId")
		return None
	request_id, msg_id = await poll_until("pending question recorded for notification-reply probe", _find_pending, 15)

	first, second = f"smoke spoken answer {ctx.run_id}", f"smoke spoken afterthought {ctx.run_id}"
	def _reply(text):
		return {
			"conversation_id": ctx.conversation_id, "text": text, "issued_at": datetime.now(timezone.utc).isoformat(),
			"via": "notification", "note": "Dictated in the car.",
			"reply_to": {
				"message_id": msg_id, "type": "question", "request_id": request_id,
				"session_id": ctx.cli_session_id, "sender": ctx.sender,
			},
		}
	# The mod's 2 s poll: a reply is delivered only to a session that shows it is there.
	notices = []
	async def _poll_inbox():
		while True:
			data = await asyncio.to_thread(http_get_json, f"{ctx.base_url}/sessions/{ctx.cli_session_id}/inbox")
			notices.extend(data.get("notices") or [])
			await asyncio.sleep(1)
	polling = asyncio.create_task(_poll_inbox())
	try:
		await _notification_replies_delivered(ctx, task, _reply, (first, second), notices)
	finally:
		polling.cancel()


async def _notification_replies_delivered(ctx, task, _reply, texts, notices):
	first, second = texts
	keys = [rtdb(ctx, "message_commands").push(_reply(text)).key for text in texts]
	reply = await await_task("the ask answered from a notification to return", task, 20)
	if reply != f"[Dictated in the car.] {first}":
		raise SmokeFailure(f"ask answered from a notification returned {reply!r}")

	def _receipts():
		states = [rtdb(ctx, f"reply_results/{key}/state").get() for key in keys]
		return states if all(states) else None
	states = await poll_until("a receipt for each reply", _receipts, 15)
	if states != ["delivered", "delivered"]:
		raise SmokeFailure(f"expected both replies delivered, got {states!r}")

	expected_notice = f"John (from phone): [Dictated in the car.] {second}"
	await poll_until("the second reply's notice in the inbox", lambda: expected_notice in notices or None, 15)

	def _rows():
		msgs = rtdb(ctx, f"messages/{ctx.conversation_id}").get() or {}
		shown = [node.get("text") for _mid, node in sorted(msgs.items()) if isinstance(node, dict) and node.get("text") in (first, second)]
		return shown if len(shown) == 2 else None
	shown = await poll_until("both replies shown in the conversation", _rows, 15)
	if shown != [first, second]:
		raise SmokeFailure(f"the replies are shown out of order: {shown!r}")
	for key in keys:
		rtdb(ctx, f"reply_results/{key}").delete()


async def flow_background_ask(ctx, rep, args):
	"""Non-blocking ask_human(background=True): the tool call returns a
	pending envelope immediately instead of blocking on a future, and the
	later answer splices into history via attached_to_msg_id rather than
	resolving a live future. Notice delivery to the session's hook queue is
	not assertable here - the MCP connection that placed the ask is already
	closed by the time the answer lands, so this only proves the two halves
	smoke can observe (the spliced reply, the cleared pending record); the
	notice rung itself is covered by unit tests."""
	question = f"smoke background ask {ctx.run_id}"
	envelope = await mcp_call(ctx, "ask_human", {"question": question, "sender": ctx.sender, "background": True})
	payload = json.loads(envelope)
	if payload.get("status") != "pending" or not payload.get("request_id"):
		raise SmokeFailure(f"background ask_human envelope unexpected: {envelope!r}")
	request_id = payload["request_id"]

	record = rtdb(ctx, f"conversations/{ctx.conversation_id}/pending_questions/{request_id}").get() or {}
	expected_msg_id = record.get("msgId")
	if not expected_msg_id:
		raise SmokeFailure(f"background pending_questions record missing msgId: {record!r}")

	expected_reply = f"smoke-background-answer-{ctx.run_id}"
	rtdb(ctx, f"answers/{ctx.conversation_id}/{request_id}").set({
		"text": expected_reply, "sender": "John",
		"request_id": request_id, "written_at": datetime.now(timezone.utc).isoformat(),
	})

	def _find_spliced_reply():
		msgs = rtdb(ctx, f"messages/{ctx.conversation_id}").get() or {}
		for node in msgs.values():
			if isinstance(node, dict) and node.get("type") == "human" and node.get("text") == expected_reply:
				return node.get("attached_to_msg_id")
		return None
	attached = await poll_until("background answer landed spliced under its question", _find_spliced_reply, 15)
	if attached != expected_msg_id:
		raise SmokeFailure(f"spliced reply attached_to_msg_id mismatch: expected {expected_msg_id!r}, got {attached!r}")

	def _pending_gone():
		gone = rtdb(ctx, f"conversations/{ctx.conversation_id}/pending_questions/{request_id}").get() is None
		return True if gone else None
	await poll_until("pending_questions record removed after background answer", _pending_gone, 15)


async def flow_restart_survival(ctx, rep, args):
	question = f"smoke restart-survival probe {ctx.run_id}"
	task = start_blocking_ask(ctx, question, suggestions=["yes", "no"])

	def _find_pending():
		pendings = rtdb(ctx, f"conversations/{ctx.conversation_id}/pending_questions").get() or {}
		for rid, node in pendings.items():
			if isinstance(node, dict) and node.get("sender") == ctx.sender:
				return rid
		return None
	ctx.request_id = await poll_until("pending question recorded before restart", _find_pending, 15)

	# A backdated ended conversation the startup sweep must delete. It is
	# not in the live registry (no veto) and its ended_at is well past the default
	# 72h horizon, so the sweep's immediate startup pass removes it. RTDB-only -
	# no Storage, no document - so it is deterministic regardless of bucket config.
	sweep_probe_id = f"conv-smoke-sweep-{ctx.run_id}"
	rtdb(ctx, f"conversations/{sweep_probe_id}/meta").set({
		"title": "smoke sweep probe", "state": "ended",
		"ended_at": time.time() - 73 * 3600,
	})

	# Read the GLOBAL parked count before the restart so the parked check below is
	# delta-based rather than an absolute count (which assumed this flow was the only
	# pending in the system and broke the moment another agent was mid-ask at restart).
	parked_before = http_get_json(f"{ctx.base_url}/healthz")["pending"]["parked"]

	await restart_service(ctx)

	# The restart severs the MCP session, but the blocked ask does not error promptly -
	# it hangs, so this wait_for usually TIMES OUT (TimeoutError) rather than raising a
	# transport error. Either outcome is a pass: the task must not return a clean answer
	# (no answer is written yet), and parked==1 below is the real proof the restart
	# rehydrated the pending future-less. 15s just caps the inevitable hang.
	try:
		await asyncio.wait_for(task, 15)
	except Exception as exc:
		print(f"blocked ask task died as expected on restart: {type(exc).__name__}: {exc}")
	else:
		raise SmokeFailure("blocked call survived restart?!")

	# Away mode PERSISTS across restart (T-029, 2026-07-24). It was ON before the
	# restart (the blocking ask above required it), so it must still be ON after.
	# This replaces the old "startup forces away OFF" assertion - the startup
	# reset was removed, and Claude Code reconnects its MCP session on its own, so
	# a pre-restart agent resumes rather than getting stuck.
	away = http_get_json(f"{ctx.base_url}/away-mode")
	if away.get("active") is not True:
		raise SmokeFailure(f"away mode did not persist across restart (T-029 contract): {away!r}")

	# Check the Storage-independent startup sweep FIRST, so an isolation-caused parked
	# surprise below cannot mask the retention-sweep verification (this used to run after
	# the parked check, which aborted the flow before the sweep was ever verified).
	def _probe_swept():
		gone = rtdb(ctx, f"conversations/{sweep_probe_id}/meta").get() is None
		return True if gone else None
	await poll_until("backdated conversation swept on startup", _probe_swept, 20)

	# This flow's own pending must survive the restart: its pending_questions record
	# persists in Firebase and hydration rebuilds it future-less (parked). This is the
	# real isolation-proof - it does not depend on how many other agents were mid-ask.
	def _own_pending_survived():
		rec = rtdb(ctx, f"conversations/{ctx.conversation_id}/pending_questions/{ctx.request_id}").get()
		return True if rec is not None else None
	await poll_until("this flow's pending survived the restart (rehydrated parked)", _own_pending_survived, 20)

	# Delta sanity: the restart added at least this flow's ask to the parked set. Use >=
	# (not ==) because the restart severs every MCP session, so any other agent's live ask
	# also rehydrates parked - an absolute count breaks the moment another agent is mid-ask.
	hz = http_get_json(f"{ctx.base_url}/healthz")
	parked = hz["pending"]["parked"]
	if parked < parked_before + 1:
		raise SmokeFailure(
			f"expected /healthz pending.parked >= {parked_before + 1} after restart "
			f"(pre-restart {parked_before} + this flow's rehydrated ask), got {parked!r}")

	expected_reply = f"smoke-restart-answer-{ctx.run_id}"
	rtdb(ctx, f"answers/{ctx.conversation_id}/{ctx.request_id}").set({
		"text": expected_reply, "sender": "John",
		"request_id": ctx.request_id, "written_at": datetime.now(timezone.utc).isoformat(),
	})

	# Delta again (not == 0): the flow's answer must DROP the parked count by its one; any
	# other agent's parked asks may legitimately remain. The own-record-gone check below is
	# the definitive proof this flow's pending resolved.
	def _parked_cleared():
		hz2 = http_get_json(f"{ctx.base_url}/healthz")
		return True if hz2["pending"]["parked"] <= parked - 1 else None
	await poll_until("this flow's answer dropped healthz pending.parked", _parked_cleared, 20)

	def _pending_gone():
		gone = rtdb(ctx, f"conversations/{ctx.conversation_id}/pending_questions/{ctx.request_id}").get() is None
		return True if gone else None
	await poll_until("pending_questions record cleared after parked answer", _pending_gone, 15)

	def _find_human_message():
		msgs = rtdb(ctx, f"messages/{ctx.conversation_id}").get() or {}
		for mid, node in msgs.items():
			if isinstance(node, dict) and node.get("type") == "human" and node.get("text") == expected_reply:
				return mid
		return None
	await poll_until("human-type answer message landed after parked resolve", _find_human_message, 15)

	def _find_notice():
		data = http_get_json(f"{ctx.base_url}/sessions/{ctx.cli_session_id}/inbox")
		for notice in data.get("notices") or []:
			if "John answered" in notice and expected_reply in notice:
				return notice
		return None
	await poll_until("parked-answer notice delivered via GET /sessions/{sid}/inbox", _find_notice, 15)


async def flow_killed_session_parks(ctx, rep, args):
	"""A session whose inbox poll stops while it holds a live blocking ask is
	judged lost, and its question is parked rather than left live: the card stays
	answerable and the answer queues as a notice for the session. A second
	identity plays the session. It keeps its MCP call open, so the call itself
	returns the parked envelope, the path a falsely lost session takes; the
	server side is the same as for a killed one."""
	killed = dataclasses.replace(
		ctx, sender=f"{ctx.sender}-k", title=f"{ctx.title} K", cli_session_id=str(uuid.uuid4()),
		session_started=False, conversation_id=None, request_id=None, killed=None,
	)
	ctx.killed = killed
	inbox = f"{ctx.base_url}/sessions/{killed.cli_session_id}/inbox"
	status = http_post_json(f"{ctx.base_url}/session_start", {"session_id": killed.cli_session_id, "cwd": killed.cwd})
	if status != 200:
		raise SmokeFailure(f"/session_start for the killed identity returned {status}")
	killed.session_started = True
	for _ in range(3):
		http_get_json(inbox)  # a poll stamp, as the mod's 2 s poll leaves
		await asyncio.sleep(0.5)
	# The mod posts this status before every ask_human call; it puts the session in awaiting_human.
	http_post_json(f"{ctx.base_url}/agent_status", {
		"session_id": killed.cli_session_id, "cwd": killed.cwd, "event": "PreToolUse", "state": "clear",
	})
	parked_before = http_get_json(f"{ctx.base_url}/healthz")["pending"]["parked"]
	question = f"smoke killed-session probe {ctx.run_id}"
	task = start_blocking_ask(killed, question)

	def _find_pending():
		convs = rtdb(ctx, "conversations").get() or {}
		for cid, node in convs.items():
			if not isinstance(node, dict) or killed.sender not in (node.get("members_active") or {}):
				continue
			for rid, rec in (node.get("pending_questions") or {}).items():
				if isinstance(rec, dict) and rec.get("sender") == killed.sender:
					return cid, rid, rec.get("msgId")
		return None
	killed.conversation_id, killed.request_id, msg_id = await poll_until(
		"the killed identity's pending question recorded", _find_pending, 15)
	if not msg_id:
		raise SmokeFailure("the killed identity's pending_questions record has no msgId")

	# The mod's poll keeps running while an ask blocks; this one stands in for it, so the
	# session's latest sign of life postdates its binding to the conversation.
	http_get_json(inbox)
	# The poll stops here. The sweep judges the session after 90 s without one, on
	# its next 60 s tick (later only if the host slept, which restarts the grace).
	def _lost():
		return True if rtdb(ctx, f"sessions/{killed.cli_session_id}/state").get() == "lost" else None
	await poll_until("the silent session marked lost by the sweep", _lost, 300, interval=5.0)
	member_path = f"conversations/{killed.conversation_id}/members_active/{killed.sender}"

	def _dormant():
		return True if rtdb(ctx, f"{member_path}/alive").get() is False else None
	await poll_until("the lost session's member made dormant", _dormant, 30)
	end_reason = rtdb(ctx, f"{member_path}/session_end_reason").get()
	if end_reason != "lost":
		raise SmokeFailure(f"expected session_end_reason 'lost' on the dormant member, got {end_reason!r}")
	envelope = await await_task("the blocked ask to return the parked envelope", task, 30)
	try:
		parked_status = json.loads(envelope).get("status")
	except (ValueError, AttributeError):
		parked_status = None
	if parked_status != "parked":
		raise SmokeFailure(f"expected the parked envelope, got {envelope!r}")

	if rtdb(ctx, f"messages/{killed.conversation_id}/{msg_id}/cancelled").get():
		raise SmokeFailure("the parked question's card was cancelled")
	if rtdb(ctx, f"conversations/{killed.conversation_id}/pending_questions/{killed.request_id}").get() is None:
		raise SmokeFailure("the parked question's pending_questions record is gone")
	parked = http_get_json(f"{ctx.base_url}/healthz")["pending"]["parked"]
	if parked < parked_before + 1:
		raise SmokeFailure(f"expected /healthz pending.parked >= {parked_before + 1} after the park, got {parked!r}")

	expected_reply = f"smoke-killed-answer-{ctx.run_id}"
	rtdb(ctx, f"answers/{killed.conversation_id}/{killed.request_id}").set({
		"text": expected_reply, "sender": "John",
		"request_id": killed.request_id, "written_at": datetime.now(timezone.utc).isoformat(),
	})

	def _find_notice():
		data = http_get_json(inbox)
		for notice in data.get("notices") or []:
			if "John answered" in notice and question in notice and expected_reply in notice:
				return notice
		return None
	await poll_until("the parked answer's notice in the killed identity's inbox", _find_notice, 15)

	def _alive():
		return True if rtdb(ctx, f"{member_path}/alive").get() is True else None
	await poll_until("the member alive again after the session showed life", _alive, 15)
	bound = rtdb(ctx, f"sessions/{killed.cli_session_id}/conversation_id").get()
	if bound != killed.conversation_id:
		raise SmokeFailure(f"expected the session bound to {killed.conversation_id}, got {bound!r}")


FLOWS: list[tuple[str, callable]] = [
	("preflight", flow_preflight),
	("away-mode round-trip", flow_away_mode_roundtrip),
	("at-desk redirect + conversation discovery", flow_atdesk_redirect),
	("live ask/answer round-trip", flow_live_ask_answer),
	("fastest-answer round-trip", flow_fast_answer),
	("message interjection round-trip", flow_message_inject),
	("answer from a notification", flow_notification_reply),
	("background ask round-trip", flow_background_ask),
	("killed session parks its ask", flow_killed_session_parks),
	("restart survival", flow_restart_survival),
]


def _flow_name(flow) -> str:
	return next(name for name, fn in FLOWS if fn is flow)


def requested_skips(args) -> dict[str, str]:
	"""Flows the command line asked to skip, by name. Resolved by identity, not a
	hardcoded name: a renamed flow must not silently turn --skip-restart into a
	restart that severs live sessions."""
	skips = {}
	if args.skip_restart:
		skips[_flow_name(flow_restart_survival)] = "--skip-restart"
	if args.skip_killed_session:
		skips[_flow_name(flow_killed_session_parks)] = "--skip-killed-session"
	if args.preflight_only:
		skips.update({name: "--preflight-only" for name, fn in FLOWS if fn is not flow_preflight})
	return skips


async def _retire_identity(ident: RunContext, errors: list[str]) -> None:
	"""Leave and end one smoke identity's conversation and session. Runs after
	away mode is restored, since leaving while it is on re-homes the session."""
	if ident.conversation_id is not None:
		try:
			await mcp_call(ident, "leave_conversation", {"sender": ident.sender, "parting_message": "smoke run complete"})
		except Exception as exc:
			errors.append(f"leave_conversation failed: {exc}")

		def _conv_ended():
			state = rtdb(ident, f"conversations/{ident.conversation_id}/meta/state").get()
			return True if state == "ended" else None
		try:
			await poll_until("conversation state == ended after leave", _conv_ended, 15)
		except Exception as exc:
			errors.append(str(exc))

		try:
			rtdb(ident, f"conversations/{ident.conversation_id}/meta/hidden").set(True)
		except Exception as exc:
			errors.append(f"hide conversation failed: {exc}")

	if ident.session_started:
		try:
			status = http_post_json(f"{ident.base_url}/session_end",
				{"session_id": ident.cli_session_id, "reason": "other"})
			if status != 200:
				errors.append(f"/session_end returned {status}")
		except Exception as exc:
			errors.append(f"POST /session_end failed: {exc}")

		def _session_ended():
			state = rtdb(ident, f"sessions/{ident.cli_session_id}/state").get()
			return True if state == "ended" else None
		try:
			await poll_until("session state == ended after POST /session_end", _session_ended, 15)
		except Exception as exc:
			errors.append(str(exc))

		# A --force run keeps a real away session's away mode on, so the leave above
		# still re-homed the session into a fresh "(home)" conversation. Hide any
		# conversation besides the run's own that holds the smoke sender. Hide only:
		# force-ending it while away mode is on would re-home the session yet again.
		try:
			convs = rtdb(ident, "conversations").get() or {}
			for cid, node in convs.items():
				if cid != ident.conversation_id and isinstance(node, dict) and ident.sender in (node.get("members_active") or {}):
					rtdb(ident, f"conversations/{cid}/meta/hidden").set(True)
					print(f"cleanup: hid re-homed conversation {cid}")
		except Exception as exc:
			errors.append(f"re-homed conversation sweep failed: {exc}")


async def cleanup(ctx: RunContext, rep: Reporter, args) -> None:
	"""Tolerant best-effort teardown: collects errors from each sub-step and
	raises one SmokeFailure summarizing them at the end, so the enclosing
	rep.flow("cleanup") context manager records a single PASS/FAIL."""
	errors: list[str] = []

	# Restore away mode FIRST: leaving a conversation while away mode is on
	# re-homes the session into a fresh visible "(home)" conversation
	# (session_fallback create_new), and the harness turned away mode on itself.
	try:
		current = http_get_json(f"{ctx.base_url}/away-mode")
		# prior_away is None when preflight failed before reading it: then the
		# harness never touched away mode, and "restoring" None would turn off a
		# real away session.
		if ctx.prior_away is not None and bool(current.get("active")) != bool(ctx.prior_away):
			try:
				await mcp_call(ctx, "set_away_mode", {"value": ctx.prior_away})
			except Exception:
				rtdb(ctx, "global_settings/away_mode").set(ctx.prior_away)

			def _away_restored():
				restored = http_get_json(f"{ctx.base_url}/away-mode")
				return True if bool(restored.get("active")) == bool(ctx.prior_away) else None
			await poll_until("away mode restored to prior state", _away_restored, 15)
	except Exception as exc:
		errors.append(f"away mode restore failed: {exc}")

	for ident in (ctx.killed, ctx):
		if ident is not None:
			await _retire_identity(ident, errors)

	try:
		hz = http_get_json(f"{ctx.base_url}/healthz")
		final_counts = crash_counts(hz)
		snapshot = ctx.crash_snapshot or {}
		increased = [
			key for key, before in snapshot.items()
			if key in final_counts and final_counts[key] > before
		]
		if increased:
			errors.append(f"crash counts increased during run: {increased} (before={snapshot}, after={final_counts})")
	except Exception as exc:
		errors.append(f"final healthz crash-count check failed: {exc}")

	if errors:
		raise SmokeFailure("; ".join(errors))


async def run_flows(flows, ctx, rep: Reporter, args, skips: dict[str, str]) -> None:
	"""Run flows in order; after the first failure the rest are reported NOT RUN
	rather than left out, so every registered flow appears in the summary."""
	failed = None
	for name, fn in flows:
		if name in skips:
			rep.skip(name, skips[name])
			continue
		if failed is not None:
			rep.not_run(name, f"stopped after {failed!r} failed")
			continue
		try:
			with rep.flow(name):
				await fn(ctx, rep, args)
		except FlowSkip:
			failed = name


async def main() -> int:
	args = build_arg_parser().parse_args()
	repo_root = Path(__file__).resolve().parents[2]
	ctx = make_context(args.base_url, repo_root)
	rep = Reporter()
	if not args.preflight_only:
		sa, url = load_env(repo_root)
		ctx.fb_app = init_firebase(sa, url)
	skips = requested_skips(args)
	try:
		await run_flows(FLOWS, ctx, rep, args, skips)
	finally:
		if not args.keep and not args.preflight_only:
			try:
				with rep.flow("cleanup"):
					await cleanup(ctx, rep, args)
			except FlowSkip:
				pass
	return rep.summary()


if __name__ == "__main__":
	sys.exit(asyncio.run(main()))
