"""SessionEnd handler: marks a conversation member dormant when its CLI session ends.

Called by:
- POST /session_end (_build_session_end_route in server/main.py), the Claude Code mod's session.end hook

reason values, as the engine's session.end names them:
- "clear"              — /clear started a fresh session; member permanently lost (no resume)
- "prompt_input_exit"  — the person left (/exit, Ctrl+C, Ctrl+D); member dormant but resumable
- "resume"             — another session took its place in the process; dormant but resumable
- "logout"             — dormant but resumable
- "other"              — a -p run done, a signal, or Claude Code restarting itself (/tui); dormant but resumable
- "unload"             — the plugin was turned off while the session goes on; dormant but resumable
Any other value is treated like "other".
"""

from __future__ import annotations
from typing import Callable

from server.member_lifecycle import close_revive_window, make_member_dormant

PERMANENTLY_LOST_REASONS = {"clear"}


async def handle_session_end(
	registry,
	session_id: str,
	reason: str,
	now: Callable[[], str],
	backend=None,
	logger=None,
	session_registry=None,
) -> None:
	"""Mark a conversation member dormant when its CLI session ends.

	backend: optional ConversationStore -- if provided, Firebase writes are issued:
	  write_conversation_member (updated alive=False fields) and write_conversation_message
	  for the dormancy system message.
	logger: optional logger with a surface_error(msg) coroutine -- if provided,
	  the conv_missing and no_member early returns surface an error instead of returning
	  silently; the no_binding return is logged through its info(msg) coroutine, when it has one.
	session_registry: optional SessionRegistry -- if provided, its record is marked
	  ended BEFORE the unbind below, so even a session with no conversation binding
	  still gets its record ended.
	"""
	if session_registry is not None:
		session_registry.record_session_end(session_id, reason=reason, ended_at=now())
	if reason == "clear" and session_id in registry.handoffs:
		# Its fresh session takes the member over within a second or so.
		from server.gateway.bg_tasks import _spawn_bg
		from server.handoff import expect_successor
		_spawn_bg(expect_successor(registry, backend, logger, session_id), label=f"handoff_expect:{session_id}")
		return
	registry.handoffs.pop(session_id, None)
	conversation_id = registry.session_to_conversation_id.get(session_id)
	status, _conv, _member = await make_member_dormant(
		registry, session_id, reason=reason,
		message_for=lambda m: f"{m.sender}'s session ended ({reason}); member is now dormant.",
		now=now, backend=backend, permanent=reason in PERMANENTLY_LOST_REASONS,
	)
	if status == "no_binding":
		# A lost-dormant session has no binding; an explicit end is final, so it closes the revive window.
		await close_revive_window(
			registry, backend, logger, session_id, reason=reason, permanent=reason in PERMANENTLY_LOST_REASONS,
		)
	if status != "ok":
		if logger is not None:
			if status == "no_binding":
				if hasattr(logger, "info"):
					await logger.info(
						f"session_end_no_binding: session {session_id} not bound to any conversation (reason={reason})"
					)
			elif status == "conv_missing":
				await logger.surface_error(
					f"session_end_conv_missing: session {session_id} bound to {conversation_id} but conversation absent (reason={reason})"
				)
			else:
				await logger.surface_error(
					f"session_end_no_member: session {session_id} bound to {conversation_id} but no member matches (reason={reason}); dormancy skipped"
				)
		return
	await end_pendings(registry, backend, logger, conversation_id, session_id, permanent=reason in PERMANENTLY_LOST_REASONS)


async def end_pendings(registry, backend, logger, conversation_id: str, session_id: str, *, permanent: bool) -> None:
	# Terminal handling for pendings owned by the departed session (REV-001).
	# Live futures are cancelled - freeing the asker instead of a 24h wait -
	# and the awaiting coroutine's CancelledError arm performs the Firebase
	# cancel, so no direct write happens here. Parked records (future=None,
	# T-001) have no coroutine: on a resumable end (any reason but clear) the question
	# SURVIVES - it stays parked and phone-answerable, and the answer notice
	# queues for delivery on resume. On a permanent end (clear)
	# nothing can ever deliver the answer, so the record terminates properly:
	# Firebase cancel + replay memory, the pair the old remove()-only path
	# forgot (ghost questions that resurrected across restarts).
	from server.gateway.pending_lifecycle import terminate_pending
	for pending in registry.pending_for_conversation(conversation_id):
		if pending.cli_session_id != session_id:
			continue
		parked = pending.future is None
		if parked and not permanent:
			continue
		await terminate_pending(
			registry, backend, logger, pending,
			mark_cancelled=parked,
			remember_resolved=parked,
		)
