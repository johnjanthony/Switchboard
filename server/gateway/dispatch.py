from __future__ import annotations

import asyncio
import json
import time
from datetime import datetime, timezone
from server.console_logs import prune_rotated_logs
from server.registry import Registry
from server.logging_jsonl import JsonlLogger
from server.messenger import (
	MessageWriter,
	ResponsePoller,
	ConversationStore,
)
from server.gateway.bg_tasks import _spawn_bg
from server.gateway.handlers import TIMEOUT_SENTINEL
from server.gateway.parked import finish_parked_resolve
from server.gateway.pending_lifecycle import park_pending, terminate_pending
from server.firebase_supervisor import LoopSupervisor
from server.session_registry import STOP_FRESH_SECONDS
from server.command_freshness import COMMAND_TTL_SECONDS, command_age_seconds

class _DispatchResponsesBackend(ResponsePoller, MessageWriter, ConversationStore):
	"""Backend surface used by dispatch_responses."""


def write_answer_row(backend, logger, conversation_id: str, text: str, attached: str | None) -> asyncio.Task:
	"""Add John's answer to the history as a message of its own, so it shows up
	in-line in the app. attached_to_msg_id links it back to the question; the
	client uses it to splice the reply under its question and to derive the
	question's RESPONDED badge."""
	from server.gateway.handlers import _append_session_log

	async def _write():
		try:
			await backend.write_conversation_message(conversation_id, "John", "human", text, attached_to_msg_id=attached)
			await logger.notify_sent(conversation_id, f"Reply: {text}")
			await _append_session_log(logger.log_path, conversation_id, "←", text, logger)
		except Exception as exc:
			await logger.surface_error(f"history_write_failed: {exc}")
	return _spawn_bg(_write(), label=f"history_write:{conversation_id}")


async def resolve_open_question(
	registry, backend, logger, session_registry, conversation_id: str, request_id: str, text: str,
	*, shown: str | None = None, slot: str | None = None, wait_for_row: bool = False,
) -> bool:
	"""Answer an open question, live, parked or background. False if there is
	none under request_id. shown is what the conversation shows as John's words
	when the agent is told more than that. wait_for_row returns only once that
	is written, so that what he said next cannot land above it."""
	record = registry.find_by_request_id(conversation_id, request_id)
	if registry.resolve(conversation_id, request_id, text) is None or record is None:
		return False
	# Drop the response slot now that resolution is committed. Done here
	# (rather than only in handlers.ask_human's success path) so the cleanup
	# runs even when the agent coroutine dies between future-resolve and
	# post-resolve bookkeeping - common with MCP streamable-HTTP transport,
	# whose disconnect propagation is not reliable.
	if slot:
		_spawn_bg(backend.delete_response_slot(slot), label=f"response_slot_cleanup:{slot}")
	row = write_answer_row(backend, logger, conversation_id, text if shown is None else shown, record.msg_id)
	if record.future is None:
		if record.background:
			from server.inbound import deliver_background_answer
			await deliver_background_answer(registry, backend, session_registry, logger, record, text)
		else:
			await finish_parked_resolve(registry, backend, session_registry, logger, record, text)
	if wait_for_row:
		await row
	return True


async def dispatch_responses(
	registry: Registry,
	backend: _DispatchResponsesBackend,
	logger: JsonlLogger,
	supervisor: LoopSupervisor,
	session_registry=None,
	approvals=None,
) -> None:
	while True:
		try:
			async for response in backend.poll_responses():
				supervisor.record_success()
				try:
					conversation_id = response.correlation if isinstance(response.correlation, str) else None
					# An answer to an approval card decides that approval; the
					# ask path below never sees it.
					if conversation_id and response.request_id and approvals is not None \
							and approvals.owns(conversation_id, response.request_id):
						await approvals.answer(conversation_id, response.request_id, response.text, response.slot)
						continue
					if conversation_id and response.request_id:
						if not await resolve_open_question(
							registry, backend, logger, session_registry, conversation_id, response.request_id, response.text,
							slot=response.slot,
						):
							# No live pending for this correlation. Distinguish a
							# benign replay of an answer we already delivered/ended
							# (the answers-listener reconnect snapshot can re-enqueue
							# an answer whose fire-and-forget slot delete had not yet
							# committed) from a genuinely unknown correlation. Only
							# the latter gets the phone-visible "reply withdrawn"
							# notice; firing it for a delivered reply is a false,
							# alarming message (M3). Either way the orphan slot is
							# dropped so it cannot re-fire on the next restart.
							if registry.was_recently_resolved(conversation_id, response.request_id):
								await logger.info(
									f"replayed_answer_ignored: conversation_id={conversation_id} request_id={response.request_id}"
								)
							else:
								await logger.surface_error(f"unknown_correlation: conversation_id={conversation_id} request_id={response.request_id}")
								try:
									await backend.send_stale_reply_notice(conversation_id, response.sender or "unknown")
								except Exception as exc:
									await logger.surface_error(f"stale_reply_notice_failed: {exc}")
							if response.slot:
								try:
									await backend.delete_response_slot(response.slot)
								except Exception as exc:
									await logger.surface_error(
										f"delete_stale_response_failed: slot={response.slot} {exc}"
									)
					else:
						await logger.surface_error(f"legacy_correlation_dropped: {response.correlation}")
				except asyncio.CancelledError:
					raise
				except Exception as exc:
					await logger.surface_error(
						f"dispatch_iteration_error: {exc}",
						correlation=str(response.correlation),
					)
		except asyncio.CancelledError:
			raise
		except Exception as exc:
			await supervisor.record_crash(exc)

