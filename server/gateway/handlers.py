from __future__ import annotations

import asyncio
import hashlib
import inspect
import json
import time
import uuid
from functools import partial, wraps

import anyio
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Coroutine

from server.clock import now_iso
from server.config import Config
from server.logging_jsonl import JsonlLogger
from server.messenger import MessageWriter, ConversationStore
from server.rate_limiter import RateLimiter
from server.registry import PARKED_SENTINEL, Registry, SUPERSEDED_SENTINEL
from server.gateway.document import _validate_content, _validate_path, _sha256_hex
from server.gateway.bg_tasks import _spawn_bg
from server.member_lifecycle import revive_member
from server.gateway.pending_lifecycle import terminate_pending

TIMEOUT_SENTINEL = "__TIMEOUT__"

# One push about sessions whose mod did not load, however often their agents call.
MISSING_ID_PUSH_SECONDS = 3600.0

def _clamp_wait_timeout(requested: float | None, ceiling: float) -> float:
	"""Clamp a caller-chosen wait to [10s, ceiling]; None means the full ceiling.
	The server-wide window is authoritative - a ceiling below the floor wins."""
	if requested is None:
		return ceiling
	return min(max(float(requested), 10.0), ceiling)


def _envelope(status: str, **fields) -> str:
	"""One-line JSON status envelope for conversation-tool returns. Internal
	protocol keeps carrying plain strings and sentinels; this is the MCP-facing
	boundary only. None-valued fields are omitted so envelopes stay minimal."""
	payload: dict = {"status": status}
	for key, value in fields.items():
		if value is not None:
			payload[key] = value
	return json.dumps(payload)


def _terminal_envelope(text: str) -> str | None:
	"""Map an internal terminal sentinel to its envelope, or None for normal text.
	Futures resolved by force-end, combine, and timeout paths carry these strings;
	translating here (not at the resolution sites) keeps every internal consumer
	(wait-queue drains, logs, tests of internals) on the stable string protocol."""
	if not isinstance(text, str):
		return None
	if text == TIMEOUT_SENTINEL:
		return _envelope("timeout")
	if text == SUPERSEDED_SENTINEL:
		return _envelope("superseded")
	if text == PARKED_SENTINEL:
		return _envelope("parked")
	if text.startswith("__CONVERSATION_ENDED__"):
		cause = "ended"
		lines = text.splitlines()
		if len(lines) > 1 and lines[1].startswith("(") and lines[1].endswith(")"):
			cause = lines[1][1:-1]
		return _envelope("conversation_ended", cause=cause)
	return None


def _wrap_wait_result(conversation_id: str, text: str, peers: list[dict] | None = None) -> str:
	"""Envelope a message_and_await wake result. Internal wake payloads are plain
	strings (delta logs, dormancy notices); sentinels map to their terminal
	envelopes. peers rides only on the ok envelope - terminal states carry none."""
	if text.startswith('{"status":'):
		return text  # already an envelope (convene wake resolves futures pre-built)
	terminal = _terminal_envelope(text)
	if terminal is not None:
		return terminal
	return _envelope("ok", conversation_id=conversation_id, log=text or None, peers=peers)

_SESSION_START = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")


def _new_request_id() -> str:
	return uuid.uuid4().hex[:8]

_AT_DESK_ERROR = "ERROR: John is at his desk. Ask this question via the terminal."

def _locate_member(conv, cli_session_id: str):
	"""Return the active member for this cli_session_id, or None."""
	return conv.members_active.get(cli_session_id) if conv is not None else None

def _canonical_sender(registry, conversation_id: str, cli_session_id: str, raw_sender: str) -> str:
	"""The sender name a message/pending should be attributed under.

	Prefer the member's disambiguated sender (e.g. 'Claude Win 2') over the raw
	agent-supplied name: two agents that both call themselves 'Claude Win' are
	distinct members but would otherwise collide on the (conversation_id, sender)
	pending key and cancel each other's questions. Falls back to the raw sender
	when the member isn't resolvable (session bound to an unloaded conversation)."""
	member = _locate_member(registry.conversations.get(conversation_id), cli_session_id)
	return member.sender if member is not None else raw_sender

async def _append_session_log(log_path: str, conversation_id: str, direction: str, text: str, logger: JsonlLogger) -> None:
	# conversation_id is a server-minted `conv-<uuid>` string — already filesystem-safe,
	# no Firebase-key sanitization needed.
	path = Path(log_path).parent / "sessions" / f"{conversation_id}_{_SESSION_START}.log"
	ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
	line = f"{ts} {direction} {text}\n"

	await logger.info(f"writing_session_log: {path.absolute()}")

	def _write() -> None:
		path.parent.mkdir(exist_ok=True)
		with path.open("a", encoding="utf-8") as f:
			f.write(line)

	await asyncio.to_thread(_write)


async def _safe_mark_cancelled(backend: MessageWriter, conversation_id: str, request_id: str, logger: JsonlLogger) -> None:
	try:
		await backend.mark_question_cancelled(conversation_id, request_id)
	except Exception as exc:
		await logger.surface_error(f"mark_cancelled_failed: {exc}")

def require_cli_session_id(handler=None, *, on_missing=None):
	"""Decorator: rejects calls missing cli_session_id, and awaits
	on_missing(tool name, the call's arguments) when one does.

	The switchboard mod injects cli_session_id (and cwd) into every
	switchboard tool call from Claude Code. A missing cli_session_id means
	the injection didn't happen (the plugin is missing or stale, or the mod
	failed to load). Under the v2 routing model (parent design),
	switchboard tools require this identity - the channel-by-cwd legacy
	routing has been retired.

	The decorator extracts cli_session_id + cwd from kwargs, checks
	cli_session_id is non-empty, and forwards both to the handler.
	"""

	if handler is None:
		return partial(require_cli_session_id, on_missing=on_missing)

	@wraps(handler)
	async def wrapped(*args, cli_session_id: str | None = None, cwd: str | None = None, **kwargs):
		if not cli_session_id:
			if on_missing is not None:
				# By name, however the caller passed them.
				await on_missing(handler.__name__, inspect.signature(handler).bind_partial(*args, **kwargs).arguments)
			return (
				"ERROR: cli_session_id required. This call arrived without the "
				"switchboard mod's session injection (plugin missing or stale, or the "
				"mod failed to load)."
			)
		return await handler(*args, cli_session_id=cli_session_id, cwd=cwd, **kwargs)

	return wrapped


def illegal_suggestions_reason(suggestions: object) -> str | None:
	"""Shape summary if suggestions is not a JSON array of strings, else None.

	ask_human's suggestions render as tap-to-answer chips on the phone; a
	malformed shape historically leaked into the question body as literal
	markup instead of failing loudly. Rejection happens at the tool boundary
	BEFORE any state is created (no conversation resolution, no rate-limit
	consumption, no registry pending). None is legal (no chips). Salvageable
	shapes (e.g. a list of numbers) are deliberately rejected, not coerced -
	coercion would hide the sender-side malformation this exists to surface."""
	if suggestions is None:
		return None
	if not isinstance(suggestions, list):
		return f"{type(suggestions).__name__} (not a list)"
	for i, item in enumerate(suggestions):
		if not isinstance(item, str):
			return f"element {i} is {type(item).__name__}, not str"
	return None


