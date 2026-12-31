"""Switchboard entry point — wires dependencies and runs the server."""

from __future__ import annotations

import asyncio
import contextlib
import json as _json
import logging
import os
import signal
import time
import weakref
from datetime import datetime, timezone
from pathlib import Path as _Path

import anyio
import uvicorn
from mcp.server.fastmcp import FastMCP
from starlette.responses import JSONResponse, Response
from starlette.requests import Request
from starlette.staticfiles import StaticFiles

import dataclasses

from server.approval_card import hook_output
from server.approvals import EXCLUDED_TOOLS, ApprovalRegistry, Outcome
from server.build_info import mod_fingerprint, service_identity
from server.cli_session_end import handle_session_end
from server.member_lifecycle import close_revive_window, revive_member
from server.clock import now_iso
from server.config import Config, ConfigError, load_config
from server.gateway import (
	build_tool_handlers,
	dispatch_responses,
)
from server.gateway.handlers import clean_offered_replies, illegal_suggestions_reason
from server.gateway.dispatch import (
	dispatch_combine_commands,
	dispatch_message_commands,
	dispatch_session_control_commands,
	dispatch_session_stop_commands,
	dispatch_pr_commands,
	dispatch_handoff_commands,
	dispatch_convene_commands,
	dispatch_force_end_commands,
	dispatch_spawn_commands,
	dispatch_away_mode_commands,
	dispatch_status_request_commands,
	dispatch_session_sweep,
	dispatch_conversation_sweep,
	dispatch_presence,
)
from server.gateway.bg_tasks import BG_FAILURE_AUDIT_LABEL, _spawn_bg, set_bg_failure_hook
from server.http_auth import TokenAuthMiddleware
from server.console_logs import DropPolledAccessLines
from server.handoff import succeed as handoff_succeed
from server.held_questions import PARKED_REPLY, HeldQuestions, parked_question
from server.held_replies import HeldReplies
from server.hydration import hydrate_from_firebase
from server.logging_jsonl import JsonlLogger
from server.registry import Registry
from server.session_registry import SessionRegistry, TERMINAL_STATES
from server.service_stop import ServiceStop
from server.rate_limiter import RateLimiter
from server.firebase import FirebaseBackend
from server.firebase_supervisor import LoopSupervisor
from server.rules_audit import audit_rtdb_rules
from server.pr_inbox import PrInbox, build_pr_commands_route, build_pr_result_route, build_pr_snapshot_route
from server.quota_store import QuotaStore
from server.last_words import MAX_LINE, last_line, parse_last_words
from server.session_commands import parse_commands
from server.telemetry import parse_telemetry
from server.claude_status import ClaudeStatusService


def _has_pending_ask(registry: Registry, session_id: str) -> bool:
	"""Whether the session's turn may end without asking John anything: it holds
	a live blocking ask, or a parked question of the mod's, whose agent was told
	not to ask it again. Only in the conversation it is bound to: a card it left
	behind in another would switch the check off for what John asks of it here."""
	conversation_id = registry.session_to_conversation_id.get(session_id)
	if not conversation_id:
		return False
	return (
		registry.live_blocking_pending(conversation_id, session_id) is not None
		or parked_question(registry, conversation_id, session_id) is not None
	)


def _build_away_mode_route(registry: Registry, backend=None, logger=None):
	"""GET /away-mode - the global away flag. With session_id, the response also
	reports pending_ask (_has_pending_ask). It never pops the session's notices
	(they stay queued for the mod's inbox poll); notices is always empty and
	kept for response-shape stability.
	POST /away-mode - set away mode ON."""
	async def away_mode(request: Request):
		if request.method == "POST":
			try:
				body = await request.json()
			except Exception:
				body = {}
			active = body.get("active", body.get("away", True))
			if active:
				registry.global_away_mode = True
				if backend and hasattr(backend, "set_global_away_mode"):
					try:
						await backend.set_global_away_mode(True)
					except Exception as exc:
						if logger:
							await logger.surface_error(f"http_away_mode_enter_persist_failed: {exc}")
				if logger:
					await logger.info("http_away_mode_enter_global")
		session_id = request.query_params.get("session_id")
		pending_ask = bool(session_id) and _has_pending_ask(registry, session_id)
		return JSONResponse({"active": bool(registry.global_away_mode), "notices": [], "pending_ask": pending_ask})
	return away_mode


def _build_inbox_route(registry: Registry, session_registry, backend=None, logger=None, pr_inbox=None, held=None, keep_warm=None):
	"""GET /sessions/{sid}/inbox - the Claude Code mod's single read route,
	polled every 2 s, and so the session's liveness heartbeat (note_poll). Pops
	the session's queued notices, after anything John said to it while it was not
	running (HeldReplies), and its stop, and reads away mode, the
	session's open question (_has_pending_ask) and its unconfirmed model or
	effort pick fresh. pending_ask is true as well for a session whose respond
	round waits on a press of John's (PrInbox.holds): the round is its question,
	and one through ask_human would only hold that press up. round_waits tells
	that case from an open question. keep_warm, asked at each poll, is whether the
	session may keep its prompt cache alive while it is idle.
	An unknown session gets no notices, stop or pick, with away still read."""
	async def inbox(request: Request):
		session_id = request.path_params["sid"]
		session_registry.note_poll(session_id)
		await revive_member(registry, session_registry, backend, logger, session_id, trigger="poll")
		notices = await held.take(session_id) if held is not None else []
		notices += session_registry.pop_notices(session_id)
		stop = session_registry.take_stop(session_id)
		asks = _has_pending_ask(registry, session_id)
		round_waits = not asks and pr_inbox is not None and pr_inbox.holds(session_id)
		return JSONResponse({
			"notices": notices,
			"stop": stop,
			"control": session_registry.pending_control(session_id),
			"away": bool(registry.global_away_mode),
			"pending_ask": asks or round_waits,
			"round_waits": round_waits,
			"keep_warm": keep_warm is not None and keep_warm(),
		})
	return inbox


def _build_stop_route(session_registry):
	"""POST /sessions/{sid}/stop - queue a stop for the session's running turn,
	delivered by its next inbox poll. No phone or Operator button calls it yet."""
	async def stop(request: Request):
		return JSONResponse({"queued": session_registry.request_stop(request.path_params["sid"])})
	return stop


# How often a held request re-reads the service's stop flag.
_HOLD_STOP_POLL_SECONDS = 0.25


async def _await_hold(
	request: Request, future: asyncio.Future, stop: ServiceStop | None,
	poll_seconds: float = _HOLD_STOP_POLL_SECONDS,
) -> str:
	"""Waits on a held approval or question while watching its request's
	connection and the service's stop flag: "outcome" once the future settles,
	"gone" when the client disconnects, "stopping" when the service stops. It
	never settles or cancels the future. uvicorn waits for every
	response before it shuts down, so a hold must end promptly on a stop. Its
	shutdown wakes the receive channel with a disconnect before the poll fires,
	so the stop flag, which handle_exit raises first, decides over the disconnect."""
	async def disconnected() -> None:
		while True:
			message = await request.receive()
			if message.get("type") == "http.disconnect":
				return

	async def stopping() -> None:
		while stop is None or not stop.requested:
			await asyncio.sleep(poll_seconds)

	gone = asyncio.ensure_future(disconnected())
	halt = asyncio.ensure_future(stopping())
	try:
		done, _pending = await asyncio.wait({future, gone, halt}, return_when=asyncio.FIRST_COMPLETED)
	finally:
		for watcher in (gone, halt):
			watcher.cancel()
		await asyncio.gather(gone, halt, return_exceptions=True)
	if future.done():
		return "outcome"
	if halt in done or (stop is not None and stop.requested):
		return "stopping"
	return "gone"


def _build_approvals_route(approvals, stop: ServiceStop | None):
	"""POST /approvals - the PermissionRequest hook's long-poll
	(plugin/scripts/permission-request.sh), its body the hook's input. The
	connection is the hold: 200 with the hook's decision JSON once John answers
	the card, 204 when the dialog is left to the terminal, 503 while the service
	stops (the script resends after the restart). At the desk only a main-loop
	request from a session not known to be non-interactive is held; the rest get
	204 at once."""
	async def approvals_route(request: Request):
		try:
			body = await request.json()
		except Exception:
			return Response(status_code=204)
		if not isinstance(body, dict):
			return Response(status_code=204)
		session_id = body.get("session_id")
		tool = body.get("tool_name")
		if not isinstance(session_id, str) or not session_id or not isinstance(tool, str) or not tool:
			return Response(status_code=204)
		if tool in EXCLUDED_TOOLS:
			return Response(status_code=204)
		if stop is not None and stop.requested:
			return Response(status_code=503)
		agent_id = body.get("agent_id")
		agent_id = agent_id if isinstance(agent_id, str) and agent_id else None
		if not approvals.should_hold(session_id, agent_id):
			return Response(status_code=204)
		cwd = body.get("cwd")
		approval = await approvals.open(
			cli_session_id=session_id,
			agent_id=agent_id,
			tool=tool,
			tool_input=body.get("tool_input"),
			cwd=cwd if isinstance(cwd, str) else "",
		)
		how = await _await_hold(request, approval.future, stop)
		if how == "outcome":
			outcome = approval.future.result()
			if outcome.kind == "decided":
				return JSONResponse(hook_output(outcome.decision), status_code=200)
			return Response(status_code=204)
		if how == "stopping":
			await approvals.close(approval, Outcome("released", reason="service_stop"), withdraw=False)
			return Response(status_code=503)
		await approvals.close(approval, Outcome("released", reason="hook_gone"))
		return Response(status_code=204)
	return approvals_route