async def handle_force_end(
	registry, conversation_id: str, backend=None, logger=None, reason_text: str | None = None,
) -> None:
	"""Force-end a conversation: resolve all waiters with sentinel, clear members,
	apply session-fallback for each session.

	Idempotent: if conversation is already Ended or doesn't exist, returns cleanly.

	backend: optional ConversationStore — if provided, Firebase writes are issued
	for member removal, state change, and a force-end system message.
	reason_text: replaces the default force-end message text.
	"""
	import time as _time
	from datetime import datetime, timezone
	from server.session_fallback import apply_fallback
	from server.member_lifecycle import LOST_REASON

	conv = registry.conversations.get(conversation_id)
	if not conv or conv.state == "ended":
		return  # idempotent

	async with conv.lock:
		# Resolve every queued future with the __CONVERSATION_ENDED__ sentinel
		while conv.wait_queue:
			entry = conv.wait_queue.popleft()
			future = entry["future"]
			if not future.done():
				future.set_result("__CONVERSATION_ENDED__\n(force-ended)")

		# Collect session_ids for fallback (before clearing members).
		# Both alive and dormant member sessions go through apply_fallback so
		# their home-pointer state stays consistent with the conv's lifecycle.
		# apply_fallback detects dormant sessions internally - a cleared binding,
		# or a roster record that is lost, ended or missing - and performs
		# cleanup-only: it clears the home pointer if it referenced this
		# (now-Ended) conversation, without creating a new conversation or
		# trying to unbind again. A session bound to another conversation is
		# skipped by the loop below and keeps that binding.
		session_ids = list(conv.members_active.keys())
		# Also sweep sessions BOUND to this conversation without a member yet -
		# the fresh-spawn window (REV-103). Force-end must not leave them bound
		# to an Ended conversation with no fallback applied (T-145 territory).
		session_ids.extend(
			sid for sid, cid in registry.session_to_conversation_id.items()
			if cid == conversation_id and sid not in conv.members_active
		)

		# Collect member senders for Firebase removal
		member_senders = [m.sender for m in conv.members_active.values()]

		for member in conv.members_active.values():
			sid = member.cli_session_id
			still_lost_elsewhere = any(
				other.id != conversation_id and other.state == "active"
				and (m := other.members_active.get(sid)) is not None
				and not m.alive and m.session_end_reason == LOST_REASON
				for other in registry.conversations.values()
			)
			if not still_lost_elsewhere:
				registry.lost_dormant.discard(sid)
		# Clear active membership
		conv.members_active.clear()

		# Mark Ended
		conv.state = "ended"
		conv.ended_at = _time.time()

		if backend is not None:
			now_iso = datetime.now(timezone.utc).isoformat()
			force_end_msg = {
				"seq": len(conv.messages),
				"sender": "<system>",
				"type": "system",
				"text": reason_text or "Conversation force-ended.",
				"timestamp": now_iso,
			}
			conv.messages.append(force_end_msg)
			for sender in member_senders:
				_spawn_bg(
					backend.remove_conversation_member(conversation_id, sender),
					label=f"fb_remove_member:{conversation_id}:{sender}",
				)
			_spawn_bg(
				backend.set_conversation_state(conversation_id, "ended", ended_at=conv.ended_at),
				label=f"fb_set_state:{conversation_id}:ended",
			)
			_spawn_bg(
				backend.write_conversation_message(conversation_id, force_end_msg),
				label=f"fb_write_force_end_msg:{conversation_id}",
			)

	# Terminally end every pending ask_human for this conversation (H02) with
	# the __CONVERSATION_ENDED__ sentinel. Resolving (not cancelling) hands the
	# agent a semantic value so it stops instead of retrying a transport error
	# (T-145 - rationale in pending_lifecycle). terminate_pending marks each
	# question cancelled in Firebase (clearing the phone's pending list) and
	# feeds the benign-replay memory; the pending-mirror fires the badge decrement.
	for record in registry.pending_for_conversation(conversation_id):
		await terminate_pending(
			registry, backend, logger, record,
			resolve_text="__CONVERSATION_ENDED__\n(force-ended)",
			remember_resolved=True,
		)

	# Apply session-fallback for each member's session (alive AND dormant).
	# apply_fallback dispatches internally based on binding state.
	for sid in session_ids:
		bound_to = registry.session_to_conversation_id.get(sid)
		if bound_to is None or bound_to == conversation_id:
			apply_fallback(registry, sid, backend=backend)
			continue
		# Bound to another conversation: leave that binding alone and only drop
		# a home pointer that names the conversation that just ended.
		if registry.session_home_conversation_id.get(sid) == conversation_id:
			registry.session_home_conversation_id.pop(sid, None)
			if backend is not None:
				_spawn_bg(
					backend.set_session_home(sid, None),
					label=f"fb_clear_session_home:{sid}",
				)


async def _report_command_failure(backend, logger, supervisor, exc, *, kind: str, notice: str) -> None:
	"""Shared failure path for the four listener-driven command dispatchers
	(REV-105/DT-6): JSONL audit line, phone notice, supervisor crash record.
	The caller re-raises afterwards so the firebase-side wrapper skips the
	command delete (at-least-once replay) and _on_task_done logs the task."""
	await logger.surface_error(f"{kind}_command_failed: {exc!r}")
	if hasattr(backend, "send_text"):
		try:
			await backend.send_text(notice)
		except Exception as notice_exc:
			await logger.surface_error(f"{kind}_failure_notice_failed: {notice_exc!r}")
	await supervisor.record_crash(exc)


async def dispatch_combine_commands(registry, backend, logger, supervisor, pending_dir=None):
	"""Watch /combine_commands for new entries; route to _perform_combine.

	combine command shape:
	{
		"source_conversation_id": "<conv-id>",
		"target_conversation_id": "<conv-id>",
		"issued_at": "<ISO-8601>",
	}

	The Firebase listener stubs on the backend (start_combine_command_listener) are
	pass-through no-ops until Task 31's full listener implementation is wired. The
	dispatcher is fully functional once the backend method is implemented.
	pending_dir: pathlib.Path for spawn-pending files, or None (skips dormant relaunch).
	"""
	from server.conversation_ops import _perform_combine as _conv_perform_combine

	async def _handle(cmd: dict, ack=None):
		try:
			source_id = cmd.get("source_conversation_id")
			target_id = cmd.get("target_conversation_id")
			if not source_id or not target_id:
				await logger.surface_error(f"combine_command_missing_ids: {cmd}")
				supervisor.record_success()
				return
			result = await _conv_perform_combine(registry, source_id, target_id, logger, pending_dir=pending_dir, backend=backend)
			await logger.info(f"combine_command_handled: {result}")
		except asyncio.CancelledError:
			raise
		except Exception as exc:
			await _report_command_failure(
				backend, logger, supervisor, exc,
				kind="combine",
				notice=f"Combine failed: {exc}. The command stays queued and replays on the next service restart; check logs.",
			)
			raise
		else:
			supervisor.record_success()

	if hasattr(backend, "start_combine_command_listener"):
		await backend.start_combine_command_listener(_handle)
	else:
		await logger.info("combine_command_listener not wired (backend missing method)")


