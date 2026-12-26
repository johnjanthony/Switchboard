"""Inbound human-to-agent delivery.

One ladder, two callers: the message dispatch loop (free-form phone
messages, conversation-wide) and dispatch_responses (background-ask answers,
session-directed). Rung order per member: resolve a live blocking ask_human,
wake a wait_queue entry, else queue a session notice for hook delivery. The
last two also close the session's parked question of the mod's bridge
(server/held_questions.py), as the first closes a live one: while it stood
open, the turn-end check would take it for the agent's question to John.
Callers do NOT hold conv.lock; both entry points acquire it themselves.
"""

from __future__ import annotations

import time
from datetime import datetime, timezone

from server.gateway.bg_tasks import _spawn_bg
from server.gateway.pending_lifecycle import terminate_pending
from server.held_questions import parked_question
from server.member_lifecycle import LOST_REASON

INTERJECT_PREFIX = "[John interjected - not a direct answer to your question] "
NOTICE_PREFIX = "John (from phone): "


def _queue_notices(session_registry, sid: str, *notices: str) -> None:
	if session_registry is not None:
		for notice in notices:
			session_registry.queue_notice(sid, notice)


async def _close_parked_question(
	registry, session_registry, logger, conversation_id: str, sid: str, payload: str, *, told: bool,
) -> str | None:
	"""Close the session's parked question of the bridge with a message, which
	becomes the question's reply and, unless the session was told it already, its
	notice. Returns the request id whose card the caller cancels, None when there
	is no such question. Nothing in here suspends, so a request of the mod's
	never finds the question gone and no reply."""
	record = parked_question(registry, conversation_id, sid)
	if record is None or not await terminate_pending(
		registry, None, logger, record, mark_cancelled=False, remember_resolved=True,
	):
		return None
	_queue_notices(session_registry, sid, *record.notices, *(() if told else (payload,)))
	if registry.held_questions is not None:
		registry.held_questions.note_answer(record, payload, None if told else payload)
	return record.request_id


async def deliver_human_message(registry, backend, session_registry, logger, conversation_id: str, text: str, command_id: str | None = None) -> dict:
	conv = registry.conversations.get(conversation_id)
	if conv is None or conv.state != "active":
		return {"delivered": False, "resolved": [], "woken": [], "noticed": []}
	from server.conversation_ops import _wake_all_from
	resolved: list = []
	to_cancel: list = []
	noticed: list = []
	async with conv.lock:
		now_ts = time.time()
		message = {
			"seq": len(conv.messages), "sender": "John", "type": "human",
			"text": text, "timestamp": datetime.now(timezone.utc).isoformat(),
		}
		if command_id is not None:
			message["command_id"] = command_id
		conv.messages.append(message)
		conv.last_activity_at = now_ts
		write_kwargs = {"format": "markdown", "suppress_push": True}
		if command_id is not None:
			write_kwargs["command_id"] = command_id
		write_task = _spawn_bg(
			backend.write_conversation_message(conversation_id, "John", "human", text, **write_kwargs),
			label=f"fb_write_human_msg:{conversation_id}",
		)
		_spawn_bg(
			backend.set_conversation_last_activity(conversation_id, now_ts),
			label=f"fb_last_activity:{conversation_id}",
		)
		for sid, member in list(conv.members_active.items()):
			if not member.alive:
				continue
			record = registry.live_blocking_pending(conversation_id, sid)
			if record is not None:
				payload = INTERJECT_PREFIX + text
				if record.notices:
					payload = "\n\n".join([*record.notices, payload])
				popped = await terminate_pending(
					registry, None, logger, record,
					resolve_text=payload, mark_cancelled=False, remember_resolved=True,
				)
				if popped:
					resolved.append(sid)
					to_cancel.append(record.request_id)
		woken = _wake_all_from(conv, exclude_session_ids=set(resolved))
		for sid, member in list(conv.members_active.items()):
			if not (member.alive or member.session_end_reason == LOST_REASON) or sid in resolved:
				continue
			closed = await _close_parked_question(
				registry, session_registry, logger, conversation_id, sid, INTERJECT_PREFIX + text, told=sid in woken,
			)
			if closed is not None:
				to_cancel.append(closed)
			if sid in woken:
				continue
			if closed is not None:
				noticed.append(sid)
				continue
			if session_registry is not None and session_registry.queue_notice(sid, NOTICE_PREFIX + text):
				noticed.append(sid)
	for request_id in to_cancel:
		try:
			await backend.mark_question_cancelled(conversation_id, request_id)
		except Exception as exc:
			await logger.surface_error(f"inbound_mark_cancelled_failed: conv={conversation_id} req={request_id} {exc}")
	# The listener deletes the command once this returns, so the row must be in
	# RTDB first: a client reads "command gone, no row" as not delivered. A
	# failed write raises and leaves the command queued to replay.
	await write_task
	return {"delivered": True, "resolved": resolved, "woken": sorted(woken), "noticed": noticed}


async def deliver_to_session(
	registry, backend, session_registry, logger, conversation_id: str | None, sid: str, payload: str, *, notices=(),
) -> str:
	"""The ladder for one session: resolve its live question, wake its wait, or
	queue a notice, `notices` ahead of the payload. Returns the rung that took it."""
	conv = registry.conversations.get(conversation_id)
	cancel_request_id = None
	rung = "queued_notice"
	if conv is not None:
		async with conv.lock:
			live = registry.live_blocking_pending(conversation_id, sid)
			if live is not None:
				popped = await terminate_pending(
					registry, None, logger, live,
					resolve_text="\n\n".join([*notices, *live.notices, payload]), mark_cancelled=False, remember_resolved=True,
				)
				if popped:
					cancel_request_id = live.request_id
					rung = "resolved_ask"
			if cancel_request_id is None:
				for entry in list(conv.wait_queue):
					if entry["member"].cli_session_id == sid and not entry["future"].done():
						conv.wait_queue.remove(entry)
						entry["future"].set_result(payload)
						rung = "woke_wait"
						break
				cancel_request_id = await _close_parked_question(
					registry, session_registry, logger, conversation_id, sid,
					"\n\n".join([*notices, payload]), told=rung == "woke_wait",
				)
				if cancel_request_id is None and rung == "queued_notice":
					_queue_notices(session_registry, sid, *notices, payload)
	else:
		_queue_notices(session_registry, sid, *notices, payload)
	if cancel_request_id is not None:
		try:
			await backend.mark_question_cancelled(conversation_id, cancel_request_id)
		except Exception as exc:
			await logger.surface_error(f"inbound_mark_cancelled_failed: conv={conversation_id} req={cancel_request_id} {exc}")
	return rung


async def deliver_background_answer(registry, backend, session_registry, logger, record, answer_text: str) -> str:
	try:
		await backend.remove_pending_question_record(record.conversation_id, record.request_id)
	except Exception as exc:
		await logger.surface_error(f"background_pending_record_cleanup_failed: {exc}")
	question = record.question or "(question unavailable)"
	rung = await deliver_to_session(
		registry, backend, session_registry, logger, record.conversation_id, record.cli_session_id,
		f"John answered your earlier question '{question}': {answer_text}", notices=record.notices,
	)
	await logger.info(
		f"background_answer_delivered: conversation_id={record.conversation_id} "
		f"request_id={record.request_id} rung={rung}"
	)
	return rung