def _question_id(body) -> str | None:
	question_id = body.get("id") if isinstance(body, dict) else None
	return question_id if isinstance(question_id, str) and 1 <= len(question_id) <= 200 else None


def _build_questions_route(held_questions: HeldQuestions, stop: ServiceStop):
	"""POST /sessions/{sid}/questions {id, question, suggestions?, cwd?} - a
	question the mod asks John, held until it ends: 200 {"reply"} with his words
	or the ask's terminal text. 503 means ask again with the same id: the service
	is stopping, or the session sweep parked the question. A dropped connection
	leaves the question open for the next request."""
	async def questions(request: Request):
		try:
			body = await request.json()
		except ValueError:
			body = None
		question_id = _question_id(body)
		if question_id is None:
			return JSONResponse({}, status_code=400)
		question, suggestions, cwd = body.get("question"), body.get("suggestions"), body.get("cwd", "")
		if not isinstance(question, str) or not question or not isinstance(cwd, str) \
				or illegal_suggestions_reason(suggestions) is not None:
			return JSONResponse({}, status_code=400)
		if stop.requested:
			return JSONResponse({}, status_code=503)
		session_id = request.path_params["sid"]
		reply = held_questions.wait_for(session_id, question_id, question=question, suggestions=suggestions, cwd=cwd)
		with held_questions.waiting(session_id, question_id):
			how = await _await_hold(request, reply, stop)
		if how != "outcome" or reply.result() == PARKED_REPLY:
			return JSONResponse({}, status_code=503)
		return JSONResponse({"reply": reply.result()})
	return questions


def _build_question_withdraw_route(held_questions: HeldQuestions):
	"""POST /sessions/{sid}/questions/withdraw {id} - the turn that asked was
	interrupted: the question's card is cancelled, and the id is refused should
	its question arrive only now."""
	async def withdraw(request: Request):
		try:
			body = await request.json()
		except ValueError:
			body = None
		question_id = _question_id(body)
		if question_id is None:
			return JSONResponse({}, status_code=400)
		return JSONResponse({"withdrawn": await held_questions.withdraw(request.path_params["sid"], question_id)})
	return withdraw


# How many notices are remembered by their ids: more than all sessions send in the minutes one is retried.
_NOTICE_IDS_KEPT = 500


def _build_notify_route(handlers, logger=None):
	"""POST /sessions/{sid}/notify {message, cwd?, format?, suggestions?, id?} - a notice
	from the mod itself, or an agent's closing words in away mode, sent as notify_human
	sends one; it needs no MCP connection, which may be the very thing it is about. One
	with the id of an earlier one is that one sent again, its answer late or lost: "ok",
	and nothing goes out. Suggestions of a wrong shape are left out and never refused: a
	400 would end the mod's tries, and the message would be lost."""
	taken: dict[tuple[str, str], None] = {}

	async def notify(request: Request):
		try:
			body = await request.json()
		except ValueError:
			body = None
		if not isinstance(body, dict):
			return JSONResponse({}, status_code=400)
		message, cwd, text_format = body.get("message"), body.get("cwd", ""), body.get("format", "plain")
		if not isinstance(message, str) or not message or not isinstance(cwd, str) or text_format not in ("plain", "markdown"):
			return JSONResponse({}, status_code=400)
		session_id, notice_id = request.path_params["sid"], body.get("id")
		key = (session_id, notice_id) if isinstance(notice_id, str) else None
		if key is not None:
			if key in taken:
				return JSONResponse({"reply": "ok"})
			taken[key] = None
			if len(taken) > _NOTICE_IDS_KEPT:
				del taken[next(iter(taken))]
		suggestions = body.get("suggestions")
		try:
			if logger is not None and (reason := illegal_suggestions_reason(suggestions)) is not None:
				await logger.info(f"notify_suggestions_dropped: sid={session_id} {reason}")
			reply = await handlers.notify_human(
				message, "Claude", format=text_format, suggestions=clean_offered_replies(suggestions) or None,
				cli_session_id=session_id, cwd=cwd,
			)
		except Exception:
			if key is not None:
				taken.pop(key, None)
			raise
		return JSONResponse({"reply": reply})
	return notify


def _build_approvals_settled_route(approvals):
	"""POST /sessions/{sid}/approvals/settled - the mod's report that a dialog
	was answered at the terminal (its tool_decision telemetry): releases the
	matching approval so its hook exits quietly. Always 200."""
	async def approvals_settled(request: Request):
		session_id = request.path_params.get("sid")
		try:
			body = await request.json()
		except Exception:
			return JSONResponse({}, status_code=200)
		if not isinstance(session_id, str) or not session_id or not isinstance(body, dict):
			return JSONResponse({}, status_code=200)
		tool = body.get("tool")
		if not isinstance(tool, str) or not tool:
			return JSONResponse({}, status_code=200)
		agent_id = body.get("agent_id")
		await approvals.settle_from_terminal(
			session_id,
			agent_id=agent_id if isinstance(agent_id, str) and agent_id else None,
			tool=tool,
			tool_input=body.get("input"),
			decision=str(body.get("decision") or ""),
			source=str(body.get("source") or ""),
		)
		return JSONResponse({}, status_code=200)
	return approvals_settled


def _build_succeed_route(registry: Registry, session_registry, backend, logger, held=None):
	"""POST /sessions/{sid}/succeed {"from": <old id>} - the mod of a handed-off
	session, cleared and going on under {sid}, claims the old id's conversation."""
	async def succeed(request: Request):
		try:
			body = await request.json()
		except Exception:
			body = None
		old = body.get("from") if isinstance(body, dict) else None
		if not isinstance(old, str) or not old:
			return JSONResponse({}, status_code=400)
		taken = await handoff_succeed(registry, session_registry, backend, logger, old=old, new=request.path_params["sid"], held=held)
		return JSONResponse(taken or {}, status_code=200 if taken else 404)
	return succeed


def _build_session_commands_route(session_registry, backend, logger):
	"""POST /sessions/{sid}/commands - the slash commands the session's agent can
	run (server/session_commands.py), written straight to session_commands/<sid>.
	Unlike the telemetry route it answers a refusal with an error status: the mod
	sends the list again after the next turn until it gets a 200. A session with
	no live record is refused, since the node is deleted with the record."""
	async def commands(request: Request):
		session_id = request.path_params["sid"]
		rec = session_registry.get(session_id)
		if rec is None or rec.state == "ended":
			return JSONResponse({}, status_code=404)
		try:
			parsed = parse_commands(await request.json())
		except ValueError:
			parsed = None
		if parsed is None:
			return JSONResponse({}, status_code=400)
		try:
			await backend.write_session_commands(session_id, parsed)
		except Exception as exc:
			await logger.surface_error(f"session_commands_write_error: {session_id} {exc!r}")
			return JSONResponse({}, status_code=503)
		return JSONResponse({}, status_code=200)
	return commands


def _build_last_words_route(session_registry, backend, logger, clock_ms=lambda: time.time() * 1000):
	"""POST /sessions/{sid}/last_words {text, failed?, said_at} - what the session
	last said, or why its turn died (server/last_words.py). The text goes to
	session_last/<sid>, a line of it to the session record. The mod sends it
	again until it gets a 200, a 400 or a 404."""
	# One write at a time for a session: the mod gives up on a post long before a stalled
	# write ends, and one that landed late would put an old text over a newer one.
	writing: weakref.WeakValueDictionary[str, asyncio.Lock] = weakref.WeakValueDictionary()

	async def last_words(request: Request):
		session_id = request.path_params["sid"]
		rec = session_registry.get(session_id)
		if rec is None or rec.state == "ended":
			return JSONResponse({}, status_code=404)
		try:
			words = parse_last_words(await request.json(), clock_ms())
		except ValueError:
			words = None
		if words is None:
			return JSONResponse({}, status_code=400)
		said_at = datetime.fromtimestamp(words.said_at_ms / 1000, timezone.utc).isoformat()
		lock = writing.setdefault(session_id, asyncio.Lock())
		async with lock:
			if session_registry.has_said_since(session_id, said_at):
				return JSONResponse({}, status_code=200)
			try:
				await backend.write_session_last(session_id, {"text": words.text, "failed": words.failed, "cut": words.cut, "said_at": said_at})
			except Exception as exc:
				await logger.surface_error(f"session_last_write_error: {session_id} {exc!r}")
				return JSONResponse({}, status_code=503)
			line = last_line(words.text) or "(a table or code)"
			session_registry.note_last_words(session_id, f"Stopped: {line}"[:MAX_LINE] if words.failed else line, said_at)
			return JSONResponse({}, status_code=200)
	return last_words