async def dispatch_message_commands(registry, backend, logger, supervisor, session_registry=None, approvals=None, held=None):
	"""Watch /message_commands for free-form phone/Operator messages, and for
	John's replies to notifications (via "notification"), which go to one agent
	and leave a receipt (server/notification_replies.py).

	command shape: {"conversation_id": "<conv-id>", "text": "...", "issued_at": "<ISO-8601>"}
	Freshness gating, delete-after-handler, and at-least-once redelivery dedup
	all come from the shared _start_command_listener."""
	from server.inbound import deliver_human_message
	from server.notification_replies import handle_notification_reply
	reply_locks: dict[str, asyncio.Lock] = {}

	async def _handle(cmd: dict, command_id: str | None = None, ack=None):
		try:
			if cmd.get("via") == "notification":
				to = cmd.get("reply_to")
				in_order = cmd.get("conversation_id") or (to.get("session_id") if isinstance(to, dict) else None)
				async with reply_locks.setdefault(str(in_order), asyncio.Lock()):
					await handle_notification_reply(
						cmd, command_id, registry=registry, backend=backend, session_registry=session_registry,
						approvals=approvals, held=held, logger=logger,
					)
				supervisor.record_success()
				return
			conversation_id = cmd.get("conversation_id")
			text = cmd.get("text")
			if not conversation_id or not isinstance(text, str) or not text.strip():
				await logger.surface_error(f"message_command_invalid: {cmd}")
				supervisor.record_success()
				return
			result = await deliver_human_message(
				registry, backend, session_registry, logger, conversation_id, text.strip(),
				command_id=command_id,
			)
			if not result.get("delivered") and hasattr(backend, "send_text"):
				await backend.send_text("Message not delivered: that conversation is no longer active.")
			await logger.info(f"message_command_handled: conversation_id={conversation_id} result={result}")
		except asyncio.CancelledError:
			raise
		except Exception as exc:
			await _report_command_failure(
				backend, logger, supervisor, exc,
				kind="message",
				notice=f"Message delivery failed: {exc}. The command stays queued and replays on the next service restart; check logs.",
			)
			raise
		else:
			supervisor.record_success()

	if hasattr(backend, "start_message_command_listener"):
		await backend.start_message_command_listener(_handle)
	else:
		await logger.info("message_command_listener not wired (backend missing method)")


async def dispatch_session_control_commands(session_registry, catalog, backend, logger, supervisor):
	"""Watch /session_control_commands for the phone's model and effort picks.

	command shape: {"session_id", "model"?, "effort"?, "issued_at"}; an absent
	model or effort means the session's own. A refused pick is told to the phone.
	An accepted one waits on the session record for its next inbox poll."""
	from server.session_control import refusal

	async def _handle(cmd: dict):
		try:
			sid, model, effort = cmd.get("session_id"), cmd.get("model") or None, cmd.get("effort") or None
			if not isinstance(sid, str) or not sid:
				await logger.surface_error(f"session_control_command_invalid: {cmd}")
				supervisor.record_success()
				return
			reason = refusal(session_registry, catalog, sid, model, effort)
			if reason is not None:
				await logger.info(f"session_control_refused: session={sid} model={model} effort={effort} reason={reason}")
				await backend.send_text(reason)
			else:
				request_id = session_registry.request_control(sid, model, effort)
				await logger.info(f"session_control_requested: session={sid} id={request_id} model={model} effort={effort}")
		except asyncio.CancelledError:
			raise
		except Exception as exc:
			await _report_command_failure(
				backend, logger, supervisor, exc,
				kind="session_control",
				notice=f"Model or effort change failed: {exc}. The command stays queued and replays on the next service restart; check logs.",
			)
			raise
		else:
			supervisor.record_success()

	await backend.start_session_control_command_listener(_handle)


async def dispatch_session_stop_commands(session_registry, backend, logger, supervisor):
	"""Watch /stop_commands for a Stop pressed on the phone or Operator.

	command shape: {"session_id", "issued_at"}. An accepted stop waits in memory
	for the session's next inbox poll; a refused one is told to the phone."""
	from server.session_control import stop_refusal

	async def _handle(cmd: dict):
		try:
			sid = cmd.get("session_id")
			if not isinstance(sid, str) or not sid:
				await logger.surface_error(f"session_stop_command_invalid: {cmd}")
				supervisor.record_success()
				return
			reason = stop_refusal(session_registry, sid, command_age_seconds(cmd.get("issued_at")))
			if reason is not None:
				await logger.info(f"session_stop_refused: session={sid} reason={reason}")
				await backend.send_text(reason)
			else:
				session_registry.request_stop(sid)
				await logger.info(f"session_stop_requested: session={sid}")
		except asyncio.CancelledError:
			raise
		except Exception as exc:
			await _report_command_failure(
				backend, logger, supervisor, exc,
				kind="session_stop",
				notice=f"Stop failed: {exc}. Press Stop again; check logs.",
			)
			raise
		else:
			supervisor.record_success()

	await backend.start_session_stop_command_listener(_handle)


