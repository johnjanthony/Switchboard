"""John's replies to one agent: to a notification, spoken in the car or typed in
the shade, or to what a session last said, on the board.

Unlike a message typed in the app, which goes to every agent in the
conversation, a reply goes to the one agent whose message it answers. Only the
server knows whether a question is still open and which session is running, so
the phone sends every reply to message_commands/ and the routing happens here.
Each leaves a receipt, reply_results/<command id>: the phone keeps the words,
and keeps trying, until it has read one."""

from __future__ import annotations

import asyncio
import itertools
import re
import time
from datetime import datetime, timezone

from server.approval_card import is_only_okay
from server.command_freshness import command_age_seconds
from server.held_questions import parked_question
from server.inbound import NOTICE_PREFIX, deliver_to_session
from server.session_registry import TERMINAL_STATES

DELIVERED, HELD, FAILED = "delivered", "held", "failed"
# A permission request that was over: decided by an earlier reply of John's, or
# ended some other way.
ANSWERED, ENDED = "answered", "ended"
# An "okay" to one that is still open, which neither allows nor denies it.
UNCLEAR = "unclear"
# He took a reply an agent offered with a message, and it has a question open that the
# reply would close.
OVERTAKEN = "overtaken"

INSTEAD_PREFIX = (
	"[John sent this instead of answering your open question, which is now closed. "
	"Ask it again if you still need the answer.] "
)
# A reply spoken longer ago than this tells the agent when it was said.
_LATE_SECONDS = 120
# Waits before Firebase is asked again, the last one over and over. The listener
# runs an entry once per process, so giving up on a receipt would leave the phone,
# and every reply behind this one, waiting until the next restart.
RETRY_SECONDS = (1, 5, 30, 120)
# A live session polls every 2 s, and backs off to 30 s when the server fails it.
LIFE_WAIT_SECONDS = 35
LIFE_LOOK_SECONDS = 0.5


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
	# A session at the desk may have no conversation. Its id alone names it.
	conversation_id, to = cmd.get("conversation_id") or None, cmd.get("reply_to")
	text = cmd["text"].strip() if isinstance(cmd.get("text"), str) else ""
	if not isinstance(to, dict) or not text or not isinstance(conversation_id or to.get("session_id"), str):
		await logger.surface_error(f"notification_reply_invalid: id={command_id}")
		return FAILED
	request_id, session_id, sender = to.get("request_id"), to.get("session_id"), to.get("sender")

	if request_id and approvals is not None and approvals.owns(conversation_id, request_id):
		# The bare words: a note around them would turn a yes into a denial.
		if approvals.answered(request_id):
			return ANSWERED
		if approvals.is_open(request_id) and is_only_okay(text):
			return UNCLEAR
		return DELIVERED if await approvals.answer(conversation_id, request_id, text, None) else ENDED

	record = registry.find_by_request_id(conversation_id, request_id) if request_id else None
	if record is not None:
		# A session without the mod never polls, and its waiting call is all there is to go by.
		waits_unpolled = record.future is not None and not session_registry.has_polled(record.cli_session_id)
		if waits_unpolled or await _is_there(session_registry, record.cli_session_id):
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

	target = session_id if await _is_there(session_registry, session_id) else await _successor(registry, session_registry, conversation_id, session_id, sender)
	takes_offer = False
	# What is delivered to an agent that asks closes its question.
	if target is not None and _asks_him(registry, target) and _may_answer_an_offer(conversation_id, to):
		takes_offer = await _takes_an_offer(backend, logger, conversation_id, to["message_id"], text)
		# The session may have ended while the database was read, and so may its question.
		if not _may_be_running(session_registry, target):
			target = None
	if target is not None:
		waiting = _asks_him(registry, target)
		if waiting and takes_offer:
			return OVERTAKEN
		noted = _noted(cmd, text)
		await deliver_to_session(
			registry, backend, session_registry, logger, registry.session_to_conversation_id.get(target), target,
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


def _asks_him(registry, session_id: str) -> bool:
	"""Whether the session has a question open that a message to it would close."""
	bound = registry.session_to_conversation_id.get(session_id)
	return bound is not None and (
		registry.live_blocking_pending(bound, session_id) is not None or parked_question(registry, bound, session_id) is not None
	)


def _may_answer_an_offer(conversation_id: str | None, to: dict) -> bool:
	return to.get("type") == "notify" and isinstance(conversation_id, str) and isinstance(to.get("message_id"), str)


async def _takes_an_offer(backend, logger, conversation_id: str, message_id: str, text: str) -> bool:
	"""Whether the words are a reply that the message they answer had offered, tapped,
	typed or spoken."""
	offers = await _insist(lambda: backend.get_message_suggestions(conversation_id, message_id), logger, "offer_read")
	said = _words(text)
	return text in offers or (said != "" and said in map(_words, offers))


def _words(text: str) -> str:
	"""The words alone: speech comes without the punctuation, or with its own."""
	return re.sub(r"[\W_]+", " ", text.casefold()).strip()


async def _answer_for_an_absent_agent(
	cmd, command_id, record, text, *, registry, backend, session_registry, held, logger,
) -> str:
	"""An open question whose session is not running: the answer goes to the
	agent that took its place, or is kept for the session."""
	from server.gateway.dispatch import write_answer_row
	successor = await _successor(registry, session_registry, record.conversation_id, record.cli_session_id, record.sender)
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
	# Looked up again: its agent may have come back to the question meanwhile.
	record = registry.find_by_request_id(record.conversation_id, record.request_id) or record
	closed = registry.resolve(record.conversation_id, record.request_id, text)
	if closed is not None and registry.held_questions is not None:
		registry.held_questions.note_answer(record, _noted(cmd, text), None)
	await write_answer_row(backend, logger, record.conversation_id, text, record.msg_id)
	try:
		await backend.remove_pending_question_record(record.conversation_id, record.request_id)
	except Exception as exc:
		await logger.surface_error(f"notification_reply_record_cleanup_failed: {exc}")
	return HELD if successor is None else DELIVERED


async def _is_there(session_registry, session_id: str | None) -> bool:
	"""True once the session polls its inbox again. Its recorded state is no
	proof: after a crash, or a reboot of the machine, it says "idle" for minutes,
	and what is queued for it then is lost with no word to John."""
	if not _may_be_running(session_registry, session_id):
		return False
	before = session_registry.poll_count(session_id)
	deadline = time.monotonic() + LIFE_WAIT_SECONDS
	while time.monotonic() < deadline:
		await asyncio.sleep(LIFE_LOOK_SECONDS)
		if session_registry.poll_count(session_id) > before:
			return True
	return False


def _may_be_running(session_registry, session_id: str | None) -> bool:
	rec = session_registry.get(session_id) if session_id else None
	return rec is not None and rec.state not in TERMINAL_STATES


async def _successor(registry, session_registry, conversation_id: str, session_id: str | None, sender: str | None) -> str | None:
	"""The session now running in the conversation in place of one that is gone:
	under its very name after a handoff, or under that name with a number, which
	a join adds while the old member is still listed."""
	conv = registry.conversations.get(conversation_id)
	if conv is None or conv.state != "active" or not sender:
		return None
	others = [
		(sid, member) for sid, member in conv.members_active.items()
		if sid != session_id and member.alive and _may_be_running(session_registry, sid)
	]
	found = [sid for sid, member in others if member.sender == sender]
	if not found:
		numbered = re.compile(re.escape(sender) + r" \d+")
		found = [
			sid for sid, member in others
			if numbered.fullmatch(member.sender) and _came_after(session_registry, conv, sid, member, session_id)
		]
	# With two to choose from, neither is surely the one he means.
	return found[0] if len(found) == 1 and await _is_there(session_registry, found[0]) else None


def _came_after(session_registry, conv, sid: str, member, gone: str | None) -> bool:
	"""Whether member joined after the gone session's last sign of life. One that
	was there beside it is another agent."""
	life, bound = session_registry.last_life(gone), session_registry.bound_at(sid)
	if life is not None and bound is not None:
		return bound > life
	old = conv.members_active.get(gone)
	try:
		return old is not None and member.joined_at > datetime.fromisoformat(old.session_ended_at).timestamp()
	except (TypeError, ValueError):
		return False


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


async def _write_row(registry, backend, logger, conversation_id: str | None, command_id: str, text: str) -> None:
	"""Show the words in the conversation, an ended one included. They stay out
	of conv.messages, which is handed to every agent. The reply is already
	delivered, so a failure here is only logged."""
	if conversation_id is None:
		return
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
	"""Firebase, asked until it answers."""
	for wait in itertools.chain(RETRY_SECONDS, itertools.repeat(RETRY_SECONDS[-1])):
		try:
			return await call()
		except Exception as exc:
			await logger.surface_error(f"{what}_failed, trying again in {wait} s: {exc!r}")
			await asyncio.sleep(wait)