def _build_telemetry_route(session_registry, quota_store, backend, logger, registry=None, clock=None):
	"""POST /sessions/{sid}/telemetry - the Claude Code mod's report of the
	session's context, rate limits, model, effort and title, validated field by
	field (server/telemetry.py). Writes the session record and the account's
	quota reading, and offers a reported title to the session's conversation at
	once. Always 200, like the other hook routes.

	A report carrying rate limits confirms the stored quota reading even when
	they have not moved: the mod sends them only after a fresh API response, so
	received_at means "last confirmed by a session", published at most once a
	minute. A report without them (a session at its prompt before its first
	request, or just after /clear) confirms nothing."""
	now = clock or time.time

	async def telemetry(request: Request):
		session_id = request.path_params["sid"]
		try:
			body = await request.json()
		except Exception:
			return JSONResponse({}, status_code=200)
		report = parse_telemetry(body)
		if not report:
			return JSONResponse({}, status_code=200)
		rec = session_registry.apply_telemetry(session_id, report)
		if "cache_ping" in report:
			await logger.cache_ping(session_id, None if rec is None else rec.model, report["cache_ping"])
		if "handoff_cancelled" in report:
			session_registry.cancel_handoff(session_id)
			if registry is not None:
				registry.handoffs.pop(session_id, None)
		if registry is not None:
			await revive_member(registry, session_registry, backend, logger, session_id, trigger="telemetry")
		rate_limits = report.get("rate_limits")
		received_at = now_iso()
		changed = bool(rate_limits) and quota_store.apply(rate_limits, received_at)
		due = bool(rate_limits) and quota_store.confirm(received_at, now())
		if changed:
			await logger.quota_reading(quota_store.snapshot())
		if changed or due:
			try:
				await backend.write_quota(quota_store.snapshot())
				quota_store.mark_published(now())
			except Exception as exc:
				await logger.surface_error(f"quota_write_error: {exc}")
		if rec is not None and "title" in report and registry is not None:
			from server.conversation_ops import sync_session_titles
			try:
				await sync_session_titles(registry, backend, {session_id: {"name": report["title"]["name"]}})
			except Exception as exc:
				await logger.surface_error(f"session_title_sync_error: {exc}")
		return JSONResponse({}, status_code=200)
	return telemetry


async def _close_last_life(registry, backend, logger, session_id: str) -> None:
	"""What a session kept for the life before this one goes: its member's revive window and its handoff."""
	await close_revive_window(registry, backend, logger, session_id)
	registry.handoffs.pop(session_id, None)


async def _sign_of_life(
	session_registry, registry, backend, logger, session_id: str, *,
	cwd: str, interactive: bool | None, resumed: bool, trigger: str,
) -> None:
	"""A running process shows it is under this id: the same life, unless it resumed
	an ended session. The person has opened that one again, which starts a new life."""
	rec = session_registry.get(session_id)
	if resumed and rec is not None and rec.state == "ended":
		session_registry.record_session_start(session_id, cwd=cwd, start_source="resume", interactive=interactive)
		if registry is not None:
			await _close_last_life(registry, backend, logger, session_id)
		return
	session_registry.record_seen(session_id, cwd=cwd, interactive=interactive)
	if registry is not None:
		await revive_member(registry, session_registry, backend, logger, session_id, trigger=trigger)


def _build_seen_route(session_registry: SessionRegistry, logger, registry=None, backend=None):
	"""POST /sessions/{sid}/seen {cwd, interactive, resumed} - the mod of a process
	that moved to another session id (/clear, /branch, /resume). Always 200."""
	async def seen(request: Request):
		session_id = request.path_params["sid"]
		try:
			body = await request.json()
			if not isinstance(body, dict):
				raise ValueError(f"not an object: {type(body).__name__}")
		except ValueError as exc:
			await logger.info(f"session_seen_malformed: session={session_id} {exc!r}")
			return JSONResponse({}, status_code=200)
		cwd = body.get("cwd") if isinstance(body.get("cwd"), str) else ""
		interactive = body.get("interactive")
		await _sign_of_life(
			session_registry, registry, backend, logger, session_id, cwd=cwd,
			interactive=interactive if isinstance(interactive, bool) else None,
			resumed=body.get("resumed") is True, trigger="load",
		)
		return JSONResponse({}, status_code=200)
	return seen


def _build_session_start_route(session_registry: SessionRegistry, logger, registry=None, backend=None):
	"""POST /session_start — SessionStart hook ingest. Always 200 (hook contract)."""
	async def session_start(request: Request):
		try:
			body = await request.json()
		except Exception:
			return JSONResponse({}, status_code=200)
		session_id = body.get("session_id")
		if not isinstance(session_id, str) or not session_id:
			return JSONResponse({}, status_code=200)
		cwd = body.get("cwd") if isinstance(body.get("cwd"), str) else ""
		source = body.get("source") if isinstance(body.get("source"), str) else None
		if source == "resume":
			expected = session_registry.check_resume_id_change(session_id, cwd)
			if expected is not None:
				await logger.surface_error(
					f"resume_id_change_detected: spawn-resumed {expected} but SessionStart arrived as "
					f"{session_id} (cwd {cwd}) - CC id-on-resume behavior may have changed; see the "
					f"dormant supersession rules in the roadmap"
				)
		interactive = body.get("interactive")
		if not isinstance(interactive, bool):
			interactive = None
		# The mod's session.start also fires after a hot reload inside the same
		# process; that is the same life showing itself, not a new one.
		if body.get("reload") is True:
			await _sign_of_life(
				session_registry, registry, backend, logger, session_id, cwd=cwd, interactive=interactive,
				resumed=False, trigger="reload",
			)
			return JSONResponse({}, status_code=200)
		session_registry.record_session_start(session_id, cwd=cwd, start_source=source, interactive=interactive)
		if registry is not None:
			await _close_last_life(registry, backend, logger, session_id)
		return JSONResponse({}, status_code=200)
	return session_start


def _build_session_end_route(registry: Registry, session_registry, backend, logger, approvals=None):
	"""POST /session_end - the Claude Code mod's session.end hook. A mod's
	session.end is awaited inside a short bound, so the POST lands before the
	process exits. Always 200, like the other hook routes."""
	async def session_end(request: Request):
		try:
			body = await request.json()
		except Exception:
			return JSONResponse({}, status_code=200)
		session_id = body.get("session_id") if isinstance(body, dict) else None
		if not isinstance(session_id, str) or not session_id:
			return JSONResponse({}, status_code=200)
		reason = body.get("reason")
		await handle_session_end(
			registry=registry,
			session_id=session_id,
			reason=reason if isinstance(reason, str) else "other",
			now=now_iso,
			backend=backend,
			logger=logger,
			session_registry=session_registry,
		)
		if approvals is not None:
			await approvals.close_session(session_id, "session_end")
		return JSONResponse({}, status_code=200)
	return session_end


def _build_sessions_route(session_registry: SessionRegistry):
	"""GET /sessions - the roster as JSON (localhost trust, like /stats).
	cli_session_id is redacted to an 8-char prefix (REV-003): the full id is
	the forgeable routing identity, and this route's only consumer is a human
	debugging - the Firebase mirror keeps full ids for the phone surfaces."""
	def _redact(payload: dict) -> dict:
		sid = payload.get("cli_session_id") or ""
		if len(sid) > 8:
			payload["cli_session_id"] = sid[:8] + "..."
		return payload

	async def sessions(request: Request):
		return JSONResponse({"sessions": [_redact(r.to_payload()) for r in session_registry.snapshot()]})
	return sessions


def _build_agent_status_route(
	handlers, session_registry: SessionRegistry, approvals=None, registry=None, backend=None, logger=None,
):
	"""POST /agent_status - hook-driven status writes. Returns 200 with an empty
	body on malformed input, or {"notices": []} on success: it never pops a
	session's notices, which the Claude Code mod takes from its
	GET /sessions/{sid}/inbox poll. The Firebase
	write is awaited directly: it's a ~100ms operation, well inside the hook's
	1-second timeout, and direct await avoids the test-loop complications of
	background-spawned tasks.

	The session-registry upsert happens BEFORE the away-mode gate inside
	handlers.handle_agent_status, so an unknown session is discovered in the
	roster even when the conversation-status write itself is gated off."""
	async def agent_status(request: Request):
		try:
			body = await request.json()
		except Exception:
			return JSONResponse({}, status_code=200)
		session_id = body.get("session_id")
		state = body.get("state")
		detail = body.get("detail")
		event = body.get("event")
		cwd = body.get("cwd") if isinstance(body.get("cwd"), str) else None
		cli = body.get("cli") if isinstance(body.get("cli"), str) else None
		if not isinstance(session_id, str) or not session_id or not isinstance(state, str) or not state:
			return JSONResponse({}, status_code=200)
		from server.session_registry import map_hook_event_to_state
		mapped = map_hook_event_to_state(event, state) if isinstance(event, str) else None
		if mapped is not None:
			in_tool: bool | None = None
			if event == "PreToolUse":
				in_tool = mapped == "active"
			elif event in ("PostToolUse", "UserPromptSubmit", "Stop"):
				in_tool = False
			session_registry.upsert_from_hook(
				session_id, state=mapped,
				detail=detail if isinstance(detail, str) else None,
				cwd=cwd, event=event, in_tool=in_tool, cli=cli,
			)
		else:
			session_registry.touch_mcp(session_id, cwd=cwd or "")
		if registry is not None:
			await revive_member(registry, session_registry, backend, logger, session_id, trigger="status")
		# A main-loop dialog cannot outlive its turn: a turn end releases any
		# approval still held, should the mod's terminal-answer report be lost.
		if approvals is not None and event == "Stop":
			await approvals.close_main_loop(session_id, "turn_end")
		await handlers.handle_agent_status(session_id, state, detail)
		return JSONResponse({"notices": []}, status_code=200)
	return agent_status