async def dispatch_pr_commands(pr_inbox, backend, logger, supervisor):
	"""Watch /pr_commands for what the phone's pull request and usage screens
	ask of the PR bridge.

	command shape: {"action", "args" (a JSON object as text), "issued_at"}, or
	{"action": "refresh" or "auto_refresh", "issued_at"}. It waits in memory for the bridge's next
	poll; what cannot go there is said on the phone, under the entry's id."""
	from server.pr_inbox import ACTIONS, REFRESHES, tell_result

	async def _handle(cmd: dict, command_id: str):
		action = cmd.get("action")
		if action in REFRESHES:
			pr_inbox.push_refresh(action)
			supervisor.record_success()
			return
		try:
			args = json.loads(cmd.get("args"))
		except (TypeError, ValueError):
			args = None
		if action not in ACTIONS or not isinstance(args, dict):
			await logger.surface_error(f"pr_command_unknown: id={command_id} action={action!r}")
			await tell_result(backend, logger, command_id, "failed", "Your PC could not read what the phone asked for, so nothing was done.")
		elif (why := pr_inbox.refusal(action, cmd.get("issued_at"))) is not None:
			await tell_result(backend, logger, command_id, "refused", why)
		else:
			await logger.info(f"pr_command: id={command_id} action={action} key={args.get('key')}")
			pr_inbox.push_command(command_id, action, args, cmd.get("issued_at"))
		supervisor.record_success()

	await backend.start_pr_command_listener(_handle)


async def dispatch_handoff_commands(registry, session_registry, backend, logger, supervisor):
	"""Watch /handoff_commands for Hand off pressed on the phone or Operator.

	command shape: {"session_id", "issued_at"}. The request goes to that one
	session's agent, never to the others in its conversation."""
	from server.handoff import REQUEST_TEXT, refusal
	from server.inbound import deliver_to_session

	async def _handle(cmd: dict):
		try:
			sid = cmd.get("session_id")
			if not isinstance(sid, str) or not sid:
				await logger.surface_error(f"handoff_command_invalid: {cmd}")
				supervisor.record_success()
				return
			reason = refusal(session_registry, sid)
			if reason is not None:
				await logger.info(f"handoff_refused: session={sid} reason={reason}")
				await backend.send_text(reason)
			elif session_registry.get(sid).handoff_requested_at is not None:
				await backend.send_text("That session is already handing off.")
			else:
				conversation_id = registry.session_to_conversation_id.get(sid)
				conv = registry.conversations.get(conversation_id)
				member = conv.members_active.get(sid) if conv is not None else None
				if member is not None:
					await backend.write_conversation_message(
						conversation_id, "John", "human", f"Hand off {member.sender} to a fresh session.", suppress_push=True,
					)
				session_registry.request_handoff(sid)
				rung = await deliver_to_session(registry, backend, session_registry, logger, conversation_id, sid, REQUEST_TEXT)
				await logger.info(f"handoff_requested: session={sid} rung={rung}")
		except asyncio.CancelledError:
			raise
		except Exception as exc:
			await _report_command_failure(
				backend, logger, supervisor, exc,
				kind="handoff",
				notice=f"Handoff failed: {exc}. The command stays queued and replays on the next service restart; check logs.",
			)
			raise
		else:
			supervisor.record_success()

	await backend.start_handoff_command_listener(_handle)


async def dispatch_convene_commands(registry, session_registry, backend, logger, supervisor, spawn_handler=None):
	"""Watch /convene_commands for phone/Operator convene requests.

	Command shape: {session_ids: [...], target: "new" | "<conv-id>", title, issued_at}.
	The listener deletes entries after successful dispatch (a failed handler leaves
	the entry to replay on the next restart), so outcomes are recorded in the
	target conversation's intro message; an all-skipped convene additionally
	notifies the phone so a no-op tap is never silent."""
	from server.conversation_ops import _perform_convene

	async def _handle(cmd: dict, ack=None):
		try:
			if not isinstance(cmd.get("session_ids"), list) or not cmd.get("session_ids"):
				await logger.surface_error(f"convene_command_missing_sessions: {cmd}")
				supervisor.record_success()
				return
			result = await _perform_convene(registry, session_registry, cmd, logger, backend=backend, spawn_handler=spawn_handler)
			if not result["convened"] and not result.get("resuming") and result["skipped"] and hasattr(backend, "send_text"):
				reasons = "; ".join(f"{s['session_id'][:8]}: {s['reason']}" for s in result["skipped"])
				try:
					await backend.send_text(f"Convene did nothing - every selected session was skipped ({reasons}).")
				except Exception as exc:
					await logger.surface_error(f"convene_noop_notice_failed: {exc}")
			await logger.info(f"convene_command_handled: {result}")
		except asyncio.CancelledError:
			raise
		except Exception as exc:
			await _report_command_failure(
				backend, logger, supervisor, exc,
				kind="convene",
				notice=f"Convene failed: {exc}. The command stays queued and replays on the next service restart; check logs.",
			)
			raise
		else:
			supervisor.record_success()

	if hasattr(backend, "start_convene_command_listener"):
		await backend.start_convene_command_listener(_handle)
	else:
		await logger.info("convene_command_listener not wired (backend missing method)")


async def dispatch_force_end_commands(registry, backend, logger, supervisor):
	"""Watch Firebase /force_end_commands/ for force-end requests.
	On each command, call handle_force_end(registry, conversation_id).

	The Firebase listener stub on the backend (start_force_end_command_listener) is a
	pass-through no-op until the full listener implementation is wired.
	"""
	async def _handle(cmd: dict, ack=None):
		try:
			conv_id = cmd.get("conversation_id")
			if not conv_id:
				await logger.surface_error(f"force_end_command_missing_id: {cmd}")
				supervisor.record_success()
				return
			await handle_force_end(registry, conv_id, backend=backend, logger=logger)
			await logger.info(f"force_end_command_handled: conv_id={conv_id}")
		except asyncio.CancelledError:
			raise
		except Exception as exc:
			await _report_command_failure(
				backend, logger, supervisor, exc,
				kind="force_end",
				notice=f"End conversation failed for {cmd.get('conversation_id')}: {exc}. The command stays queued and replays on the next service restart.",
			)
			raise
		else:
			supervisor.record_success()

	if hasattr(backend, "start_force_end_command_listener"):
		await backend.start_force_end_command_listener(_handle)
	else:
		await logger.info("force_end_command_listener not wired (backend missing method)")