def _suggestions_error(suggestions: object, tool: str) -> str | None:
	if (reason := illegal_suggestions_reason(suggestions)) is None:
		return None
	return (
		'ERROR: suggestions must be a JSON array of strings, e.g. ["Yes", "No", "Ship it"]. '
		f"Got: {reason}. Re-call {tool} with the corrected shape, or omit suggestions."
	)


# The mod keeps to the same limits (plugin/hooks/turn-end.ts).
MAX_OFFERED_REPLIES = 4
MAX_OFFERED_REPLY_CHARS = 64


def _distinct_replies(suggestions: object) -> list[str]:
	"""Trimmed, each once, without the empty ones. A wrong shape gives none."""
	if not isinstance(suggestions, list) or illegal_suggestions_reason(suggestions) is not None:
		return []
	kept: dict[str, str] = {}
	for reply in filter(None, (item.strip() for item in suggestions)):
		kept.setdefault(reply.casefold(), reply)
	return list(kept.values())


def clean_offered_replies(suggestions: object) -> list[str]:
	"""The replies a message that is no question can offer: the first few. One that is too
	long is dropped, since cutting it would change John's words."""
	return [r for r in _distinct_replies(suggestions) if len(r) <= MAX_OFFERED_REPLY_CHARS][:MAX_OFFERED_REPLIES]


def _offer_error(suggestions: object) -> str | None:
	"""notify_human's refusal of replies of which one would be lost, the recommended one
	perhaps. The agent can call again, unlike the mod with a closing message."""
	replies = _distinct_replies(suggestions)
	longest = max(map(len, replies), default=0)
	if len(replies) <= MAX_OFFERED_REPLIES and longest <= MAX_OFFERED_REPLY_CHARS:
		return None
	return (
		f"ERROR: notify_human takes at most {MAX_OFFERED_REPLIES} suggestions of at most {MAX_OFFERED_REPLY_CHARS} characters each. "
		f"Got: {len(replies)} suggestions, the longest of {longest} characters. Nothing was sent. "
		"Re-call notify_human with fewer or shorter ones, or omit suggestions."
	)


@dataclass
class ToolHandlers:
	ask_human: Callable[..., Coroutine[None, None, str]]
	notify_human: Callable[..., Coroutine[None, None, str]]
	send_document_human: Callable[..., Coroutine[None, None, str]]
	message_and_await_agent: Callable[..., Coroutine[None, None, str]]
	post_agent_message: Callable[..., Coroutine[None, None, str]]
	lookup_conversation_ids: Callable[..., Coroutine[None, None, str]]
	leave_conversation: Callable[..., Coroutine[None, None, str]]
	set_away_mode: Callable[..., Coroutine[None, None, str]]
	combine_conversations: Callable[..., Coroutine[None, None, str]]
	join_conversation: Callable[..., Coroutine[None, None, str]]
	hand_off: Callable[..., Coroutine[None, None, str]]
	handle_agent_status: Callable[..., Coroutine[None, None, None]]

class _ToolHandlersBackend(MessageWriter, ConversationStore):
	"""Backend surface used by build_tool_handlers (and its closures)."""