def _compute_healthy(listeners, loop_failures) -> bool:
	"""The one health verdict shared by /stats and /healthz (and thus by the
	dashboard and the Watchtower widget). A listener is unhealthy iff its state
	is 'reconnecting' ('stopped' is an intentional shutdown, 'starting' is
	transient); a dispatch loop is unhealthy iff its consecutive_failures > 0.
	listeners: iterable of dicts with a 'state'; loop_failures: iterable of the
	per-loop consecutive_failures ints."""
	listener_unhealthy = any(
		isinstance(l, dict) and l.get("state") == "reconnecting" for l in listeners
	)
	loop_unhealthy = any((f or 0) > 0 for f in loop_failures)
	return not listener_unhealthy and not loop_unhealthy


def _iso_age_seconds(iso: str | None, now: datetime) -> float:
	try:
		return max(0.0, (now - datetime.fromisoformat(iso)).total_seconds())
	except (ValueError, TypeError):
		return 0.0


def _compute_needs_you(registry: Registry, session_registry=None) -> dict:
	"""Sessions blocked on John, for Watchtower's per-session dot: every pending
	ask, live or parked (parked pendings can outlive their session record), and
	every live session with an open permission dialog or a wait at its terminal.
	They win in that order; a session pending in several conversations reports its
	oldest age."""
	now = datetime.now(timezone.utc)
	needs_you: dict[str, dict] = {}
	for p in registry.all_pending():
		age = (now - p.started_at).total_seconds()
		prev = needs_you.get(p.cli_session_id)
		if prev is None or age > prev["age_seconds"]:
			needs_you[p.cli_session_id] = {"reason": "ask", "age_seconds": age}
	if session_registry is not None:
		for rec in session_registry.snapshot():
			if rec.state in TERMINAL_STATES or rec.cli_session_id in needs_you:
				continue
			if rec.awaiting_approval:
				needs_you[rec.cli_session_id] = {"reason": "approval", "age_seconds": _iso_age_seconds(rec.approval_since, now)}
			elif rec.waiting_for is not None:
				needs_you[rec.cli_session_id] = {
					"reason": "waiting", "waiting_for": rec.waiting_for, "age_seconds": _iso_age_seconds(rec.waiting_since, now),
				}
	return needs_you


_STATS_ITEM_FIELDS = ("name", "cwd", "surface", "state", "model_label", "effort", "context_pct", "context_tokens", "context_window")


def _session_items(session_registry) -> list[dict]:
	"""Every live session with the fields Watchtower draws. Full ids, as
	needs_you in the same response already carries them."""
	items = []
	for rec in session_registry.snapshot():
		if rec.state in TERMINAL_STATES:
			continue
		payload = rec.to_payload()
		items.append({"session_id": rec.cli_session_id, **{key: payload.get(key) for key in _STATS_ITEM_FIELDS}})
	return items


def _build_stats_route(registry: Registry, backend, loop_sups: dict, session_registry=None, quota_store=None):
	"""GET /stats - the widget-facing roll-up (localhost, unauthenticated, same
	trust model as /healthz and /away-mode). The widget polls this so it never
	needs Firebase.

	A listener is unhealthy iff its state
	is 'reconnecting' (per firebase_supervisor, that is the dead-and-retrying
	state; 'stopped' is an intentional shutdown and 'starting' is transient, so
	neither counts); a dispatch loop is unhealthy iff consecutive_failures > 0.
	/stats, /healthz, and the dashboard all read this one server-computed verdict
	(_compute_healthy), so they cannot disagree."""
	async def stats(request: Request):
		listeners = []
		listener_health_fn = getattr(backend, "listener_health", None)
		if callable(listener_health_fn):
			try:
				listeners = listener_health_fn()
			except Exception:
				listeners = []
		healthy = _compute_healthy(
			listeners,
			[sup.health().consecutive_failures for sup in loop_sups.values()],
		)
		return JSONResponse({
			"active_conversations": registry.active_conversations_count,
			"pending_count": registry.pending_count,
			"oldest_pending_age_seconds": registry.oldest_pending_age_seconds,
			"away_mode": bool(registry.global_away_mode),
			"healthy": healthy,
			"sessions": {
				"total": len(session_registry.snapshot()) if session_registry is not None else 0,
				"by_state": session_registry.counts_by_state() if session_registry is not None else {},
				"items": _session_items(session_registry) if session_registry is not None else [],
			},
			"needs_you": _compute_needs_you(registry, session_registry),
			"quota": quota_store.snapshot() if quota_store is not None else None,
		})
	return stats


def _with_route_limit(handler, limiter, path: str, logger):
	"""Coarse per-route token bucket for the unauthenticated POST routes
	(REV-109). Legitimate traffic is at most a few events per second (the
	Claude Code mod's posts), so the generous default
	(SWITCHBOARD_ROUTE_RATE_LIMIT, 600/min per route) never throttles it - this
	only stops a runaway or abusive flood from becoming unbounded RTDB writes.
	429 is safe: every caller fails open on non-200."""
	async def limited(request: Request):
		if not limiter.consume(path):
			await logger.rate_limited(path, "http_route")
			return JSONResponse({"error": "rate limited"}, status_code=429)
		return await handler(request)
	return limited


class _CachePolicyStaticFiles(StaticFiles):
	"""StaticFiles with an explicit Cache-Control policy for Operator's assets.

	Starlette sends ETag/Last-Modified but no Cache-Control, which leaves reuse
	to heuristic freshness - and a zero-build ESM app gives no other staleness
	signal, since an old tab keeps streaming live Firebase data through
	month-old JavaScript. App code is served no-cache ("store it, but
	revalidate"), so an edit is one reload away; on loopback a revalidation is a
	0-byte 304. vendor/ bundles are pinned by version and never edited in place,
	so they are cached hard rather than re-checked (~300 KB of markdown-it +
	highlight.js) on every load.

	Cache-Control cannot affect either auth path: the Bearer gate reads a
	REQUEST header, and Firebase's Google sign-in lives in IndexedDB.
	"""

	APP = "no-cache"
	VENDOR = "public, max-age=31536000, immutable"

	async def get_response(self, path: str, scope):
		response = await super().get_response(path, scope)
		# One hook covers both outcomes: Starlette builds its 304 inside
		# file_response, and NOT_MODIFIED_HEADERS keeps cache-control, so the
		# directive set here survives onto the NotModifiedResponse too.
		# get_path() normalizes with os.path, so the separator is '\' on Windows.
		relative = str(path).replace("\\", "/").lstrip("/")
		response.headers["cache-control"] = self.VENDOR if relative.startswith("vendor/") else self.APP
		return response


def _build_widget_status_route(claude_service):
	"""POST /widget-status {action: check|stop} - the same-origin control surface
	Operator and Watchtower use to drive the server-owned Claude status watch.
	target=claude (or none) is the only target; any other answers 400, so a
	client still asking for a retired service's view fails loudly.
	Localhost trust, like /stats. Returns the current view."""
	async def widget_status(request: Request):
		if request.query_params.get("target", "claude") != "claude":
			return JSONResponse({"error": "unknown target"}, status_code=400)
		if request.method == "GET":
			return JSONResponse(claude_service.view())
		try:
			body = await request.json()
		except Exception:
			body = {}
		action = request.query_params.get("action") or (body.get("action") if isinstance(body, dict) else None)
		if action == "check":
			return JSONResponse(await claude_service.check())
		if action == "stop":
			return JSONResponse(await claude_service.stop())
		return JSONResponse({"error": "unknown action"}, status_code=400)

	return widget_status


def _build_document_route(backend):
	"""GET /document?conv=&msg=[&download=1] — same-origin proxy that streams a
	document message's bytes so the Operator preview page can render content
	without a cross-origin fetch. Localhost-trust, same model as /stats: it only
	serves blobs referenced by an existing document message."""
	from server.gateway.document import guess_content_type
	from starlette.responses import Response
	from urllib.parse import quote

	async def document(request: Request):
		conv = request.query_params.get("conv")
		msg = request.query_params.get("msg")
		if not conv or not msg:
			return Response("missing conv/msg", status_code=400)
		try:
			data, filename = await backend.read_document(conv, msg)
		except LookupError:
			return Response("not found", status_code=404)
		except Exception:
			return Response("download failed", status_code=502)
		disposition = "attachment" if request.query_params.get("download") else "inline"
		media_type = guess_content_type(filename)
		# An uploaded document must never execute on our own origin (the dashboard
		# is served from here too). HTML/SVG/XML render as active content, so force
		# them to download as opaque bytes; nosniff stops the browser from
		# reinterpreting any other type as one of these.
		executable_types = {"text/html", "application/xhtml+xml", "image/svg+xml", "text/xml", "application/xml"}
		if media_type in executable_types:
			disposition = "attachment"
			media_type = "application/octet-stream"
		return Response(
			data,
			media_type=media_type,
			headers={
				"Content-Disposition": f'{disposition}; filename="{quote(filename)}"',
				"X-Content-Type-Options": "nosniff",
			},
		)

	return document