async def dispatch_spawn_commands(spawn_handler, backend, logger, supervisor):
	"""Watch /spawn_commands for new entries; route on cmd['type'].

	Dispatches 'fresh' and 'resume' spawn commands to SpawnHandler.
	The Firebase listener stub on the backend (start_spawn_command_listener) is a
	pass-through no-op until the full listener implementation is wired.
	"""

	async def _handle(cmd: dict, ack=None):
		try:
			cmd_type = cmd.get("type")
			if cmd_type == "fresh":
				await spawn_handler.handle_fresh(cmd)
			elif cmd_type == "resume":
				await spawn_handler.handle_resume(cmd)
			elif cmd_type == "resume_session":
				await spawn_handler.handle_resume_session(cmd)
			else:
				await logger.surface_error(f"spawn_command_unknown_type: {cmd_type}")
				supervisor.record_success()
				return
			await logger.info(f"spawn_command_handled: type={cmd_type}")
		except asyncio.CancelledError:
			raise
		except Exception as exc:
			await _report_command_failure(
				backend, logger, supervisor, exc,
				kind="spawn",
				notice=f"Spawn ({cmd.get('type')}) crashed: {exc}. The command was consumed (at-most-once) - re-issue from the phone if nothing launched.",
			)
			raise
		else:
			supervisor.record_success()

	if hasattr(backend, "start_spawn_command_listener"):
		await backend.start_spawn_command_listener(_handle)
	else:
		await logger.info("spawn_command_listener not wired (backend missing method)")


async def dispatch_away_mode_commands(registry, backend, logger, supervisor, session_registry=None):
	"""Watch /away_mode_commands for phone-initiated away mode toggles.

	Command shapes (Android-emitted via MainViewModel):
	- {type: "enter_global", issued_at: "<ISO>"}
	- {type: "exit_global", issued_at: "<ISO>", decision?: "send_default"|"skip"|"cancel", default_text?: "<text>"}

	enter_global flips global_away_mode True.
	exit_global applies the decision via _apply_bulk_respond_decision and flips False only when the decision commits (send_default with non-blank text, skip, or no-decision with no pendings).
	"""
	from server.gateway.bulk_respond import _apply_bulk_respond_decision, clear_unread_after_exit

	while True:
		try:
			async for cmd in backend.poll_away_mode_commands():
				supervisor.record_success()
				try:
					cmd_type = cmd.get("type")
					# Belt-and-braces over P1-5's startup clear (decided
					# 2026-06-11): a stale toggle that survived a
					# crash-before-delete replay must not flip away mode
					# minutes or hours later. Dropped loudly, never silently.
					age = command_age_seconds(cmd.get("issued_at"))
					if age is not None and age > COMMAND_TTL_SECONDS:
						await logger.surface_error(
							f"away_mode_command_stale_dropped: type={cmd_type} issued_at={cmd.get('issued_at')}"
						)
						try:
							await backend.send_text(
								f"Dropped stale away-mode command ({cmd_type}) from {cmd.get('issued_at')}: "
								f"older than {COMMAND_TTL_SECONDS // 60} minutes. Re-send it if still wanted.",
								push=False,
							)
						except Exception as exc:
							await logger.surface_error(f"stale_away_notice_failed: {exc}")
						continue
					if cmd_type == "enter_global":
						registry.global_away_mode = True
						try:
							await backend.set_global_away_mode(True)
						except Exception as exc:
							await logger.surface_error(f"away_mode_enter_persist_failed: {exc}")
						await logger.info("away_mode_enter_global")

					elif cmd_type == "exit_global":
						decision = cmd.get("decision")
						default_text = cmd.get("default_text") or ""
						# Legacy payloads sent only default_text; map them onto
						# the decision contract so the field is authoritative
						# without breaking older app builds (M07).
						if decision is None and default_text:
							decision = "send_default"
						# Flip the in-memory flag BEFORE the drain's await points
						# (REV-002, parity with set_away_mode in handlers.py): the
						# drain snapshots the pending set at entry, so an ask_human
						# that passed the away gate but is still suspended in its
						# question write would otherwise register a pending the
						# snapshot never covers, with away mode already off -
						# stranded until the 24h timeout. Flipping first routes it
						# to the at-desk redirect (or ask_human's post-add
						# re-check) instead. Restored below if the decision does
						# not commit; the cancel path is await-free inside the
						# drain, so its flip-and-restore is unobservable.
						was_away = registry.global_away_mode
						registry.global_away_mode = False
						commit = False
						try:
							commit = await _apply_bulk_respond_decision(
								registry, backend, logger,
								decision=decision,
								default_text=default_text,
								session_registry=session_registry,
							)
						except Exception as exc:
							await logger.surface_error(f"bulk_respond_failed: {exc}")
						if commit:
							try:
								await backend.set_global_away_mode(False)
							except Exception as exc:
								await logger.surface_error(f"away_mode_exit_persist_failed: {exc}")
							else:
								_spawn_bg(clear_unread_after_exit(backend, logger), label="fb_clear_unread_counts")
						else:
							registry.global_away_mode = was_away
						await logger.info(
							f"away_mode_exit_global decision={decision!r} committed={commit}"
						)

					else:
						await logger.surface_error(f"away_mode_command_unknown_type: {cmd_type}")

				except asyncio.CancelledError:
					raise
				except Exception as exc:
					await logger.surface_error(f"away_mode_command_iteration_error: {exc}")

		except asyncio.CancelledError:
			raise
		except Exception as exc:
			await supervisor.record_crash(exc)


