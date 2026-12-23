"""A session handing its conversation to a fresh one in the same window.

John asks for it on the phone, or the agent does when he asks in words. The agent
runs its own handoff routine and calls hand_off with a summary and the next step.
The session's mod then clears the session, which goes on under a new id, and
reports that id here, so the fresh session takes over the member: same
conversation, same name."""

from __future__ import annotations

import asyncio
import time

from server.clock import now_iso
from server.registry import ConversationMember
from server.session_registry import TERMINAL_STATES

# How long "Handing off..." may stand, the agent's routine included.
REQUEST_SECONDS = 1800
# From the old session's clear to the fresh one's report, which normally takes one second.
SUCCESSOR_SECONDS = 60

REQUEST_TEXT = (
	"John (from phone): hand this session off to a fresh one. Finish the step you are on, then run your handoff "
	"routine (/handoff, if you have it). Wait for your background agents or stop them, and name in the summary any "
	"command you leave running. Do not start a successor any other way: if the routine offers to, such as cerebro's "
	"start_successor, decline. End by calling the switchboard hand_off tool with the summary and the next-session "
	"prompt; a fresh session then takes over this window and this conversation."
)


def refusal(sessions, cli_session_id: str) -> str | None:
	"""Why the session cannot be handed off, as a sentence for the phone; None when it can."""
	rec = sessions.get(cli_session_id)
	if rec is None or rec.state in TERMINAL_STATES:
		return "Cannot hand off: that session is no longer running."
	if not rec.can_hand_off:
		return "That session cannot be handed off: it is not in a terminal or the desktop app, or it runs an older Switchboard mod. Restarting it or running /reload-plugins in it updates the mod."
	return None


def summary_message(summary: str, next_prompt: str, *, approved: bool) -> str:
	what = "The fresh session carries on with this:" if approved else "The fresh session asks you first about this:"
	return f"**Handoff summary**\n\n{summary}\n\n**{what}**\n\n{next_prompt}"


def _conversation_of(registry, cli_session_id: str):
	"""The conversation holding the session's member. The binding is gone when the
	end was handled as an ordinary one, after a restart in between; the member is kept."""
	conv = registry.conversations.get(registry.session_to_conversation_id.get(cli_session_id))
	if conv is not None and cli_session_id in conv.members_active:
		return conv
	holding = [c for c in registry.conversations.values() if c.state == "active" and cli_session_id in c.members_active]
	return max(holding, key=lambda c: c.last_activity_at or 0, default=None)


async def succeed(registry, session_registry, backend, logger, *, old: str, new: str, held=None) -> dict | None:
	"""`new` takes over `old`'s conversation member; None when `old` has none.
	Repeating it is harmless: the mod retries a report whose answer it lost."""
	from server.gateway.bg_tasks import _spawn_bg
	taken = registry.conversations.get(registry.session_to_conversation_id.get(new))
	if taken is not None and new in taken.members_active and old not in taken.members_active:
		return {"conversation_id": taken.id, "sender": taken.members_active[new].sender}
	conv = _conversation_of(registry, old)
	if conv is None:
		return None
	async with conv.lock:
		before = conv.members_active.pop(old, None)
		if before is None:
			return None
		message = {
			"seq": len(conv.messages), "type": "system", "sender": "<system>",
			"text": f"{before.sender} handed off to a fresh session.", "timestamp": now_iso(),
		}
		conv.messages.append(message)
		conv.last_activity_at = time.time()
		# What peers wrote while the old session was busy is unread for this one too.
		member = ConversationMember(
			cli_session_id=new, sender=before.sender, cwd=before.cwd, surface=before.surface,
			joined_at=time.time(), last_seen_seq=before.last_seen_seq,
		)
		conv.members_active[new] = member
		registry.unbind_session(old)
		registry.lost_dormant.discard(old)
		session_registry.succeed(old, new)
		registry.bind_session(new, conv.id)
		session_registry.set_sender(new, member.sender)
		home = registry.session_home_conversation_id.get(old, conv.id)
		registry.set_session_home(new, home)
		moved = registry.rekey_pendings(conv.id, old, new)
		registry.handoffs.pop(old, None)
	# One node per sender, so this replaces the old session's.
	_spawn_bg(backend.write_conversation_member(conv.id, member), label=f"fb_write_member:{conv.id}:{member.sender}")
	_spawn_bg(backend.write_conversation_message(conv.id, message), label=f"fb_write_handoff_msg:{conv.id}:{member.sender}")
	_spawn_bg(backend.set_session_home(new, home), label=f"fb_set_session_home:{new}:{home}")
	for request_id in moved:
		_spawn_bg(backend.set_pending_question_session(conv.id, request_id, new), label=f"fb_pending_session:{conv.id}:{request_id}")
	if held is not None:
		try:
			await held.move(old, new)
		except Exception as exc:
			await logger.surface_error(f"handoff_held_replies_failed: old={old} new={new} {exc}")
	await logger.info(f"handoff_succeeded: conversation_id={conv.id} old={old} new={new}")
	return {"conversation_id": conv.id, "sender": member.sender}


async def expect_successor(registry, backend, logger, old: str) -> None:
	"""After the old session's clear: tell John, with the prompt, if no fresh session took over in time."""
	from server.cli_session_end import end_pendings
	from server.member_lifecycle import make_member_dormant
	await asyncio.sleep(SUCCESSOR_SECONDS)
	next_prompt = registry.handoffs.pop(old, None)
	if next_prompt is None:
		return
	status, conv, member = await make_member_dormant(
		registry, old, reason="clear", permanent=True, now=now_iso, backend=backend,
		message_for=lambda m: f"{m.sender}'s session ended (clear); member is now dormant.",
	)
	await logger.surface_error(f"handoff_no_successor: old={old} member={status}")
	if conv is not None:
		await end_pendings(registry, backend, logger, conv.id, old, permanent=True)
		await backend.write_conversation_message(
			conv.id, "Switchboard", "notify",
			f"The fresh session did not take over from {member.sender}. The summary is above. Start a session and give it this:\n\n{next_prompt}",
			format="markdown",
		)
