"""John's replies to notifications, spoken in the car or typed in the shade.

Unlike a message typed in the app, which goes to every agent in the
conversation, a reply goes to the one agent whose message it answers. Only the
server knows whether a question is still open and which session is running, so
the phone sends every reply to message_commands/ and the routing happens here.
Each leaves a receipt, reply_results/<command id>: the phone keeps the words,
and keeps trying, until it has read one."""

from __future__ import annotations

import asyncio
import time
from datetime import datetime, timezone

from server.command_freshness import command_age_seconds
from server.inbound import NOTICE_PREFIX, deliver_to_session
from server.session_registry import TERMINAL_STATES

DELIVERED, HELD, ENDED, FAILED = "delivered", "held", "ended", "failed"

INSTEAD_PREFIX = (
	"[John sent this instead of answering your open question, which is now closed. "
	"Ask it again if you still need the answer.] "
)
# A reply spoken longer ago than this tells the agent when it was said.
_LATE_SECONDS = 120
# Waits before Firebase is asked again. The listener runs an entry once per
# process, so a receipt that is never written leaves the phone waiting all day.
RETRY_SECONDS = (1, 5, 30, 120)


async def handle_notification_reply(cmd: dict, command_id: str, **world) -> None:
	"""Deliver a reply once and write its receipt. The caller holds the
	conversation's lock, so the parts of one answer arrive in order."""
	backend, logger = world["backend"], world["logger"]
	if await _insist(lambda: backend.reply_result_exists(command_id), logger, "reply_result_read"):
		await logger.info(f"notification_reply_replay_ignored: id={command_id}")
		return
	state = await deliver_notification_reply(cmd, command_id, **world)
	await logger.info(f"notification_reply: id={command_id} conversation_id={cmd.get('conversation_id')} state={state}")
	await _insist(lambda: backend.write_reply_result(command_id, state), logger, "reply_result_write")


async def deliver_notification_reply(
	cmd: dict, command_id: str, *, registry, backend, session_registry, approvals, held, logger,
) -> str:
	"""Route one reply; returns its receipt's state. Never raises: a command
	that raised would stay queued and be delivered again after a restart."""
	try:
		return await _route(
			cmd, command_id, registry=registry, backend=backend, session_registry=session_registry,
			approvals=approvals, held=held, logger=logger,
		)
	except asyncio.CancelledError:
		raise
	except Exception as exc:
		await logger.surface_error(f"notification_reply_failed: id={command_id} {exc!r}")
		return FAILED


async def _route(cmd, command_id, *, registry, backend, session_registry, approvals, held, logger) -> str:
	from server.gateway.dispatch import resolve_open_question
	conversation_id, to = cmd.get("conversation_id"), cmd.get("reply_to")
	text = cmd["text"].strip() if isinstance(cmd.get("text"), str) else ""
	if not isinstance(conversation_id, str) or not conversation_id or not isinstance(to, dict) or not text:
		await logger.surface_error(f"notification_reply_invalid: id={command_id}")
		return FAILED
	request_id, session_id, sender = to.get("request_id"), to.get("session_id"), to.get("sender")

	if request_id and approvals is not None and approvals.owns(conversation_id, request_id):
		# The bare words: a note around them would turn a yes into a denial.
		return DELIVERED if await approvals.answer(conversation_id, request_id, text, None) else ENDED

	record = registry.find_by_request_id(conversation_id, request_id) if request_id else None
	if record is not None:
		if record.future is not None or _is_running(session_registry, record.cli_session_id):
			if await resolve_open_question(
				registry, backend, logger, session_registry, conversation_id, request_id, _noted(cmd, text), shown=text,
				wait_for_row=True,
			):
				return DELIVERED
		else:
			return await _answer_for_an_absent_agent(
				cmd, command_id, record, text,
				registry=registry, backend=backend, session_registry=session_registry, held=held, logger=logger,
			)

	target = _running_agent(registry, session_registry, conversation_id, session_id, sender)
	if target is not None:
		bound = registry.session_to_conversation_id.get(target)
		noted = _noted(cmd, text)
		waiting = bound is not None and registry.live_blocking_pending(bound, target) is not None
		await deliver_to_session(
			registry, backend, session_registry, logger, bound, target,
			INSTEAD_PREFIX + noted if waiting else NOTICE_PREFIX + noted,
		)
		state = DELIVERED
	elif session_id:
		await held.add(session_id, command_id, _noted(cmd, text, late=False), _spoken_at(cmd).isoformat())
		state = HELD
	else:
		await logger.surface_error(f"notification_reply_has_no_session: id={command_id} sender={sender}")
		return FAILED
	await _write_row(registry, backend, logger, conversation_id, command_id, text)
	return state