KEEPALIVE_INTERVAL_SECONDS = 60.0
# How long a cancelled blocking tool waits for its handler's cleanup (the
# Firebase cancel writes) before giving up on it.
HANDLER_CLEANUP_SECONDS = 10.0


async def _await_with_progress_keepalive(mcp: FastMCP, coro, interval: float = KEEPALIVE_INTERVAL_SECONDS):
	"""Await a blocking tool handler while pinging MCP progress notifications.

	Claude Code >= 2.1.187 aborts a remote MCP tool call that is silent (no
	response AND no progress notification) for 5 minutes (its
	CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT default). ask_human and the other
	human/agent-blocking tools legitimately sit silent for hours, so the server
	heartbeats while the handler waits. The keepalive is strictly best-effort:
	a missing progressToken (report_progress no-ops), a dead stream, or a
	context lookup failure must never change the handler's outcome.
	"""
	try:
		ctx = mcp.get_context()
	except Exception:
		# No request context (or SDK change): the tool still works, it just
		# loses idle-abort protection. Log so the regression is visible.
		logging.getLogger(__name__).exception("progress keepalive unavailable; awaiting handler without pings")
		return await coro
	task = asyncio.ensure_future(coro)
	beats = 0
	try:
		while True:
			done, _ = await asyncio.wait({task}, timeout=interval)
			if done:
				return task.result()
			beats += 1
			try:
				await ctx.report_progress(beats, None, "waiting")
			except Exception:
				# Dead stream or transport hiccup: keep waiting; resolution
				# still lands in Firebase even if this stream never hears it.
				pass
	except asyncio.CancelledError:
		# Propagate the client's cancel INTO the handler so its own
		# CancelledError cleanup (e.g. ask_human marking the question
		# cancelled) runs before we re-raise. The MCP SDK cancels through the
		# responder's anyio scope, which stays cancelled: unshielded, this await
		# is itself cancelled at once, and asyncio forwards that second cancel
		# into the handler, cutting its cleanup short. Bounded so a hung
		# Firebase write cannot hold the request open.
		task.cancel()
		with anyio.move_on_after(HANDLER_CLEANUP_SECONDS, shield=True):
			with contextlib.suppress(asyncio.CancelledError, Exception):
				await task
		raise


def _build_fastmcp(handlers, host: str = "127.0.0.1") -> FastMCP:
	# Stateful HTTP: session-scoped transport so per-tool-call cancel
	# notifications can find the in-flight responder. The cost is that an MCP
	# session does not survive a server restart — Claude Code (issue #27142,
	# closed not-planned) caches Mcp-Session-Id and gets a 404, then drops the
	# tool list permanently. Workaround: /exit and relaunch CC after a server
	# restart. Acceptable here because restarts are rare in normal use.
	#
	# session_idle_timeout is left at the default (None) so a long-blocking
	# `ask_human` awaiting John's reply for up to 24h is not reaped mid-call.
	#
	# Pass through the host the uvicorn server will actually bind to. FastMCP
	# auto-enables DNS-rebinding protection (TrustedHostMiddleware with a
	# localhost-only allowlist) when its host parameter is 127.0.0.1, localhost,
	# or ::1 — independent of where uvicorn binds. Without passing host here,
	# FastMCP defaulted to 127.0.0.1 while uvicorn bound 0.0.0.0, and any
	# non-localhost client (e.g. WSL agents reaching us via the Windows host IP)
	# got 421 Invalid Host header on /mcp.
	mcp = FastMCP("switchboard", stateless_http=False, host=host)

	@mcp.tool()
	async def ask_human(
		question: str,
		sender: str,
		title: str | None = None,
		format: str = "plain",
		suggestions: list[str] | None = None,
		background: bool = False,
		cli_session_id: str | None = None,
		cwd: str | None = None,
	) -> str:
		"""Block until John responds from his phone. Returns the response text,
		or one-line JSON {"status":"timeout"} / {"status":"conversation_ended",...}
		when no reply can arrive.

		sender: your display name (kebab-case recommended).
		title: optional heading over this message. It does not name the conversation.
		format: 'plain' (default) or 'markdown'.
		suggestions: optional quick-reply options. MUST be a JSON array of
		strings, e.g. ["Yes", "No", "Ship it"]; any other shape is rejected.
		background: if true, returns {"status":"pending","request_id":...}
		immediately; John's answer is delivered at your next hook boundary,
		blocked ask, or wait.

		cli_session_id and cwd identify your session. The switchboard mod
		injects both automatically; do not pass them."""
		# Keepalive: this call legitimately blocks for hours awaiting John.
		return await _await_with_progress_keepalive(mcp, handlers.ask_human(
			question, sender, title=title, format=format, suggestions=suggestions,
			background=background, cli_session_id=cli_session_id, cwd=cwd,
		))

	@mcp.tool()
	async def notify_human(
		message: str,
		sender: str,
		title: str | None = None,
		format: str = "plain",
		suggestions: list[str] | None = None,
		cli_session_id: str | None = None,
		cwd: str | None = None,
	) -> str:
		"""Fire a status message to John. Non-blocking.

		suggestions: optional replies he can send with one tap, at most four,
		each 64 characters or fewer, in his words to you. Only for a next step
		he can accept as it stands.

		cli_session_id and cwd identify your session. The switchboard mod
		injects both automatically; do not pass them."""
		return await handlers.notify_human(
			message, sender, title=title, format=format, suggestions=suggestions,
			cli_session_id=cli_session_id, cwd=cwd,
		)

	@mcp.tool()
	async def send_document_human(
		path: str,
		sender: str,
		title: str | None = None,
		caption: str | None = None,
		cli_session_id: str | None = None,
		cwd: str | None = None,
		content_base64: str | None = None,
		content_path: str | None = None,
	) -> str:
		"""Deliver a file to John. Non-blocking. path is relative to cwd. Max 5 MB.

		cli_session_id and cwd identify your session. The switchboard mod
		injects both automatically; do not pass them. In a WSL session the mod
		also reads the file and adds content_base64 and content_path; do not
		pass those either."""
		return await handlers.send_document_human(
			path, sender, title=title, caption=caption,
			cli_session_id=cli_session_id, cwd=cwd,
			content_base64=content_base64, content_path=content_path,
		)

	@mcp.tool()
	async def message_and_await_agent(
		sender: str,
		message: str,
		title: str | None = None,
		timeout_seconds: float | None = None,
		cli_session_id: str | None = None,
		cwd: str | None = None,
	) -> str:
		"""Send a message to your collab partners and block until one of them speaks.
		Returns one-line JSON: {"status":"ok","log":...,"peers":[...]} on a peer wake,
		{"status":"timeout"}, {"status":"superseded"}, or {"status":"conversation_ended",...}.

		timeout_seconds: optional cap on this wait, clamped server-side to [10s,
		the server default window]. A timeout you explicitly requested is loop
		control - do other work and poll or re-enter the wait - not the
		pause-and-record timeout protocol.

		title: optional name for the room, when its purpose changed.

		cli_session_id and cwd identify your session. The switchboard mod
		injects both automatically; do not pass them."""
		# Keepalive: blocks until a collab partner speaks, which can be hours.
		return await _await_with_progress_keepalive(mcp, handlers.message_and_await_agent(
			sender, message, title=title, timeout_seconds=timeout_seconds,
			cli_session_id=cli_session_id, cwd=cwd,
		))

	@mcp.tool()
	async def post_agent_message(
		sender: str,
		message: str,
		title: str | None = None,
		cli_session_id: str | None = None,
		cwd: str | None = None,
	) -> str:
		"""Send a message to your collab partners WITHOUT blocking. Writes the
		message, wakes one blocked waiter, and returns immediately - use it to
		acknowledge a request before starting long work ("ack, implementing,
		~20 min"), then deliver the result later with message_and_await_agent.
		Returns one-line JSON: {"status":"ok","conversation_id":...,"msg_id":...,
		"log":<unseen delta or absent>,"peers":[...]}. A rare "write_failed": true
		on the ok envelope means peers were woken but the phone-history write
		failed - do NOT re-post. It never supersedes or disturbs a parked
		message_and_await_agent wait from your own session.

		title: optional name for the room, when its purpose changed.

		cli_session_id and cwd identify your session. The switchboard mod
		injects both automatically; do not pass them."""
		return await handlers.post_agent_message(
			sender, message, title=title,
			cli_session_id=cli_session_id, cwd=cwd,
		)

	@mcp.tool()
	async def combine_conversations(
		source_id: str,
		target_id: str,
		cli_session_id: str | None = None,
		cwd: str | None = None,
	) -> str:
		"""Move all movable members of source_id into target_id, then end source_id.
		Permanently-lost members stay in source. Alive members are rebound immediately;
		dormant members are queued for launcher resume into target. Non-blocking.
		Returns one-line JSON: {"status":"ok","source":...,"target":...,"detail":...}
		on success; an "ERROR: ..." string on failure.

		cli_session_id and cwd identify your session. The switchboard mod
		injects both automatically; do not pass them."""
		return await handlers.combine_conversations(
			source_id, target_id,
			cli_session_id=cli_session_id, cwd=cwd,
		)

	@mcp.tool()
	async def join_conversation(
		sender: str,
		ref: str | None = None,
		title: str | None = None,
		cli_session_id: str | None = None,
		cwd: str | None = None,
	) -> str:
		"""Join a conversation. Never blocks; idempotent.

		title: names a NEW room by its joint task. Until a second agent joins,
		John sees your session's own title in its place.

		ref: a conversation_id (from lookup_conversation_ids, a convene notice,
		or John's prompt) to join that conversation - migrating you out of your
		current one if needed. Omit ref and: a session already bound to an Active
		conversation rejoins it; an unbound session lands in the single Active
		conversation that was itself minted ref-less, still has exactly one alive
		member, and is younger than ~30 minutes - zero or several such candidates
		both mint a NEW room instead. If you expected to join an existing
		conversation and the reply says "minted": true, you did not find it -
		leave and retry with a ref from lookup_conversation_ids.

		Returns one-line JSON: {"status":"ok", "conversation_id", "sender",
		"peers", "log"?, "minted"?, "already_member"?}. "log" is the history you
		have not seen yet (full on first join). "peers" entries are {"sender",
		"state": alive|dormant, "waiting", "last_spoke_at"}; waiting=true means a
		message sent now will wake that member. To wait for peers afterwards,
		call message_and_await_agent.

		cli_session_id and cwd identify your session. The switchboard mod
		injects both automatically; do not pass them."""
		return await handlers.join_conversation(
			sender, ref=ref, title=title,
			cli_session_id=cli_session_id, cwd=cwd,
		)

	@mcp.tool()
	async def lookup_conversation_ids(
		cwd_filter: str | None = None,
		sender_contains: str | None = None,
		title_contains: str | None = None,
		cli_session_id: str | None = None,
		cwd: str | None = None,
	) -> str:
		"""Returns one-line JSON: {"status":"ok","conversations":[{conversation_id, title,
		last_activity_at, created_at, origin, members:[{sender, state}]}]} - Active
		conversations matching ALL provided filters, sorted by last_activity_at
		descending. At least one filter required.

		cwd_filter: exact case-insensitive match against members' cwd.
		sender_contains: case-insensitive substring match.
		title_contains: case-insensitive substring match, on the title shown and
		on the one an agent gave the room ("agent_title", present when it differs).

		cli_session_id and cwd identify your session. The switchboard mod
		injects both automatically; do not pass them."""
		return await handlers.lookup_conversation_ids(
			cwd_filter=cwd_filter,
			sender_contains=sender_contains,
			title_contains=title_contains,
			cli_session_id=cli_session_id, cwd=cwd,
		)

	@mcp.tool()
	async def leave_conversation(
		sender: str,
		parting_message: str,
		cli_session_id: str | None = None,
		cwd: str | None = None,
	) -> str:
		"""Leave the conversation this session is bound to. parting_message is required.
		Appends the parting to the log, wakes blocked peers, applies session-fallback
		(rebind home if away, else unbind). Conversation ends if you were the last
		alive member and no dormant members remain.
		Returns one-line JSON: {"status":"ok","conversation_id":...}.

		cli_session_id and cwd identify your session. The switchboard mod
		injects both automatically; do not pass them."""
		return await handlers.leave_conversation(
			sender, parting_message,
			cli_session_id=cli_session_id, cwd=cwd,
		)

	@mcp.tool()
	async def hand_off(
		sender: str,
		summary: str,
		next_prompt: str,
		approved: bool,
		cli_session_id: str | None = None,
		cwd: str | None = None,
	) -> str:
		"""Hand this session to a fresh one in the same window and the same
		conversation. Call it LAST, after your handoff routine, and only when John
		asked for the handoff from his phone or asked you to start the successor
		here. Then end your turn: this session is cleared, and the fresh one knows
		only what you pass here.

		summary: state of work, open questions, files touched, commands left running.
		next_prompt: what the fresh session should read and do first.
		approved: true only if John has already approved that next step. When in
		doubt pass false: the fresh session then asks him first.

		cli_session_id and cwd identify your session. The switchboard mod
		injects both automatically; do not pass them."""
		return await handlers.hand_off(
			sender, summary, next_prompt, approved,
			cli_session_id=cli_session_id, cwd=cwd,
		)

	@mcp.tool()
	async def set_away_mode(
		value: bool,
		cli_session_id: str | None = None,
		cwd: str | None = None,
	) -> str:
		"""Set the away_mode flag. Persisted to Firebase.

		cli_session_id and cwd identify your session. The switchboard mod
		injects both automatically; do not pass them."""
		return await handlers.set_away_mode(
			value,
			cli_session_id=cli_session_id, cwd=cwd,
		)

	return mcp