async def dispatch_status_request_commands(service, backend, logger, supervisor):
	"""Watch /widget-status_request for phone-initiated status checks.

	Command shape (Android-emitted):
	  {type: "check"|"stop", issued_at: "<ISO>"}           - legacy
	  {type: "check_all"|"stop_all", issued_at: "<ISO>"}   - what the phone sends

	check/check_all -> the Claude service's .check(); stop/stop_all -> its .stop().
	The service publishes widget/status; the phone reads back.
	Stale commands are dropped with a log line - a status check is transient and
	idempotent, so no phone-visible notice is warranted (unlike away-mode toggles)."""
	while True:
		try:
			async for cmd in backend.poll_status_request_commands():
				supervisor.record_success()
				try:
					cmd_type = cmd.get("type")
					age = command_age_seconds(cmd.get("issued_at"))
					if age is not None and age > COMMAND_TTL_SECONDS:
						await logger.surface_error(
							f"status_request_command_stale_dropped: type={cmd_type} issued_at={cmd.get('issued_at')}"
						)
						continue
					if cmd_type == "check":
						await service.check()
						await logger.info("status_request_check")
					elif cmd_type == "stop":
						await service.stop()
						await logger.info("status_request_stop")
					elif cmd_type == "check_all":
						await service.check()
						await logger.info("status_request_check_all")
					elif cmd_type == "stop_all":
						await service.stop()
						await logger.info("status_request_stop_all")
					else:
						await logger.surface_error(f"status_request_command_unknown_type: {cmd_type}")
				except asyncio.CancelledError:
					raise
				except Exception as exc:
					await logger.surface_error(f"status_request_command_iteration_error: {exc}")
		except asyncio.CancelledError:
			raise
		except Exception as exc:
			await supervisor.record_crash(exc)


# dispatch_inject_queue was retired when Android dropped inject_queue writes.
# The legacy CollabSession BYO flow that consumed these no longer exists.
# registry.get_session() was deleted with that cleanup. The inject-listener
# trait, its firebase implementation, and the associated backend-contract
# surface were all removed in Fix Pack 3.


async def _parked_sweep_once(registry, backend, logger, *, max_age_hours, now=None):
	"""Cancel parked pendings whose ask is older than the retention horizon
	(T-001 lifetimes). The phone bubble greys out exactly as the old startup
	sweep made it - just 72h later, and only for questions nobody answered."""
	from datetime import datetime, timezone
	now_dt = now if now is not None else datetime.now(timezone.utc)
	expired = registry.expired_parked(now_dt, max_age_hours * 3600)
	for record in expired:
		await terminate_pending(registry, backend, logger, record, resolve_text=TIMEOUT_SENTINEL)
		await logger.info(
			f"parked_pending_expired: conversation_id={record.conversation_id} request_id={record.request_id}"
		)
	return len(expired)


async def _reoffer_session_titles(session_registry, registry, backend, logger) -> None:
	"""Offer every live session's title to its conversation each sweep tick, so
	a session that joins a conversation after its title arrived still gets the
	title adopted. sync_session_titles writes only on a change. A failed write
	is logged, never a sweep crash."""
	from server.conversation_ops import sync_session_titles
	from server.session_registry import TERMINAL_STATES
	names = {
		rec.cli_session_id: {"name": rec.name}
		for rec in session_registry.snapshot()
		if rec.name and rec.state not in TERMINAL_STATES
	}
	if not names:
		return
	try:
		await sync_session_titles(registry, backend, names)
	except Exception as exc:
		if logger is not None:
			await logger.surface_error(f"session_title_reoffer_error: {exc}")


async def _park_lost_sessions_asks(registry, session_registry, logger) -> None:
	"""Park each live blocking ask whose session the sweep judges lost by its
	poll: the session stopped polling (killed, or out of reach), so a reply
	sent down the live call would never arrive. A session lost by the silence
	rule never polled, so nothing proves it gone and its ask is left alone. An
	ask whose question write has not returned (msg_id still None) waits for the
	next tick: its pending_questions record is not written yet, and parking it
	now would leave nothing for a restart to re-park."""
	for pending in registry.all_pending():
		if pending.future is None or pending.background or pending.msg_id is None:
			continue
		rec = session_registry.get(pending.cli_session_id)
		if rec is not None and rec.state == "lost" and session_registry.has_polled(pending.cli_session_id):
			await park_pending(registry, logger, pending)