def build_tool_handlers(
	config: Config,
	registry: Registry,
	backend: _ToolHandlersBackend,
	logger: JsonlLogger,
	limiter: RateLimiter | None = None,
	session_registry=None,
	stop=None,
) -> ToolHandlers:
	def _validate_sender(sender: str) -> str | None:
		if "__" in sender:
			return f"ERROR: sender name '{sender}' contains restricted characters '__'."
		from server.conversation_ops import illegal_sender_reason
		if (reason := illegal_sender_reason(sender)) is not None:
			return f"ERROR: sender name '{sender}' is not usable: {reason}. Pick a short plain name (letters, digits, spaces, hyphens)."
		return None

	def _rate_limit_error() -> str:
		return (
			f"ERROR: rate limit exceeded — you are sending too fast.\n"
			f"Limit is {limiter.rate_per_minute} messages/min per conversation.\n"
			f"Wait at least {limiter.wait_seconds} seconds before retrying, or slow your notify cadence."
		)

	last_missing_push: float | None = None

	async def _note_missing_id(tool: str, call: dict) -> None:
		# The mod did not load in that session, so it gets no messages, no away-mode
		# check and no stop, and only its agent has been told.
		nonlocal last_missing_push
		if tool == "lookup_conversation_ids" and not any(call.values()):
			# The mod's own redial of a dropped connection. The engine keeps a mod's calls
			# from its own hooks, so this one never carries an id.
			return
		who = str(call.get("sender") or "an unnamed agent")
		await logger.surface_error(f"missing_session_id: tool={tool} sender={who}")
		now = time.monotonic()
		if last_missing_push is not None and now - last_missing_push < MISSING_ID_PUSH_SECONDS:
			return
		last_missing_push = now
		try:
			await backend.send_text(
				f"The switchboard mod did not load in a session ({who}). Your messages cannot reach it, "
				"and it cannot ask you anything. Restart that session, or run /reload-plugins in it."
			)
		except Exception as exc:
			await logger.surface_error(f"missing_session_id_notice_failed: {exc}")

	require_session = require_cli_session_id(on_missing=_note_missing_id)

	def _touch_sessions(handler):
		# MCP-call safety net: any switchboard call from a session the registry
		# has never seen (old plugin, missed SessionStart) upserts it, and every
		# call refreshes cwd - the registry's only cwd source besides SessionStart.
		# Sender is NOT extracted here: its positional slot varies per tool (it is
		# args[0] for message_and_await_agent but args[1] for ask_human), so the
		# registry learns the display name from the membership paths instead.
		@wraps(handler)
		async def wrapped(*args, cli_session_id=None, cwd=None, **kwargs):
			if cli_session_id and session_registry is not None:
				session_registry.touch_mcp(cli_session_id, cwd=cwd or "")
				await revive_member(registry, session_registry, backend, logger, cli_session_id, trigger="tool_call")
			return await handler(*args, cli_session_id=cli_session_id, cwd=cwd, **kwargs)
		return wrapped

	@require_session
	@_touch_sessions
	async def notify_human(
		message: str,
		sender: str,
		title: str | None = None,
		format: str = "plain",
		*,
		suggestions: list[str] | None = None,
		cli_session_id: str,
		cwd: str,
	) -> str:
		if err := _validate_sender(sender) or _suggestions_error(suggestions, "notify_human") or _offer_error(suggestions):
			return err
		offered = clean_offered_replies(suggestions)
		from server.conversation_ops import _resolve_conversation_and_member
		conversation_id = await _resolve_conversation_and_member(
			registry, cli_session_id, cwd, sender, backend=backend,
		)
		sender = _canonical_sender(registry, conversation_id, cli_session_id, sender)
		if limiter is not None and not limiter.consume(conversation_id):
			await logger.rate_limited(conversation_id, "notify_human")
			return _rate_limit_error()
		try:
			await backend.write_conversation_message(
				conversation_id, sender, "notify", message, format=format, suggestions=offered or None, title=title, session_id=cli_session_id,
			)
			await logger.notify_sent(conversation_id, message, offered=len(offered))
			await _append_session_log(config.log_path, conversation_id, "→", message, logger)
			if not registry.global_away_mode:
				# R1 (decided 2026-06-11): the notification is delivered either
				# way, but at-desk the terminal is the canonical surface. The
				# sentinel tells the agent to route remaining output there.
				# This is routing guidance, not a failure.
				return "ERROR: John is at his desk (notification delivered to phone anyway)."
			return "ok"
		except Exception as exc:
			await logger.tool_error(None, conversation_id, str(exc))
			return f"ERROR: {exc}"

	async def _await_answer(
		future: asyncio.Future, *, conversation_id: str, request_id: str, cli_session_id: str,
		started: datetime, timeout: float, correlation,
	) -> str:
		"""ask_human's wait on a registered question and all that follows it, the
		same for a new question and an adopted one."""
		try:
			result = await asyncio.wait_for(future, timeout=timeout)
		except asyncio.TimeoutError:
			# terminate_pending pops the registry record synchronously before its
			# first await, closing the window where a just-landed answer would be
			# consumed against this already-timed-out future (REV-108). It also
			# marks the question cancelled in Firebase, which removes the
			# pending_questions record - without the cancelled flag a timed-out
			# question stays pending on the phone forever (H05).
			popped = False
			record = registry.find_by_request_id(conversation_id, request_id)
			if record is not None:
				popped = await terminate_pending(registry, backend, logger, record)
			await logger.timeout(request_id, conversation_id, config.timeout_seconds)
			if popped:
				try:
					await backend.send_timeout_followup(
						request_id, conversation_id, config.timeout_seconds, correlation,
					)
				except Exception as exc:
					await logger.surface_error(f"timeout_followup_failed: {exc}", correlation=str(correlation))
			return _envelope("timeout")
		except asyncio.CancelledError:
			# See ask_human's own cancel arm re: shielding. This is the live cancel-from-MCP
			# path that the user observes when pressing Esc on the tool call.
			# A service stop cancels the call the same way; then the question
			# is left as it stands (its card and pending_questions record), so
			# hydration parks it after the restart instead of cancelling it.
			stopping = stop is not None and stop.requested
			with anyio.CancelScope(shield=True):
				if not stopping:
					record = registry.find_by_request_id(conversation_id, request_id)
					if record is not None:
						await terminate_pending(registry, backend, logger, record)
					else:
						await _safe_mark_cancelled(backend, conversation_id, request_id, logger)
				await logger.info(
					f"ask_human_cancelled: request_id={request_id} conversation_id={conversation_id} "
					f"stopping={stopping} stop_age_ms={stop.age_ms() if stopping else None}"
				)
			if session_registry is not None:
				session_registry.mark_wait_cancelled(cli_session_id)
			raise
		except Exception as exc:
			await logger.tool_error(request_id, conversation_id, str(exc))
			record = registry.find_by_request_id(conversation_id, request_id)
			if record is not None:
				await terminate_pending(registry, backend, logger, record)
			return f"ERROR: {exc}"

		# Terminal sentinels, not answers: force-end/combine resolve the pending
		# future with the __CONVERSATION_ENDED__ sentinel (T-145), a newer ask
		# from this same session resolves it with __SUPERSEDED__ (REV-106), and
		# the session sweep resolves it with __PARKED__ when the session looks
		# gone. Hand the envelope straight back and skip the answered-path side
		# effects: the terminating path (or the superseding asker's
		# _safe_mark_cancelled) already cleaned up Firebase, and a parked
		# question's card and pending_questions record must stay answerable.
		if isinstance(result, str) and (
			result.startswith("__CONVERSATION_ENDED__") or result in (SUPERSEDED_SENTINEL, PARKED_SENTINEL)
		):
			return _terminal_envelope(result)

		# Successful resolution: clear the pending_questions record (read by
		# the startup sweep). answered_question_msg_ids is NOT written: the
		# phone derives answered-state from message flags, so that subtree had
		# no reader (F-66/F-73, decided 2026-06-13).
		_spawn_bg(
			backend.remove_pending_question_record(conversation_id, request_id),
			label=f"fb_remove_pending_question:resolved:{conversation_id}:{request_id}",
		)

		await _append_session_log(config.log_path, conversation_id, "←", result, logger)
		duration_ms = int((datetime.now(timezone.utc) - started).total_seconds() * 1000)
		# correlation is always a plain conv-<uuid> string post-D4, so source
		# classification never resolves to anything but "unknown"; inline it.
		await logger.request_resolved(
			request_id, conversation_id, response_text=result, source="unknown", duration_ms=duration_ms,
		)
		return result

	@require_session
	@_touch_sessions
	async def ask_human(
		question: str,
		sender: str,
		title: str | None = None,
		format: str = "plain",
		suggestions: list[str] | None = None,
		background: bool = False,
		*,
		cli_session_id: str,
		cwd: str,
		request_id: str | None = None,
	) -> str:
		"""request_id is for server/held_questions.py alone: it names a question
		that a later call may come back to. The MCP tool does not offer it."""
		if err := _validate_sender(sender) or _suggestions_error(suggestions, "ask_human"):
			return err
		# Defensive (T-145): a session still bound to an Ended conversation (the
		# race window after force-end resolved its future but before
		# session-fallback rebinds it) must not register a new pending question
		# or mint orphan state. Return the terminal sentinel so the agent stops
		# instead of re-stranding or re-adding itself to a dead conversation.
		bound_id = registry.session_to_conversation_id.get(cli_session_id)
		if bound_id is not None:
			bound_conv = registry.conversations.get(bound_id)
			if bound_conv is not None and bound_conv.state == "ended":
				# Self-heal (REV-103): replace or clear the stale binding so the
				# NEXT call routes correctly; this call still reports the ended
				# conversation truthfully.
				from server.session_fallback import apply_fallback
				apply_fallback(registry, cli_session_id, backend=backend)
				return _envelope("conversation_ended", cause="force-ended")
		from server.conversation_ops import _resolve_conversation_and_member
		conversation_id = await _resolve_conversation_and_member(
			registry, cli_session_id, cwd, sender, backend=backend,
		)
		# Attribute the question (and key the pending) under the member's
		# disambiguated sender, not the raw agent-supplied name, so two agents
		# sharing a name don't collide on the pending key and cancel each other.
		sender = _canonical_sender(registry, conversation_id, cli_session_id, sender)

		if request_id is not None:
			if registry.held_questions is not None and registry.held_questions.is_over(request_id):
				# Answered or withdrawn while this call was on its way here, or the
				# service is stopping. Asking would post a card nobody waits for;
				# the next request gets the reply.
				return _envelope("parked")
			# In whichever conversation holds the card: a convene moves the session
			# and leaves its open question behind.
			parked = next((
				p for p in registry.all_pending()
				if p.request_id == request_id and p.cli_session_id == cli_session_id and p.future is None and not p.background
			), None)
			if parked is not None:
				if not registry.global_away_mode:
					await terminate_pending(registry, backend, logger, parked)
					return _AT_DESK_ERROR
				future = registry.unpark(parked)
				age = (datetime.now(timezone.utc) - parked.started_at).total_seconds()
				return await _await_answer(
					future, conversation_id=parked.conversation_id, request_id=request_id, cli_session_id=cli_session_id,
					started=parked.started_at, timeout=max(1.0, config.timeout_seconds - age), correlation=parked.conversation_id,
				)

		if limiter is not None and not limiter.consume(conversation_id):
			await logger.rate_limited(conversation_id, "ask_human")
			return _rate_limit_error()

		if background:
			if not registry.global_away_mode:
				# At-desk: a background asker must not fall back to blocking -
				# it states the question and keeps working, unlike the blocking
				# sentinel below which tells the agent to ask via the terminal.
				try:
					await backend.write_conversation_message(
						conversation_id, sender, "notify", question, format=format, title=title, session_id=cli_session_id,
					)
					await logger.notify_sent(conversation_id, question)
					await _append_session_log(config.log_path, conversation_id, "→", question, logger)
				except Exception as exc:
					await logger.tool_error(None, conversation_id, str(exc))
				return "ERROR: John is at his desk. State your question in the terminal and continue working."
			# Capture the slot's pre-append question text before add_background
			# mutates it in memory, so a later Firebase failure can roll the
			# growth back (see the except arm below).
			existing_background = next(
				(p for p in registry.pending_for_conversation(conversation_id)
				 if p.background and p.cli_session_id == cli_session_id),
				None,
			)
			prior_question = existing_background.question if existing_background is not None else None
			request_id = _new_request_id()
			slot_request_id, appended = registry.add_background(
				conversation_id, cli_session_id, sender, request_id, question=question,
			)
			try:
				# Awaited (not _spawn_bg'd) unlike the blocking path below: there
				# is no live future racing the answer here, so a Firebase failure
				# should surface through the except arm as an ERROR return rather
				# than leave a phantom card on John's phone.
				_correlation, msg_id = await backend.write_conversation_message(
					conversation_id, sender, "question", question,
					request_id=slot_request_id, format=format, suggestions=suggestions, title=title, session_id=cli_session_id,
				)
				record = registry.find_by_request_id(conversation_id, slot_request_id)
				if record is None:
					# Answered or drained mid-write; delivery already handled it.
					await logger.info(f"background_ask_resolved_mid_write: request_id={slot_request_id}")
					return _envelope("pending", request_id=slot_request_id)
				if not appended:
					record.msg_id = msg_id
					await backend.add_pending_question_record(
						conversation_id, slot_request_id,
						sender=sender, msg_id=msg_id,
						question_text=question, suggestions=suggestions,
						cli_session_id=cli_session_id,
						asked_at=datetime.now(timezone.utc).isoformat(),
						background=True,
					)
				else:
					await backend.update_pending_question_text(conversation_id, slot_request_id, record.question)
				await logger.request_created(slot_request_id, conversation_id, question)
				await _append_session_log(config.log_path, conversation_id, "→", question, logger)
			except Exception as exc:
				await logger.tool_error(slot_request_id, conversation_id, str(exc))
				fail_record = registry.find_by_request_id(conversation_id, slot_request_id)
				if fail_record is not None and not appended:
					await terminate_pending(registry, backend, logger, fail_record)
				# Roll back the synchronous in-memory append: memory and the
				# persisted record must not diverge, and a retry must not
				# double-append on top of a growth that never reached Firebase.
				if fail_record is not None and appended and prior_question is not None:
					fail_record.question = prior_question
				return f"ERROR: {exc}"
			return _envelope("pending", request_id=slot_request_id)

		# At-desk redirect: when away mode is OFF, John is at his desk
		# watching the terminal. Don't block the agent for 24h — write the
		# question to the phone as a one-way notify (so it's still surfaced)
		# and return the documented sentinel so the agent can repeat the
		# question in the terminal where John is actually watching.
		if not registry.global_away_mode:
			try:
				await backend.write_conversation_message(
					conversation_id, sender, "notify", question,
					format=format, title=title, session_id=cli_session_id,
				)
				await logger.notify_sent(conversation_id, question)
				await _append_session_log(config.log_path, conversation_id, "→", question, logger)
			except Exception as exc:
				await logger.tool_error(None, conversation_id, str(exc))
				# Even if the Firebase write fails, return the at-desk sentinel:
				# the agent's next action should still be to ask John in the
				# terminal, not to surface a backend error.
			return _AT_DESK_ERROR

		request_id = request_id or _new_request_id()
		started = datetime.now(timezone.utc)
		correlation = None
		# Register BEFORE the question write. registry.add is synchronous, so
		# there is no await between the away-mode gate above and the moment the
		# correlation exists - an answer arriving the instant the question
		# renders always finds the pending (the old order registered only after
		# the full write incl. unread bump, meta update, and FCM send, and a
		# fast answer was discarded as an unknown correlation while the asker
		# blocked for the full timeout). msg_id is patched right after the
		# write returns; until then a delivered reply just loses its
		# attached_to_msg_id splice (cosmetic).
		future, prior_request_id = registry.add(
			conversation_id=conversation_id, cli_session_id=cli_session_id, sender=sender,
			request_id=request_id, msg_id=None, question=question, return_superseded=True,
		)
		try:
			correlation, msg_id = await backend.write_conversation_message(
				conversation_id, sender, "question", question,
				request_id=request_id, format=format, suggestions=suggestions, title=title, session_id=cli_session_id,
			)
			record = registry.find_by_request_id(conversation_id, request_id)
			if record is not None:
				record.msg_id = msg_id
			if prior_request_id is not None:
				await _safe_mark_cancelled(backend, conversation_id, prior_request_id, logger)
			# REV-002 defense-in-depth: with the pending registered before the
			# write, an away-exit drain that runs while this ask is suspended
			# in the write always snapshots this record and resolves it (the
			# wait_for below then returns John's bulk text immediately). This
			# re-check only matters if the drain itself crashed mid-resolve:
			# gone at-desk with our future still unsettled means nothing will
			# ever resolve it, so withdraw the pending (pop + Firebase cancel,
			# the phone question greys out) and take the same at-desk redirect
			# the gate would have taken. Placed before the pending-record
			# spawn so a withdrawn ask never writes one.
			if not registry.global_away_mode and not future.done():
				if record is not None:
					await terminate_pending(registry, backend, logger, record)
				await logger.info(
					f"ask_human_at_desk_after_add: request_id={request_id} conversation_id={conversation_id}"
				)
				return _AT_DESK_ERROR
			# Persist pending_questions record per 2026-05-19 spec lines 349-355.
			# Gated on the future still being open: an ask already answered
			# mid-write, superseded, or drain-resolved must not spawn a phone
			# record that races the resolution's own cleanup.
			if not future.done():
				_spawn_bg(
					backend.add_pending_question_record(
						conversation_id, request_id,
						sender=sender, msg_id=msg_id,
						question_text=question, suggestions=suggestions,
						cli_session_id=cli_session_id, asked_at=started.isoformat(),
					),
					label=f"fb_add_pending_question:{conversation_id}:{request_id}",
				)
			await logger.request_created(request_id, conversation_id, question)
			await _append_session_log(config.log_path, conversation_id, "→", question, logger)
		except asyncio.CancelledError:
			# Shield cleanup against re-cancellation: MCP's responder.cancel()
			# leaves the surrounding anyio CancelScope in a sustained cancelled
			# state, so any subsequent await is also a checkpoint that re-raises
			# CancelledError. Without this shield, the Firebase cleanup below
			# never completes and the question stays cancelled=false.
			with anyio.CancelScope(shield=True):
				cancel_record = registry.find_by_request_id(conversation_id, request_id)
				if cancel_record is not None:
					await terminate_pending(registry, backend, logger, cancel_record)
				else:
					# Record already superseded or terminated during the write;
					# the question message may still exist.
					await _safe_mark_cancelled(backend, conversation_id, request_id, logger)
			raise
		except Exception as exc:
			await logger.tool_error(request_id, conversation_id, str(exc))
			# Compensating cleanup: the pending was registered before the
			# write, so a failed write must withdraw it through the single
			# terminal owner (mark_question_cancelled no-ops safely when the
			# question message never landed).
			fail_record = registry.find_by_request_id(conversation_id, request_id)
			if fail_record is not None:
				await terminate_pending(registry, backend, logger, fail_record)
			# registry.add already popped any superseded prior in-memory, but the
			# write threw before the success-path prior-cancel ran; cancel the
			# prior's Firebase question card here too so it does not linger
			# orphaned until the retention sweep.
			if prior_request_id is not None:
				await _safe_mark_cancelled(backend, conversation_id, prior_request_id, logger)
			return f"ERROR: {exc}"

		return await _await_answer(
			future, conversation_id=conversation_id, request_id=request_id, cli_session_id=cli_session_id,
			started=started, timeout=config.timeout_seconds, correlation=correlation,
		)

	@require_session
	@_touch_sessions
	async def send_document_human(
		path: str,
		sender: str,
		title: str | None = None,
		caption: str | None = None,
		*,
		cli_session_id: str,
		cwd: str,
		content_base64: str | None = None,
		content_path: str | None = None,
		_cwd_path: Path | None = None,
	) -> str:
		if err := _validate_sender(sender):
			return err
		from server.conversation_ops import _resolve_conversation_and_member
		conversation_id = await _resolve_conversation_and_member(
			registry, cli_session_id, cwd, sender, backend=backend,
		)
		sender = _canonical_sender(registry, conversation_id, cli_session_id, sender)
		resolved: Path | None = None
		content: bytes | None = None
		try:
			if content_base64 is None:
				# Path validation: resolve against the agent's actual filesystem cwd.
				_cwd = _cwd_path if _cwd_path is not None else Path(cwd)
				resolved = _validate_path(path, cwd=_cwd, roots=config.document_roots)
				name, source = resolved.name, str(resolved)
			else:
				# The mod resolved and read the file inside the session (a WSL
				# session's files are invisible to this LocalSystem service), so
				# nothing is read from disk here.
				name, content = _validate_content(content_path, content_base64)
				source = content_path
		except ValueError as exc:
			await logger.tool_error(None, conversation_id, str(exc))
			return f"ERROR: {exc}"

		if limiter is not None and not limiter.consume(conversation_id):
			await logger.rate_limited(conversation_id, "send_document_human")
			return _rate_limit_error()

		try:
			if resolved is not None:
				size_bytes = resolved.stat().st_size
				sha256 = await _sha256_hex(resolved)
			else:
				size_bytes = len(content)
				sha256 = hashlib.sha256(content).hexdigest()
			await backend.write_conversation_message(
				conversation_id, sender, "document",
				caption or name,
				url=str(resolved) if resolved is not None else None,
				filename=name,
				title=title,
				content=content,
				session_id=cli_session_id,
			)
		except Exception as exc:
			await logger.tool_error(None, conversation_id, str(exc))
			return f"ERROR: {exc}"

		try:
			await logger.document_sent(conversation_id, source, size_bytes, sha256, caption)
		except Exception as exc:
			await logger.surface_error(f"document_audit_failed: {exc}")
		entry = f"[document: {name}] {caption}" if caption else f"[document: {name}]"
		await _append_session_log(config.log_path, conversation_id, "→", entry, logger)
		return "ok"

	@require_session
	@_touch_sessions
	async def message_and_await_agent(
		sender: str,
		message: str | None = None,
		title: str | None = None,
		timeout_seconds: float | None = None,
		*,
		cli_session_id: str,
		cwd: str,
	) -> str:
		if err := _validate_sender(sender):
			return err
		if not message:
			return "ERROR: message is required. The 'listen without speaking' use case is join_conversation()."

		from server.conversation_ops import _resolve_conversation_and_member
		conversation_id = await _resolve_conversation_and_member(
			registry, cli_session_id, cwd, sender, backend=backend, mint_if_unbound=False,
		)
		if conversation_id is None:
			return "ERROR: not in any conversation. End your turn."
		conv = registry.conversations.get(conversation_id)
		if conv is None:
			return "ERROR: bound conversation no longer exists."

		caller_member = conv.members_active.get(cli_session_id)
		if caller_member is None:
			return "ERROR: session bound to conversation but not a member."

		# REV-109: consume the same per-conversation bucket the other tools use,
		# but degrade by suppressing the FCM push instead of rejecting - a collab
		# ping-pong storm must not break the wake protocol, only stop buzzing
		# the phone past the limit. The message still writes and wakes peers.
		suppress_push = False
		if limiter is not None and not limiter.consume(conversation_id):
			await logger.rate_limited(conversation_id, "message_and_await_agent")
			suppress_push = True

		from server.conversation_ops import _peers_payload, _wake_one_from
		import time

		# Computed before any side effect: float(requested) raises on garbage
		# input, and a raise after the wait entry is queued would strand a live
		# entry that a later peer wake resolves into the void (fix round, 2026-07-27).
		effective_timeout = _clamp_wait_timeout(timeout_seconds, config.timeout_seconds)

		wait_entry = None
		async with conv.lock:
			# Append speak event to the conversation log
			now_ts = time.time()
			speak_msg = {
				"seq": len(conv.messages),
				"sender": caller_member.sender,
				"type": "agent_msg",
				"text": message,
				"timestamp": datetime.now(timezone.utc).isoformat(),
				"title": title,
			}
			conv.messages.append(speak_msg)
			conv.last_activity_at = now_ts
			caller_member.last_spoke_at = now_ts
			if title is not None:
				# An agent-supplied title is a choice, not a placeholder: mark it
				# explicit so the session-title sync stops overwriting.
				conv.title = title
				conv.title_source = "explicit"
				_spawn_bg(
					backend.write_conversation_title(conversation_id, title, "explicit"),
					label=f"fb_write_title:{conversation_id}",
				)

			# Write to /messages/<id>
			_spawn_bg(
				backend.write_conversation_message(
					conversation_id, caller_member.sender, "agent_msg", message,
					format="markdown", title=title, suppress_push=suppress_push, session_id=cli_session_id,
				),
				label=f"fb_write_agent_msg:{conversation_id}:{caller_member.sender}",
			)
			_spawn_bg(
				backend.set_conversation_last_activity(conversation_id, now_ts),
				label=f"fb_last_activity:{conversation_id}",
			)

			# Supersede any parked wait this session already holds (mirrors
			# ask_human REV-106): resolve rather than cancel, so the superseded
			# coroutine returns {"status":"superseded"} instead of surfacing a
			# transport-level cancel its client would retry.
			# ORDER IS LOAD-BEARING: this loop must run BEFORE _wake_one_from
			# below. Reversed, the wake resolves the caller's own stale entry with
			# the caller's own message, and nothing else catches the reorder.
			superseded_any = False
			for entry in list(conv.wait_queue):
				if entry["member"].cli_session_id == cli_session_id and not entry["future"].done():
					conv.wait_queue.remove(entry)
					entry["future"].set_result(SUPERSEDED_SENTINEL)
					superseded_any = True

			# Wake FIFO-oldest waiter (if any); no-op on an empty queue, so a solo
			# speaker simply parks here until a peer joins and replies.
			_wake_one_from(conv)

			future = asyncio.get_event_loop().create_future()
			wait_entry = {
				"member": caller_member,
				"future": future,
				"waiting_kind": "msg_and_await",
				"block_position": time.monotonic(),
			}
			conv.wait_queue.append(wait_entry)
			# SUPERSEDED_SENTINEL carries no log, so a superseded entry's owed delta
			# transfers to this new wait; advancing here would burn it unrecoverably.
			# Over-delivery is benign (repo precedent REV-111/F-70 likewise delivers
			# before advancing).
			if not superseded_any:
				caller_member.last_seen_seq = len(conv.messages)

		# Lock released; now wait
		try:
			result = await asyncio.wait_for(future, timeout=effective_timeout)
			# Combine may have migrated this session while it was parked; the
			# pre-park capture would report the ended source room and an empty
			# peers list (which D7's last-agent rule tells the agent to act on).
			current_id = registry.session_to_conversation_id.get(cli_session_id) or conversation_id
			current_conv = registry.conversations.get(current_id) or conv
			return _wrap_wait_result(current_id, result, peers=_peers_payload(current_conv, cli_session_id))
		except asyncio.TimeoutError:
			async with conv.lock:
				if wait_entry in conv.wait_queue:
					conv.wait_queue.remove(wait_entry)
			return _envelope("timeout")
		except asyncio.CancelledError:
			async with conv.lock:
				if wait_entry in conv.wait_queue:
					conv.wait_queue.remove(wait_entry)
			if session_registry is not None:
				session_registry.mark_wait_cancelled(cli_session_id)
			raise

	@require_session
	@_touch_sessions
	async def post_agent_message(
		sender: str,
		message: str,
		title: str | None = None,
		*,
		cli_session_id: str,
		cwd: str,
	) -> str:
		if err := _validate_sender(sender):
			return err
		if not message:
			return "ERROR: message is required."
		# Same entry resolution as message_and_await_agent: the resolver heals the
		# fresh-spawn state (bound but memberless) by adding the member; the guards
		# below are defensive residue, mirroring handlers.py:553-561.
		from server.conversation_ops import _resolve_conversation_and_member
		conversation_id = await _resolve_conversation_and_member(
			registry, cli_session_id, cwd, sender, backend=backend, mint_if_unbound=False,
		)
		if conversation_id is None:
			return "ERROR: not in any conversation. End your turn."
		conv = registry.conversations.get(conversation_id)
		if conv is None:
			return "ERROR: bound conversation no longer exists."
		caller_member = conv.members_active.get(cli_session_id)
		if caller_member is None:
			return "ERROR: session bound to conversation but not a member."

		# Same bucket and degrade-to-suppression semantics as message_and_await_agent
		# (REV-109); the at-desk FCM gate in the backend handles away-off silencing.
		suppress_push = False
		if limiter is not None and not limiter.consume(conversation_id):
			await logger.rate_limited(conversation_id, "post_agent_message")
			suppress_push = True

		from server.conversation_ops import _compose_wake_payload, _peers_payload, _wake_one_from
		import time

		async with conv.lock:
			now_ts = time.time()
			# Captured under the lock: the Firebase write below is awaited after
			# release, and a rename landing in that gap must not persist a sender
			# that disagrees with conv.messages and the returned peers/log.
			sender_name = caller_member.sender
			speak_msg = {
				"seq": len(conv.messages),
				"sender": sender_name,
				"type": "agent_msg",
				"text": message,
				"timestamp": datetime.now(timezone.utc).isoformat(),
				"title": title,
			}
			conv.messages.append(speak_msg)
			conv.last_activity_at = now_ts
			caller_member.last_spoke_at = now_ts
			if title is not None:
				# An agent-supplied title is a choice, not a placeholder: mark it
				# explicit so the session-title sync stops overwriting.
				conv.title = title
				conv.title_source = "explicit"
				_spawn_bg(
					backend.write_conversation_title(conversation_id, title, "explicit"),
					label=f"fb_write_title:{conversation_id}",
				)
			_spawn_bg(
				backend.set_conversation_last_activity(conversation_id, now_ts),
				label=f"fb_last_activity:{conversation_id}",
			)
			_wake_one_from(conv, exclude_cli_session_id=cli_session_id)
			log = _compose_wake_payload(conv, caller_member, "msg_and_await")
			caller_member.last_seen_seq = len(conv.messages)
			peers = _peers_payload(conv, cli_session_id)

		# Awaited, not backgrounded, so the envelope can carry the Firebase msg_id.
		# A write failure is non-fatal (the in-memory append and peer wake already
		# succeeded; a hard ERROR would invite a double-post) but honest: the ok
		# envelope carries write_failed=true instead of silently dropping msg_id.
		msg_id = None
		write_failed = False
		try:
			_correlation, msg_id = await backend.write_conversation_message(
				conversation_id, sender_name, "agent_msg", message,
				format="markdown", title=title, suppress_push=suppress_push, session_id=cli_session_id,
			)
		except Exception as exc:
			write_failed = True
			await logger.surface_error(f"post_agent_message_write_failed: {exc}")
		await logger.info(f"post_agent_message: conv_id={conversation_id} sender={sender_name}")
		return _envelope(
			"ok", conversation_id=conversation_id, msg_id=msg_id, log=log or None,
			peers=peers, write_failed=write_failed or None,
		)

	@require_session
	@_touch_sessions
	async def lookup_conversation_ids(
		cwd_filter: str | None = None,
		sender_contains: str | None = None,
		title_contains: str | None = None,
		*,
		cli_session_id: str,
		cwd: str,
	) -> str:
		"""Returns an ok envelope carrying rows of matching active conversation metadata.
		At least one of cwd_filter, sender_contains, title_contains must be supplied."""
		if not any([cwd_filter, sender_contains, title_contains]):
			return "ERROR: at least one of cwd_filter, sender_contains, title_contains is required"
		results = []
		for conv_id, conv in registry.conversations.items():
			if conv.state != "active":
				continue
			if title_contains and title_contains.lower() not in conv.title.lower():
				continue
			if sender_contains:
				if not any(sender_contains.lower() in m.sender.lower() for m in conv.members_active.values()):
					continue
			if cwd_filter:
				if not any(cwd_filter.lower() == m.cwd.lower() for m in conv.members_active.values()):
					continue
			results.append({
				"conversation_id": conv_id,
				"title": conv.title,
				"last_activity_at": conv.last_activity_at,
				"created_at": conv.created_at,
				"origin": conv.origin,
				"members": [
					{"sender": m.sender, "state": "alive" if m.alive else "dormant"}
					for m in conv.members_active.values()
				],
			})
		results.sort(key=lambda row: row["last_activity_at"], reverse=True)
		await logger.info(f"lookup_conversation_ids: matched={len(results)}")
		return _envelope("ok", conversations=results)

	@require_session
	@_touch_sessions
	async def leave_conversation(
		sender: str,
		parting_message: str,
		*,
		cli_session_id: str,
		cwd: str,
	) -> str:
		if err := _validate_sender(sender):
			return err
		if not parting_message:
			return "ERROR: parting_message is required."
		from server.conversation_ops import _wake_one_from
		from server.session_fallback import apply_fallback
		import time as _time

		conv_id = registry.session_to_conversation_id.get(cli_session_id)
		if conv_id is None:
			return "ERROR: not in any conversation."
		conv = registry.conversations.get(conv_id)
		if conv is None:
			return "ERROR: bound conversation no longer exists."

		async with conv.lock:
			caller_member = conv.members_active.get(cli_session_id)
			if caller_member is None:
				return "ERROR: session bound to conversation but not a member."

			# Append parting message
			now_ts = _time.time()
			parting_msg = {
				"seq": len(conv.messages),
				"sender": caller_member.sender,
				"type": "parting",
				"text": parting_message,
				"timestamp": now_iso(),
			}
			conv.messages.append(parting_msg)
			conv.last_activity_at = now_ts

			# Write parting to /messages/<id>
			_spawn_bg(
				backend.write_conversation_message(
					conv_id, caller_member.sender, "parting", parting_message, format="plain", session_id=cli_session_id,
				),
				label=f"fb_write_parting_msg:{conv_id}:{caller_member.sender}",
			)

			# Remove from members_active; add to members_history
			caller_member.left_at = now_ts
			old_sender = caller_member.sender
			del conv.members_active[cli_session_id]
			conv.members_history.append(caller_member)
			# Persist members_history entry so it survives restart
			_spawn_bg(
				backend.write_conversation_member_history(conv_id, caller_member),
				label=f"fb_write_member_history:{conv_id}:{caller_member.sender}",
			)

			# Wake FIFO-oldest (so peer gets the parting)
			_wake_one_from(conv)

			# Check terminal state: no alive members AND no dormant members → end conv
			has_dormant = any(not m.alive for m in conv.members_active.values())
			has_alive = any(m.alive for m in conv.members_active.values())
			conv_ended = not has_alive and not has_dormant
			if conv_ended:
				conv.state = "ended"
				conv.ended_at = now_ts

			# Firebase writes for new /conversations/<id>/... schema
			_spawn_bg(
				backend.remove_conversation_member(conv_id, old_sender),
				label=f"fb_remove_member:{conv_id}:{old_sender}",
			)
			_spawn_bg(
				backend.set_conversation_last_activity(conv_id, now_ts),
				label=f"fb_last_activity:{conv_id}",
			)
			if conv_ended:
				_spawn_bg(
					backend.set_conversation_state(conv_id, "ended", ended_at=conv.ended_at),
					label=f"fb_set_state:{conv_id}:ended",
				)

		# Apply session-fallback OUTSIDE the lock (it may touch other conversations)
		apply_fallback(registry, cli_session_id, backend=backend)
		await logger.info(f"leave_conversation: conv_id={conv_id} sender={sender}")
		return _envelope("ok", conversation_id=conv_id)

	@require_session
	@_touch_sessions
	async def set_away_mode(
		value: bool,
		*,
		cli_session_id: str,
		cwd: str,
	) -> str:
		"""Flip the away_mode flag. Persisted to Firebase under /global_settings/away_mode."""
		if not isinstance(value, bool):
			return "ERROR: value must be a boolean"
		from server.gateway.bulk_respond import BACK_AT_DESK_REPLY, _apply_bulk_respond_decision, clear_unread_after_exit
		# Flip the in-memory flag FIRST (synchronous, before any await). The
		# bulk-resolve below has await points; if the flag were still True across
		# them, a concurrently-arriving ask_human would pass the at-desk gate and
		# register a new pending the snapshot does not cover, stranding it until
		# the 24h timeout. Flipping first makes any such call take the at-desk
		# redirect instead. Firebase persistence still happens after.
		registry.global_away_mode = value
		resolved = 0
		if value is False:
			pendings = registry.all_pending()
			if pendings:
				before = registry.pending_count
				# Decided 2026-06-11 (P1-8): exiting away mode from the tool
				# side resolves every pending ask_human with the at-desk
				# notice, so blocked askers wake in their own terminals (the
				# canonical at-desk surface, consistent with R1) instead of
				# blocking until the 24h timeout. Same bulk entry point as the
				# phone's exit modal.
				try:
					await _apply_bulk_respond_decision(
						registry, backend, logger,
						decision="send_default",
						default_text=BACK_AT_DESK_REPLY,
						session_registry=session_registry,
					)
					resolved = before - registry.pending_count
				except Exception as exc:
					await logger.surface_error(f"set_away_mode_bulk_resolve_failed: {exc}")
		try:
			if hasattr(backend, "set_global_away_mode"):
				await backend.set_global_away_mode(value)
		except Exception as exc:
			# Persist failed: the in-memory flag is set but the phone's
			# Firebase-read pill will not see it until restart (registry/phone
			# split-brain). Surface ERROR so the caller knows (F-67, decided
			# 2026-06-13).
			await logger.surface_error(f"set_away_mode_persist_failed: {exc}")
			return f"ERROR: away_mode set in memory but Firebase persist failed: {exc}"
		if value is False:
			_spawn_bg(clear_unread_after_exit(backend, logger), label="fb_clear_unread_counts")
		await logger.info(f"set_away_mode: value={value} resolved={resolved}")
		if value is False and resolved:
			return f"ok. away_mode=False ({resolved} pending question(s) resolved with the at-desk notice)"
		return f"ok. away_mode={value}"

	@require_session
	@_touch_sessions
	async def combine_conversations(
		source_id: str,
		target_id: str,
		*,
		cli_session_id: str,
		cwd: str,
	) -> str:
		from server.conversation_ops import _perform_combine
		from pathlib import Path

		pending_dir = None
		if hasattr(config, "log_path") and config.log_path:
			pending_dir = Path(config.log_path).parent
		result = await _perform_combine(registry, source_id, target_id, logger, pending_dir, backend=backend)
		if result.startswith("ERROR"):
			return result
		await logger.info(f"combine_conversations: source={source_id} target={target_id}")
		return _envelope("ok", source=source_id, target=target_id, detail=result)

	@require_session
	@_touch_sessions
	async def join_conversation(
		sender: str,
		ref: str | None = None,
		title: str | None = None,
		*,
		cli_session_id: str,
		cwd: str,
	) -> str:
		if err := _validate_sender(sender):
			return err
		from server.conversation_ops import (
			_add_member,
			_compose_wake_payload,
			_create_active_conversation_for,
			_migrate_member,
			_peers_payload,
		)

		bound_id = registry.session_to_conversation_id.get(cli_session_id)

		if ref is not None:
			target = registry.conversations.get(ref)
			if target is None or target.state != "active":
				return f"ERROR: conversation {ref} not found or not Active."
			target_id = ref
		else:
			# Ref-less join from a bound session rejoins the bound conversation
			# (REV-110): the candidate rule is never consulted, so a freshly
			# spawned agent's reflexive join lands exactly where the spawn put
			# it instead of being hijacked into another room. A binding to an
			# Ended/missing conversation is stale - apply fallback first (the
			# same self-heal as the ask_human T-145 guard), then honor whatever
			# binding remains; if none, fall through to candidate/mint, which
			# now genuinely mints (the stale binding was just cleared, so
			# _create_active_conversation_for cannot short-circuit to it).
			target_id = None
			if bound_id is not None:
				bound_conv = registry.conversations.get(bound_id)
				if bound_conv is not None and bound_conv.state == "active":
					target_id = bound_id
				else:
					from server.session_fallback import apply_fallback
					apply_fallback(registry, cli_session_id, backend=backend)
					target_id = registry.session_to_conversation_id.get(cli_session_id)
			if target_id is None:
				from server.conversation_ops import _find_join_candidate
				candidate = _find_join_candidate(registry, time.time())
				if candidate is not None:
					target_id = candidate.id
				else:
					conv_id = await _create_active_conversation_for(
						registry, cli_session_id, cwd, sender, backend=backend, title=title, origin="join",
					)
					await logger.info(f"join_conversation: minted conv_id={conv_id} sender={sender} origin=join")
					return _envelope("ok", conversation_id=conv_id, minted=True, sender=sender, peers=[])

		# bound_id may be stale after the branch above (fallback may have
		# rebound the session): re-read so bound_id == target_id routes to
		# ensure-membership below rather than the migrate branch.
		bound_id = registry.session_to_conversation_id.get(cli_session_id)

		conv = registry.conversations[target_id]
		already_member = False

		if bound_id == target_id:
			if cli_session_id in conv.members_active:
				already_member = True
			else:
				async with conv.lock:
					if cli_session_id not in conv.members_active:
						await _add_member(registry, target_id, cli_session_id, sender, cwd, backend=backend)
		elif bound_id is not None:
			source = registry.conversations.get(bound_id)
			if source is None:
				async with conv.lock:
					await _add_member(registry, target_id, cli_session_id, sender, cwd, backend=backend)
			else:
				locks = sorted([source, conv], key=lambda c: c.id)
				async with locks[0].lock, locks[1].lock:
					await _migrate_member(registry, bound_id, target_id, cli_session_id, sender, cwd, backend=backend)
		else:
			async with conv.lock:
				await _add_member(registry, target_id, cli_session_id, sender, cwd, backend=backend)

		member = conv.members_active.get(cli_session_id)
		if member is None:
			return "ERROR: join failed: session is not a member after join."
		# Unseen history is delivered synchronously - the reason no intro-queue
		# block exists on this path. Full history for a new member (last_seen 0),
		# delta for an existing one; cursor advances so the next wake is a delta.
		log = _compose_wake_payload(conv, member, "enter")
		member.last_seen_seq = len(conv.messages)
		peers = _peers_payload(conv, cli_session_id)
		await logger.info(f"join_conversation: conv_id={target_id} sender={member.sender} already_member={already_member}")
		return _envelope(
			"ok", conversation_id=target_id, sender=member.sender, peers=peers,
			log=log or None, already_member=already_member or None,
		)

	async def handle_agent_status(session_id: str, state: str, detail: str | None) -> None:
		"""Hook-driven write. Fire-and-forget — never raises to the caller.
		Gated on away-mode: writes are only made when John is in away mode.
		At-desk events are silently dropped — when John is at the terminal he's
		reading the live conversation, not the phone status row, so the Firebase
		write would be pure cost with no observer.

		session_id is the sole routing key: it resolves conv_id + sender. If the
		session is unbound or the conversation cannot be found, the write is
		dropped — agent status outside an active conversation has nowhere to go."""
		if not registry.global_away_mode and state != "clear":
			return
		# Truncate oversized detail rather than rejecting the write.
		if detail is not None and len(detail) > 200:
			detail = detail[:200]
		# Must have session_id to resolve conv_id and sender.
		if not session_id:
			return
		conv_id = registry.session_to_conversation_id.get(session_id)
		if not conv_id or conv_id not in registry.conversations:
			return
		conv = registry.conversations[conv_id]
		member = conv.members_active.get(session_id)
		if member is None:
			return
		sender = member.sender
		try:
			await backend.write_agent_status(conv_id, sender, state, detail)
		except Exception as exc:
			await logger.surface_error(f"agent_status_backend_error: {exc}")

	@require_session
	@_touch_sessions
	async def hand_off(
		sender: str, summary: str, next_prompt: str, approved: bool, *, cli_session_id: str, cwd: str,
	) -> str:
		if err := _validate_sender(sender):
			return err
		if not summary.strip() or not next_prompt.strip():
			return "ERROR: hand_off needs both a summary and a next_prompt: they are all the fresh session will know."
		from server.conversation_ops import _resolve_conversation_and_member
		from server.handoff import refusal, summary_message
		if (reason := refusal(session_registry, cli_session_id)) is not None:
			return f"ERROR: {reason} Give John the summary and the next-session prompt instead."
		conversation_id = await _resolve_conversation_and_member(registry, cli_session_id, cwd, sender, backend=backend)
		sender = _canonical_sender(registry, conversation_id, cli_session_id, sender)
		text = summary_message(summary.strip(), next_prompt.strip(), approved=approved)
		try:
			await backend.write_conversation_message(conversation_id, sender, "notify", text, format="markdown", session_id=cli_session_id)
		except Exception as exc:
			await logger.tool_error(None, conversation_id, str(exc))
			return f"ERROR: {exc}"
		await logger.notify_sent(conversation_id, text)
		registry.handoffs[cli_session_id] = next_prompt.strip()
		session_registry.request_handoff(cli_session_id)
		return _envelope(
			"ok", conversation_id=conversation_id,
			next="End your turn now and say nothing more. This session is cleared once the turn ends, and a fresh one takes over here.",
		)

	return ToolHandlers(
		ask_human=ask_human,
		notify_human=notify_human,
		send_document_human=send_document_human,
		message_and_await_agent=message_and_await_agent,
		post_agent_message=post_agent_message,
		lookup_conversation_ids=lookup_conversation_ids,
		leave_conversation=leave_conversation,
		set_away_mode=set_away_mode,
		combine_conversations=combine_conversations,
		join_conversation=join_conversation,
		hand_off=hand_off,
		handle_agent_status=handle_agent_status,
	)