async def resolve_wsl_home(logger=None) -> str | None:
	"""Resolve the WSL user's home path.

	Order of resolution:
	  1. SWITCHBOARD_WSL_HOME env var (escape hatch — used when the NSSM
	     service runs in Session 0 and `wsl.exe -e bash` fails to find a
	     usable distro for the service user).
	  2. `wsl.exe -e bash -lc "echo $HOME"` probe.

	Returns None if neither produces a result. Logs the failure cause via
	the optional logger (surface_error) so future "wsl_available=false"
	investigations have a breadcrumb.
	"""
	env_override = os.environ.get("SWITCHBOARD_WSL_HOME")
	if env_override:
		return env_override.strip() or None
	try:
		proc = await asyncio.create_subprocess_exec(
			"wsl.exe", "-e", "bash", "-lc", "echo $HOME",
			stdout=asyncio.subprocess.PIPE,
			stderr=asyncio.subprocess.PIPE,
		)
		stdout, stderr = await proc.communicate()
		if proc.returncode != 0:
			if logger is not None:
				err_text = stderr.decode("utf-8", errors="replace").strip()
				await logger.surface_error(
					f"resolve_wsl_home: wsl.exe exited {proc.returncode}: {err_text!r}"
				)
			return None
		result = stdout.decode("utf-8", errors="replace").strip()
		if not result and logger is not None:
			await logger.surface_error("resolve_wsl_home: wsl.exe returned empty stdout")
		return result or None
	except FileNotFoundError as exc:
		if logger is not None:
			await logger.surface_error(f"resolve_wsl_home: wsl.exe not on PATH ({exc})")
		return None
	except Exception as exc:
		if logger is not None:
			await logger.surface_error(f"resolve_wsl_home: unexpected error {exc!r}")
		return None


class SwitchboardServer(uvicorn.Server):
	"""uvicorn.Server that raises the service's stop flag the moment a stop is
	asked for, before uvicorn's shutdown cancels the in-flight tool calls.
	ask_human's cancel arm reads the flag: on a stop it leaves a blocking
	question for hydration to park, where a client's Esc cancels it."""

	def __init__(self, config: uvicorn.Config, stop: ServiceStop) -> None:
		super().__init__(config)
		self._stop = stop

	def handle_exit(self, sig, frame) -> None:
		self._stop.raise_()
		super().handle_exit(sig, frame)

	def request_stop(self) -> None:
		self._stop.raise_()
		self.should_exit = True


class SessionMirrorWriter:
	"""Writes each session's record to RTDB one at a time, latest payload wins.

	Independent spawned writes for one session can land out of order, leaving the
	older record in RTDB with nothing to rewrite it (the registry dedupes by
	payload). So a session has at most one write in flight, and a change that
	arrives meanwhile replaces the pending payload (None means delete)."""

	def __init__(self, get_backend, logger):
		self._get_backend = get_backend
		self._logger = logger
		self._pending: dict[str, dict | None] = {}
		self._draining: set[str] = set()

	def submit(self, sid: str, payload: dict | None) -> None:
		self._pending[sid] = payload
		if sid not in self._draining:
			self._draining.add(sid)
			_spawn_bg(self._drain(sid), label=f"fb_session_mirror:{sid}")

	async def _drain(self, sid: str) -> None:
		try:
			while sid in self._pending:
				payload = self._pending.pop(sid)
				backend = self._get_backend()
				try:
					if payload is None:
						await backend.delete_session_record(sid)
					else:
						await backend.write_session_record(sid, payload)
				except Exception as exc:
					await self._logger.surface_error(f"session_mirror_write_failed: {sid} {exc!r}")
		finally:
			self._draining.discard(sid)