async def _session_sweep_once(
	session_registry, *, lost_after_seconds, poll_lost_after_seconds, retention_hours, in_grace=False,
	now_ts=None, registry=None, backend=None, logger=None, quota_store=None, mod_fingerprint=None, pr_inbox=None,
):
	"""One tick of the staleness sweep, factored out so tests can drive it
	directly instead of running the infinite loop. Also parks the live asks of
	sessions it judges lost by their poll, zeroes expired quota windows and
	re-offers session titles to their conversations. Also re-reads the repo's
	mod fingerprint, so each session's mod_stale follows plugin/hooks."""
	import time as _time
	now = now_ts if now_ts is not None else _time.time()
	live_ask_ids = live_wait_ids = None
	if registry is not None:
		live_ask_ids = {p.cli_session_id for p in registry.all_pending() if p.future is not None}
		live_wait_ids = set()
		for conv in registry.conversations.values():
			for entry in conv.wait_queue:
				member = entry.get("member")
				fut = entry.get("future")
				if member is not None and fut is not None and not fut.done():
					live_wait_ids.add(member.cli_session_id)
	if mod_fingerprint is not None:
		session_registry.set_repo_mod_fingerprint(mod_fingerprint())
	pruned = session_registry.sweep(
		now_ts=now,
		lost_after_seconds=lost_after_seconds,
		poll_lost_after_seconds=poll_lost_after_seconds,
		retention_seconds=retention_hours * 3600,
		in_grace=in_grace,
		live_ask_ids=live_ask_ids,
		live_wait_ids=live_wait_ids,
	)
	for rec in session_registry.expire_controls(now):
		if logger is not None:
			await logger.info(f"session_control_expired: session={rec.cli_session_id}")
		if backend is not None and rec.state != "ended":
			try:
				await backend.send_text(f"Model or effort not changed: {rec.name or rec.sender or 'the session'} did not pick it up within 10 minutes.")
			except Exception as exc:
				if logger is not None:
					await logger.surface_error(f"session_control_notice_error: {exc}")
	for rec in session_registry.expire_handoffs(now):
		if registry is not None:
			registry.handoffs.pop(rec.cli_session_id, None)
		if logger is not None:
			await logger.info(f"handoff_expired: session={rec.cli_session_id}")
		if backend is not None:
			try:
				await backend.send_text(f"{rec.name or rec.sender or 'A session'} was not handed off within 30 minutes. It is still the same session.")
			except Exception as exc:
				if logger is not None:
					await logger.surface_error(f"handoff_notice_error: {exc}")
	for rec in session_registry.expire_stops():
		if logger is not None:
			await logger.info(f"session_stop_expired: session={rec.cli_session_id}")
		if backend is not None:
			try:
				await backend.send_text(f"Not stopped: {rec.name or rec.sender or 'the session'} did not pick up the stop within {STOP_FRESH_SECONDS:.0f} seconds.")
			except Exception as exc:
				if logger is not None:
					await logger.surface_error(f"session_stop_notice_error: {exc}")
	if registry is not None:
		await _park_lost_sessions_asks(registry, session_registry, logger)
		if not in_grace:
			from server.member_lifecycle import sweep_lost_members
			await sweep_lost_members(
				registry, session_registry, backend, logger,
				poll_lost_after_seconds=poll_lost_after_seconds, lost_after_seconds=lost_after_seconds,
			)
	if quota_store is not None and backend is not None and quota_store.expire(now):
		try:
			await backend.write_quota(quota_store.snapshot())
		except Exception as exc:
			if logger is not None:
				await logger.surface_error(f"quota_write_error: {exc}")
	if pr_inbox is not None and backend is not None:
		try:
			await pr_inbox.mirror_alive(backend)
		except Exception as exc:
			if logger is not None:
				await logger.surface_error(f"pr_bridge_alive_write_error: {exc}")
	if registry is not None and backend is not None:
		await _reoffer_session_titles(session_registry, registry, backend, logger)
	return pruned


async def dispatch_session_sweep(
	session_registry, logger, supervisor, *,
	lost_after_seconds, poll_lost_after_seconds, retention_hours, interval: float = 60.0,
	grace_seconds: float | None = None, registry=None, backend=None, quota_store=None, mod_fingerprint=None, pr_inbox=None,
):
	"""Periodic staleness judge for the session roster. Pure rules live in
	SessionRegistry.sweep; this loop supplies the clock, the grace period after
	a start or a sleep (LivenessGrace, as long as the poll threshold unless
	grace_seconds says otherwise), and the live asks and waits."""
	import time as _time
	from server.session_registry import LivenessGrace
	grace = LivenessGrace(
		grace_seconds=poll_lost_after_seconds if grace_seconds is None else grace_seconds,
		interval=interval,
		start_ts=_time.time(),
	)
	while True:
		try:
			now = _time.time()
			pruned = await _session_sweep_once(
				session_registry,
				lost_after_seconds=lost_after_seconds, poll_lost_after_seconds=poll_lost_after_seconds,
				retention_hours=retention_hours, in_grace=grace.tick(now), now_ts=now,
				registry=registry, backend=backend, logger=logger, quota_store=quota_store,
				mod_fingerprint=mod_fingerprint, pr_inbox=pr_inbox,
			)
			if pruned:
				await logger.info(f"session_sweep_pruned: {len(pruned)}")
			if registry is not None and backend is not None:
				await _parked_sweep_once(registry, backend, logger, max_age_hours=retention_hours)
			supervisor.record_success()
		except asyncio.CancelledError:
			raise
		except Exception as exc:
			await supervisor.record_crash(exc)
		await asyncio.sleep(interval)


async def dispatch_presence(backend, supervisor, *, interval: float = 60.0, now=None):
	"""Write presence/server_at at once and then every interval, so a reader can
	tell the server is up and reaching Firebase without depending on Watchtower."""
	from server.clock import now_iso
	stamp = now or now_iso
	while True:
		try:
			await backend.write_presence(stamp())
			supervisor.record_success()
		except asyncio.CancelledError:
			raise
		except Exception as exc:
			await supervisor.record_crash(exc)
		await asyncio.sleep(interval)


async def _conversation_sweep_once(registry, backend, logger, *, retention_hours, now_ts=None):
	"""One retention tick (WP-10): delete ended conversations older than the
	horizon. RTDB meta decides ended/age; the in-memory registry is a veto -
	if the live server believes the conversation is active, never delete."""
	import time as _time
	now = now_ts if now_ts is not None else _time.time()
	horizon = retention_hours * 3600
	deleted: list[str] = []
	for conv_id in await backend.list_conversation_ids():
		meta = await backend.get_conversation_meta(conv_id)
		if not isinstance(meta, dict):
			continue
		if meta.get("state", "active") == "active":
			continue
		conv = registry.conversations.get(conv_id)
		if conv is not None and conv.state == "active":
			continue
		ended_at = meta.get("ended_at") or meta.get("last_activity_at")
		try:
			ended_at = float(ended_at)
		except (TypeError, ValueError):
			continue
		if now - ended_at <= horizon:
			continue
		await backend.delete_conversation_nodes(conv_id)
		if conv is not None:
			del registry.conversations[conv_id]
		deleted.append(conv_id)
	return deleted