async def _answer_for_an_absent_agent(
	cmd, command_id, record, text, *, registry, backend, session_registry, held, logger,
) -> str:
	"""An open question whose session is not running: the answer goes to the
	agent that took its name, or is kept for the session."""
	from server.gateway.dispatch import write_answer_row
	successor = _running_agent(registry, session_registry, record.conversation_id, None, record.sender)
	noted = _noted(cmd, text, late=successor is not None)
	answer = "\n\n".join([*record.notices, f"John answered your earlier question '{record.question or '(question unavailable)'}': {noted}"])
	if successor is not None:
		await deliver_to_session(
			registry, backend, session_registry, logger,
			registry.session_to_conversation_id.get(successor), successor, answer,
		)
	else:
		# Before the question closes: one that cannot be kept leaves it open.
		await held.add(record.cli_session_id, command_id, answer, _spoken_at(cmd).isoformat())
	registry.resolve(record.conversation_id, record.request_id, text)
	await write_answer_row(backend, logger, record.conversation_id, text, record.msg_id)
	try:
		await backend.remove_pending_question_record(record.conversation_id, record.request_id)
	except Exception as exc:
		await logger.surface_error(f"notification_reply_record_cleanup_failed: {exc}")
	return HELD if successor is None else DELIVERED


def _is_running(session_registry, session_id: str | None) -> bool:
	rec = session_registry.get(session_id) if session_id else None
	return rec is not None and rec.state not in TERMINAL_STATES


def _running_agent(registry, session_registry, conversation_id: str, session_id: str | None, sender: str | None) -> str | None:
	"""The session that sent the message, or the one now running under its name
	in the conversation, after a handoff or a relaunch."""
	if _is_running(session_registry, session_id):
		return session_id
	conv = registry.conversations.get(conversation_id)
	if conv is None or conv.state != "active":
		return None
	for sid, member in conv.members_active.items():
		if member.alive and member.sender == sender and _is_running(session_registry, sid):
			return sid
	return None


def _spoken_at(cmd: dict) -> datetime:
	age = command_age_seconds(cmd.get("issued_at"))
	if age is None:
		return datetime.now(timezone.utc)
	spoken = datetime.fromisoformat(cmd["issued_at"].replace("Z", "+00:00"))
	return spoken.astimezone(timezone.utc) if spoken.tzinfo else spoken.replace(tzinfo=timezone.utc)


def _noted(cmd: dict, text: str, *, late: bool = True) -> str:
	"""John's words behind the phone's note about them and, when they are late,
	the time he said them. A held reply says the time in its own notice."""
	note = cmd["note"].strip() if isinstance(cmd.get("note"), str) else ""
	age = command_age_seconds(cmd.get("issued_at"))
	if late and age is not None and age > _LATE_SECONDS:
		note = f"{note} Said at {_spoken_at(cmd):%H:%M} UTC.".strip()
	return f"[{note}] {text}" if note else text


async def _write_row(registry, backend, logger, conversation_id: str, command_id: str, text: str) -> None:
	"""Show the words in the conversation, an ended one included. They stay out
	of conv.messages, which is handed to every agent. The reply is already
	delivered, so a failure here is only logged."""
	try:
		# A write to a conversation the sweep has deleted would leave a stray one.
		conv = registry.conversations.get(conversation_id)
		if conv is not None:
			conv.last_activity_at = time.time()
		elif await backend.get_conversation_meta(conversation_id) is None:
			return
		await backend.write_conversation_message(
			conversation_id, "John", "human", text, suppress_push=True, command_id=command_id,
		)
	except Exception as exc:
		await logger.surface_error(f"notification_reply_row_failed: id={command_id} {exc!r}")


async def _insist(call, logger, what: str):
	"""Firebase, asked again after each of RETRY_SECONDS; raises at the last."""
	for wait in RETRY_SECONDS:
		try:
			return await call()
		except Exception as exc:
			await logger.surface_error(f"{what}_failed, trying again in {wait} s: {exc!r}")
			await asyncio.sleep(wait)
	return await call()