async def _run(config: Config) -> None:
	# Captured first, before anything else loads: /healthz reports what this
	# process is running so the smoke harness can refuse a stale service.
	source_root = _Path(__file__).resolve().parent
	service = service_identity(source_root.parent, source_root, datetime.now(timezone.utc))

	logger = JsonlLogger(config.log_path)

	# Route background-task failures into the JSONL audit log (REV-105): the
	# done-callback's stdlib logging reaches nssm-stderr only; this makes a
	# failed fire-and-forget write visible in logs/switchboard.jsonl too.
	def _bg_failure_audit(label: str, exc: BaseException) -> None:
		_spawn_bg(
			logger.surface_error(f"bg_task_failed:{label}: {exc!r}"),
			label=BG_FAILURE_AUDIT_LABEL,
		)
	set_bg_failure_hook(_bg_failure_audit)

	registry = Registry()
	session_registry = SessionRegistry()
	registry.sessions = session_registry
	quota_store = QuotaStore()
	pr_inbox = PrInbox()

	# backend is built below; the writer looks it up at write time.
	session_registry.set_mirror(SessionMirrorWriter(lambda: backend, logger).submit)

	# Resolve WSL home at startup so downstream code can compute WSL paths
	# without spawning subprocesses per-request. Config is frozen; use replace().
	# Pass the logger so probe failures surface (Session 0 wsl.exe quirks etc.).
	wsl_home = await resolve_wsl_home(logger=logger)
	config = dataclasses.replace(config, wsl_home_resolved=wsl_home)

	if not (config.firebase_service_account_json and config.firebase_database_url):
		raise ConfigError(
			"Firebase is required. Set FIREBASE_SERVICE_ACCOUNT_JSON and FIREBASE_DATABASE_URL "
			"as OS env vars or in .env."
		)

	backend = FirebaseBackend(
		service_account_json=config.firebase_service_account_json,
		database_url=config.firebase_database_url,
		storage_bucket=config.firebase_storage_bucket,
		logger=logger,
		away_mode_provider=lambda: registry.global_away_mode,
		title_provider=lambda conv_id: conv.title if (conv := registry.conversations.get(conv_id)) is not None else None,
	)

	# Clear any away-mode commands left queued from before the restart
	# (crash-before-delete) so the command listener's initial snapshot cannot
	# replay a stale toggle (M06). Must run before start_away_mode_listeners.
	# The away flag itself is NOT reset here: it persists across restart (T-029),
	# hydrated by load_away_mode_snapshot below. Removing the old forced reset is
	# safe because Claude Code re-establishes its MCP session after a restart
	# (verified 2026-07-24), so a pre-restart agent resumes rather than getting
	# stuck in a Stop-hook loop.
	await backend.clear_pending_away_mode_commands()
	# Populate cache from Firebase (the persisted away state), start listeners,
	# zero pending counters.
	await backend.load_away_mode_snapshot(registry)
	await backend.delete_legacy_away_mode_node()
	await backend.delete_open_conversation_node()
	await backend.start_away_mode_listeners(registry)
	await backend.start_push_token_listener()
	await backend.reset_all_pending_responses()
	await backend.start_conversation_answers_listener()

	# Pending mirror wired BEFORE hydration: parked-pending rebuilds fire +1
	# per record, restoring each conversation's pending_responses counter
	# (zeroed just above) so the phone's reply input survives the restart.
	mirror_writer_fn = getattr(backend, "make_pending_mirror_writer", None)
	if callable(mirror_writer_fn):
		registry.set_pending_mirror(mirror_writer_fn())

	held = HeldReplies(backend, logger)
	await hydrate_from_firebase(registry, backend, logger, session_registry=session_registry, held=held)
	# Start from the last published quota reading, so a restart keeps showing
	# it and still zeroes it when its reset passes.
	try:
		quota_store.load(await backend.read_quota())
	except Exception as exc:
		await logger.surface_error(f"quota_load_failed: {exc}")

	try:
		await backend.set_global_wsl_available(bool(config.wsl_home_resolved))
	except Exception as exc:
		await logger.surface_error(f"set_global_wsl_available_failed: {exc}")

	# Claude Code model/effort catalog - built once at startup, published for the
	# spawn dialogs, kept on the registry as the dispatch validation allowlist.
	from server.spawn_catalog import build_catalog
	registry.spawn_catalog = build_catalog()
	try:
		await backend.publish_spawn_options(registry.spawn_catalog)
	except Exception as exc:
		await logger.surface_error(f"publish_spawn_options_failed: {exc}")

	# REV-004: verify the DEPLOYED RTDB rules are real (not placeholder or
	# test-mode) - the whole phone command channel rests on them. Loud but
	# non-fatal by design (see server/rules_audit.py).
	await audit_rtdb_rules(backend, logger)

	for root in config.document_roots:
		if not root.is_dir():
			await logger.surface_error(f"document_root_missing: {root}")

	limiter = RateLimiter(config.rate_limit)
	route_limiter = RateLimiter(config.route_rate_limit)
	stop = ServiceStop()
	handlers = build_tool_handlers(config, registry, backend, logger, limiter, session_registry=session_registry, stop=stop)
	held_questions = HeldQuestions(handlers.ask_human, registry, session_registry, backend, logger)
	registry.held_questions = held_questions
	approvals = ApprovalRegistry(registry, session_registry, backend, logger)
	registry.add_away_observer(approvals.on_away_change)

	from server.spawn import SpawnHandler
	spawn_handler = SpawnHandler(config, backend, logger, registry)

	loop_sups = {
		"dispatch_responses": LoopSupervisor("dispatch_responses", backend, logger.surface_error),
		"dispatch_combine_commands": LoopSupervisor("dispatch_combine_commands", backend, logger.surface_error),
		"dispatch_message_commands": LoopSupervisor("dispatch_message_commands", backend, logger.surface_error),
		"dispatch_session_control_commands": LoopSupervisor("dispatch_session_control_commands", backend, logger.surface_error),
		"dispatch_handoff_commands": LoopSupervisor("dispatch_handoff_commands", backend, logger.surface_error),
		"dispatch_session_stop_commands": LoopSupervisor("dispatch_session_stop_commands", backend, logger.surface_error),
		"dispatch_pr_commands": LoopSupervisor("dispatch_pr_commands", backend, logger.surface_error),
		"dispatch_convene_commands": LoopSupervisor("dispatch_convene_commands", backend, logger.surface_error),
		"dispatch_force_end_commands": LoopSupervisor("dispatch_force_end_commands", backend, logger.surface_error),
		"dispatch_spawn_commands": LoopSupervisor("dispatch_spawn_commands", backend, logger.surface_error),
		"dispatch_away_mode_commands": LoopSupervisor("dispatch_away_mode_commands", backend, logger.surface_error),
		"dispatch_status_request_commands": LoopSupervisor("dispatch_status_request_commands", backend, logger.surface_error),
		"dispatch_session_sweep": LoopSupervisor("dispatch_session_sweep", backend, logger.surface_error),
		"dispatch_conversation_sweep": LoopSupervisor("dispatch_conversation_sweep", backend, logger.surface_error),
		"dispatch_presence": LoopSupervisor("dispatch_presence", backend, logger.surface_error),
	}
	mcp = _build_fastmcp(handlers, config.host)

	app = mcp.streamable_http_app()

	async def healthz(request: Request):
		listeners = []
		listener_health_fn = getattr(backend, "listener_health", None)
		if callable(listener_health_fn):
			try:
				listeners = listener_health_fn()
			except Exception as exc:
				await logger.surface_error(f"healthz_listener_health_error: {exc}")
		import time as _time
		now = _time.monotonic()
		dispatch_loops = []
		for sup in loop_sups.values():
			h = sup.health()
			dispatch_loops.append({
				"name": h.name,
				"consecutive_failures": h.consecutive_failures,
				"crash_count": h.crash_count,
				"last_crash_seconds_ago": (
					(now - h.last_crash_at) if h.last_crash_at is not None else None
				),
			})
		dispatch_loops.sort(key=lambda d: d["name"])
		healthy = _compute_healthy(
			listeners,
			[sup.health().consecutive_failures for sup in loop_sups.values()],
		)
		return JSONResponse({
			"pending": {
				"count": registry.pending_count,
				"parked": registry.parked_count,
				"oldest_pending_age_seconds": registry.oldest_pending_age_seconds,
				"total_answered": registry.total_answered,
			},
			"healthy": healthy,
			"listeners": listeners,
			"dispatch_loops": dispatch_loops,
			"service": service,
			"mod": session_registry.mod_health(),
			"pr_bridge": pr_inbox.health(),
			"push": backend.push_health(),
		})

	claude_status_service = ClaudeStatusService(publish=backend.write_widget_status)
	app.add_route("/healthz", healthz, methods=["GET"])
	app.add_route("/widget-status", _build_widget_status_route(claude_status_service), methods=["GET", "POST"])
	app.add_route("/away-mode", _build_away_mode_route(registry, backend, logger), methods=["GET", "POST"])
	app.add_route(
		"/stats",
		_build_stats_route(registry, backend, loop_sups, session_registry=session_registry, quota_store=quota_store),
		methods=["GET"],
	)
	app.add_route("/document", _build_document_route(backend), methods=["GET"])
	app.add_route(
		"/pr/snapshot",
		_with_route_limit(build_pr_snapshot_route(pr_inbox, registry, backend, logger), route_limiter, "/pr/snapshot", logger),
		methods=["POST"],
	)
	app.add_route("/pr/commands", build_pr_commands_route(pr_inbox, backend, logger), methods=["GET"])
	app.add_route("/pr/commands/{id}/result", build_pr_result_route(pr_inbox, backend, logger), methods=["POST"])
	app.add_route(
		"/session_start",
		_with_route_limit(
			_build_session_start_route(session_registry, logger, registry=registry, backend=backend),
			route_limiter, "/session_start", logger,
		),
		methods=["POST"],
	)
	app.add_route(
		"/session_end",
		_with_route_limit(
			_build_session_end_route(registry, session_registry, backend, logger, approvals=approvals),
			route_limiter, "/session_end", logger,
		),
		methods=["POST"],
	)
	app.add_route("/sessions", _build_sessions_route(session_registry), methods=["GET"])
	app.add_route(
		"/sessions/{sid}/inbox",
		_build_inbox_route(
			registry, session_registry, backend=backend, logger=logger, pr_inbox=pr_inbox, held=held,
			keep_warm=lambda: config.keep_caches_warm and quota_store.week_has_room(),
		),
		methods=["GET"],
	)
	app.add_route(
		"/sessions/{sid}/seen",
		_with_route_limit(
			_build_seen_route(session_registry, logger, registry=registry, backend=backend),
			route_limiter, "/sessions/seen", logger,
		),
		methods=["POST"],
	)
	app.add_route(
		"/sessions/{sid}/succeed",
		_with_route_limit(_build_succeed_route(registry, session_registry, backend, logger, held), route_limiter, "/sessions/succeed", logger),
		methods=["POST"],
	)
	app.add_route(
		"/sessions/{sid}/stop",
		_with_route_limit(_build_stop_route(session_registry), route_limiter, "/sessions/stop", logger),
		methods=["POST"],
	)
	app.add_route(
		"/sessions/{sid}/telemetry",
		_with_route_limit(
			_build_telemetry_route(session_registry, quota_store, backend, logger, registry),
			route_limiter, "/sessions/telemetry", logger,
		),
		methods=["POST"],
	)
	app.add_route(
		"/sessions/{sid}/commands",
		_with_route_limit(
			_build_session_commands_route(session_registry, backend, logger),
			route_limiter, "/sessions/commands", logger,
		),
		methods=["POST"],
	)
	app.add_route(
		"/sessions/{sid}/last_words",
		_with_route_limit(
			_build_last_words_route(session_registry, backend, logger),
			route_limiter, "/sessions/last_words", logger,
		),
		methods=["POST"],
	)
	app.add_route(
		"/approvals",
		_with_route_limit(_build_approvals_route(approvals, stop), route_limiter, "/approvals", logger),
		methods=["POST"],
	)
	app.add_route(
		"/sessions/{sid}/approvals/settled",
		_with_route_limit(
			_build_approvals_settled_route(approvals), route_limiter, "/sessions/approvals/settled", logger,
		),
		methods=["POST"],
	)
	app.add_route(
		"/sessions/{sid}/questions",
		_with_route_limit(_build_questions_route(held_questions, stop), route_limiter, "/sessions/questions", logger),
		methods=["POST"],
	)
	app.add_route(
		"/sessions/{sid}/questions/withdraw",
		_with_route_limit(
			_build_question_withdraw_route(held_questions), route_limiter, "/sessions/questions/withdraw", logger,
		),
		methods=["POST"],
	)
	app.add_route(
		"/sessions/{sid}/notify",
		_with_route_limit(_build_notify_route(handlers, logger), route_limiter, "/sessions/notify", logger),
		methods=["POST"],
	)
	app.add_route(
		"/agent_status",
		_with_route_limit(
			_build_agent_status_route(
				handlers, session_registry, approvals=approvals, registry=registry, backend=backend, logger=logger,
			),
			route_limiter, "/agent_status", logger,
		),
		methods=["POST"],
	)
	dashboard_dir = _Path(__file__).resolve().parent.parent / "dashboard"
	app.mount("/dashboard", _CachePolicyStaticFiles(directory=str(dashboard_dir), html=True), name="dashboard")

	uv_config = uvicorn.Config(
		TokenAuthMiddleware(app, token=config.auth_token),
		host=config.host,
		port=config.port,
		log_level="info",
	)
	logging.getLogger("uvicorn.access").addFilter(DropPolledAccessLines())
	server = SwitchboardServer(uv_config, stop)

	dispatch_task = asyncio.create_task(
		dispatch_responses(registry, backend, logger, loop_sups["dispatch_responses"], session_registry=session_registry,
			approvals=approvals,
		)
	)

	combine_task = asyncio.create_task(
		dispatch_combine_commands(
			registry, backend, logger, loop_sups["dispatch_combine_commands"],
			pending_dir=_Path(config.log_path).parent,
		)
	)

	message_task = asyncio.create_task(
		dispatch_message_commands(
			registry, backend, logger, loop_sups["dispatch_message_commands"], session_registry=session_registry,
			approvals=approvals, held=held,
		)
	)

	session_control_task = asyncio.create_task(
		dispatch_session_control_commands(
			session_registry, registry.spawn_catalog, backend, logger, loop_sups["dispatch_session_control_commands"],
		)
	)

	handoff_task = asyncio.create_task(
		dispatch_handoff_commands(registry, session_registry, backend, logger, loop_sups["dispatch_handoff_commands"])
	)

	session_stop_task = asyncio.create_task(
		dispatch_session_stop_commands(session_registry, backend, logger, loop_sups["dispatch_session_stop_commands"])
	)

	pr_task = asyncio.create_task(dispatch_pr_commands(pr_inbox, backend, logger, loop_sups["dispatch_pr_commands"]))

	convene_task = asyncio.create_task(
		dispatch_convene_commands(
			registry, session_registry, backend, logger, loop_sups["dispatch_convene_commands"], spawn_handler,
		)
	)

	force_end_task = asyncio.create_task(
		dispatch_force_end_commands(registry, backend, logger, loop_sups["dispatch_force_end_commands"])
	)

	spawn_task = asyncio.create_task(
		dispatch_spawn_commands(spawn_handler, backend, logger, loop_sups["dispatch_spawn_commands"])
	)

	away_mode_task = asyncio.create_task(
		dispatch_away_mode_commands(registry, backend, logger, loop_sups["dispatch_away_mode_commands"], session_registry=session_registry)
	)

	status_request_task = asyncio.create_task(
		dispatch_status_request_commands(
			claude_status_service, backend, logger, loop_sups["dispatch_status_request_commands"],
		)
	)

	session_sweep_task = asyncio.create_task(
		dispatch_session_sweep(
			session_registry, logger, loop_sups["dispatch_session_sweep"],
			lost_after_seconds=config.session_lost_after_seconds,
			poll_lost_after_seconds=config.session_poll_lost_after_seconds,
			retention_hours=config.session_retention_hours,
			registry=registry, backend=backend,
			quota_store=quota_store,
			mod_fingerprint=lambda: mod_fingerprint(source_root.parent / "plugin" / "hooks"),
			pr_inbox=pr_inbox,
		)
	)

	conversation_sweep_task = asyncio.create_task(
		dispatch_conversation_sweep(
			registry, backend, logger, loop_sups["dispatch_conversation_sweep"],
			retention_hours=config.conversation_retention_hours,
			admin_retention_hours=config.admin_notification_retention_hours,
			idle_end_days=config.conversation_idle_end_days,
			console_log_dir=_Path(config.log_path).parent,
			console_log_days=config.console_log_retention_days,
			prune_pr_results=True,
			held=held,
		)
	)
	presence_task = asyncio.create_task(dispatch_presence(backend, loop_sups["dispatch_presence"]))

	loop = asyncio.get_running_loop()

	def _request_stop() -> None:
		server.request_stop()

	# Windows does not support add_signal_handler reliably; swallow the
	# NotImplementedError and fall back to KeyboardInterrupt in run().
	for sig_name in ("SIGINT", "SIGTERM"):
		sig = getattr(signal, sig_name, None)
		if sig is None:
			continue
		with contextlib.suppress(NotImplementedError):
			loop.add_signal_handler(sig, _request_stop)

	try:
		await server.serve()
	finally:
		dispatch_task.cancel()
		combine_task.cancel()
		message_task.cancel()
		session_control_task.cancel()
		session_stop_task.cancel()
		handoff_task.cancel()
		pr_task.cancel()
		convene_task.cancel()
		force_end_task.cancel()
		spawn_task.cancel()
		away_mode_task.cancel()
		status_request_task.cancel()
		session_sweep_task.cancel()
		conversation_sweep_task.cancel()
		presence_task.cancel()
		with contextlib.suppress(asyncio.CancelledError):
			await dispatch_task
		with contextlib.suppress(asyncio.CancelledError):
			await combine_task
		with contextlib.suppress(asyncio.CancelledError):
			await message_task
		with contextlib.suppress(asyncio.CancelledError):
			await session_control_task
		with contextlib.suppress(asyncio.CancelledError):
			await session_stop_task
		with contextlib.suppress(asyncio.CancelledError):
			await handoff_task
		with contextlib.suppress(asyncio.CancelledError):
			await convene_task
		with contextlib.suppress(asyncio.CancelledError):
			await force_end_task
		with contextlib.suppress(asyncio.CancelledError):
			await spawn_task
		with contextlib.suppress(asyncio.CancelledError):
			await away_mode_task
		with contextlib.suppress(asyncio.CancelledError):
			await status_request_task
		with contextlib.suppress(asyncio.CancelledError):
			await session_sweep_task
		with contextlib.suppress(asyncio.CancelledError):
			await conversation_sweep_task
		with contextlib.suppress(asyncio.CancelledError):
			await presence_task
		# Held questions are cancelled only under the stop flag, which leaves them
		# for hydration to park. serve() can end without a stop signal.
		stop.raise_()
		await held_questions.aclose()
		# Flush outstanding fire-and-forget background writes (member removals,
		# answer-history writes, pending-question cleanups, etc.) before the loop
		# closes, so a clean shutdown doesn't drop them. Bounded so a stuck write
		# can't hang shutdown.
		from server.gateway.bg_tasks import drain_bg_tasks
		await drain_bg_tasks(timeout=5.0)
		await backend.aclose()


def run() -> None:
	config = load_config()
	try:
		asyncio.run(_run(config))
	except KeyboardInterrupt:
		pass


if __name__ == "__main__":
	run()