async def _idle_end_once(registry, backend, logger, *, idle_days: int, now_ts=None) -> list[str]:
	"""One idle tick: end every Active conversation nobody is in and nothing waits on, idle past the knob."""
	import time as _time
	from server.member_lifecycle import idle_end_candidates, idle_end_days_of
	now = now_ts if now_ts is not None else _time.time()
	ended: list[str] = []
	for conv, days in idle_end_candidates(registry, idle_days=idle_days, now_ts=now):
		# State can change across the awaits of earlier ends; re-check this one.
		if idle_end_days_of(registry, conv, idle_days=idle_days, now_ts=now) is None:
			continue
		await handle_force_end(
			registry, conv.id, backend, logger,
			reason_text=f"Conversation ended after {idle_days} days with no live session.",
		)
		await logger.info(f"conversation_idle_ended: {conv.id} idle_days={days:.1f}")
		ended.append(conv.id)
	return ended


def _parse_iso_to_epoch(ts):
	"""Best-effort ISO-8601 -> epoch seconds. Returns None on anything
	unparseable (the caller skips those entries rather than crashing the sweep).
	admin_notifications timestamps are tz-aware (+00:00), so .timestamp() is
	unambiguous; a rare naive value degrades to local-tz, acceptable for an
	hours-scale prune horizon."""
	if not isinstance(ts, str):
		return None
	try:
		from datetime import datetime
		return datetime.fromisoformat(ts).timestamp()
	except (ValueError, TypeError):
		return None


async def _prune_admin_notifications_once(backend, logger, *, retention_hours, now_ts=None):
	"""One admin_notifications retention tick: delete entries older than the
	window. Un-parseable / non-dict entries are skipped (never crashes the
	sweep). Returns the pruned keys."""
	import time as _time
	now = now_ts if now_ts is not None else _time.time()
	horizon = retention_hours * 3600
	entries = await backend.list_admin_notifications()
	if not isinstance(entries, dict):
		return []
	stale: list[str] = []
	for key, entry in entries.items():
		if not isinstance(entry, dict):
			continue
		epoch = _parse_iso_to_epoch(entry.get("timestamp"))
		if epoch is None:
			continue
		if now - epoch > horizon:
			stale.append(key)
	if stale:
		await backend.delete_admin_notifications(stale)
	return stale


async def _prune_pr_results_once(backend, *, now_ts=None) -> list[str]:
	"""Delete what became of the phone's presses once it is an hour old: the
	phone reads each within seconds. One with no readable time goes too."""
	now = now_ts if now_ts is not None else time.time()
	stale = []
	for result_id, entry in (await backend.list_pr_results()).items():
		epoch = _parse_iso_to_epoch(entry.get("at")) if isinstance(entry, dict) else None
		if epoch is None or now - epoch > 3600:
			stale.append(result_id)
	if stale:
		await backend.delete_pr_results(stale)
	return stale


async def _prune_reply_results_once(backend, *, now_ts=None) -> list[str]:
	"""Delete the receipts of replies once they are 48 hours old. The phone gives
	a reply up after a day, and until then a receipt keeps a second copy of the
	reply from being delivered."""
	now = now_ts if now_ts is not None else time.time()
	stale = []
	for result_id, entry in (await backend.list_reply_results()).items():
		epoch = _parse_iso_to_epoch(entry.get("at")) if isinstance(entry, dict) else None
		if epoch is None or now - epoch > 48 * 3600:
			stale.append(result_id)
	if stale:
		await backend.delete_reply_results(stale)
	return stale


async def dispatch_conversation_sweep(
	registry, backend, logger, supervisor, *,
	retention_hours, admin_retention_hours, interval: float = 3600.0, idle_end_days: int = 0,
	console_log_dir=None, console_log_days: int = 0, prune_pr_results: bool = False, held=None,
):
	"""Hourly retention judge: delete ended conversations past their horizon
	(and their Storage blobs), end Active conversations nobody has been in for
	idle_end_days (0 disables), then prune admin_notifications,
	NSSM's rotated console logs, the outcomes of the phone's presses and what
	John said to sessions that never ran again, each past its own window. Runs a pass immediately at startup, then hourly. Each pass is
	isolated - a failure in one records a crash but does not skip the others.
	The idle pass runs after the deletion pass so one tick never ends and
	deletes the same conversation."""
	while True:
		ok = True
		try:
			deleted = await _conversation_sweep_once(
				registry, backend, logger, retention_hours=retention_hours,
			)
			if deleted:
				await logger.info(f"conversation_sweep_deleted: {deleted}")
		except asyncio.CancelledError:
			raise
		except Exception as exc:
			ok = False
			await supervisor.record_crash(exc)
		try:
			idle_ended = await _idle_end_once(registry, backend, logger, idle_days=idle_end_days)
			if idle_ended:
				await logger.info(f"conversation_sweep_idle_ended: {idle_ended}")
		except asyncio.CancelledError:
			raise
		except Exception as exc:
			ok = False
			await supervisor.record_crash(exc)
		try:
			pruned = await _prune_admin_notifications_once(
				backend, logger, retention_hours=admin_retention_hours,
			)
			if pruned:
				await logger.info(f"admin_notifications_pruned: {len(pruned)}")
		except asyncio.CancelledError:
			raise
		except Exception as exc:
			ok = False
			await supervisor.record_crash(exc)
		try:
			if console_log_dir is not None:
				logs = await asyncio.to_thread(prune_rotated_logs, console_log_dir, days=console_log_days, now_ts=time.time())
				if logs.files or logs.in_use:
					await logger.info(f"console_logs_pruned: files={logs.files} mb={logs.size / 1048576:.0f} in_use={logs.in_use}")
		except asyncio.CancelledError:
			raise
		except Exception as exc:
			ok = False
			await supervisor.record_crash(exc)
		try:
			if prune_pr_results:
				await _prune_pr_results_once(backend)
		except asyncio.CancelledError:
			raise
		except Exception as exc:
			ok = False
			await supervisor.record_crash(exc)
		try:
			if held is not None:
				if dropped := await held.prune(datetime.now(timezone.utc)):
					await logger.info(f"held_replies_pruned: {dropped}")
				await _prune_reply_results_once(backend)
		except asyncio.CancelledError:
			raise
		except Exception as exc:
			ok = False
			await supervisor.record_crash(exc)
		if ok:
			supervisor.record_success()
		await asyncio.sleep(interval)
