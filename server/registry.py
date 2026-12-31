"""In-memory pending-request registry plus the Conversation routing maps.

All access happens on a single asyncio event loop, so no locking is required
on the registry dicts themselves; per-Conversation work is serialized via
each Conversation's own asyncio.Lock.

Pending requests are keyed by (conversation_id, cli_session_id) with supersede
semantics: if a new request arrives for the same (conversation_id, cli_session_id)
pair, the prior future is resolved with SUPERSEDED_SENTINEL and replaced
(REV-106; a resolve rather than a cancel, so the superseded asker's coroutine
completes normally instead of surfacing a transport-level cancel). Answers resolve by
(conversation_id, request_id), not by sender. Routing from a CLI session
to its current conversation uses session_to_conversation_id (hook-injected
cli_session_id → conv-<uuid>); cwd is informational only.

There are TWO pending maps under that same key shape, and they are deliberately
independent. _pending holds blocking asks (and hydrated parked ones) with the
supersede semantics above; _background_pending holds each session's single
non-blocking ask_human(background=true), which is future-less by construction.
Neither map ever supersedes the other, so a turn-ending blocking ask cannot
destroy an outstanding background question. A second background ask appends to
the existing record's question text and keeps its request_id, rather than
superseding it: one phone card, one reply resolving the whole slot. Every
lookup, count, and lifecycle accessor reads the union of both maps, so
background pendings are found, counted, drained and TTL-swept like any other.
"""

from __future__ import annotations

import asyncio
import collections
import logging
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Callable, Literal

# Cap on the recently-resolved memory (see Registry._recently_resolved). Bounds
# the set in a long-running process; far larger than any realistic in-flight
# replay window, and entries are human-paced (one per answered/ended question).
_RECENTLY_RESOLVED_MAX = 512

# Terminal sentinel a superseded ask_human future is resolved with. Resolving
# (not cancelling) hands the superseded asker a semantic value its handler maps
# to {"status": "superseded"}; a cancel would surface on its MCP client as a
# transport error the agent retries (REV-106).
SUPERSEDED_SENTINEL = "__SUPERSEDED__"

# Resolves a blocking ask whose session the sweep judged gone: its question was
# parked in place, so the answer arrives later as a session notice.
PARKED_SENTINEL = "__PARKED__"


@dataclass
class PendingRequest:
	conversation_id: str
	sender: str  # display attribution only, may be the disambiguated member name
	request_id: str
	future: asyncio.Future[str] | None  # None = parked (T-001): rebuilt after restart, no coroutine awaits it
	cli_session_id: str
	started_at: datetime = field(default_factory=lambda: datetime.now(timezone.utc))
	msg_id: str | None = None
	notices: list = field(default_factory=list)
	question: str | None = None
	background: bool = False
	answered: bool = False  # by an answer to it, where a message that merely closes it leaves this False


@dataclass
class ConversationMember:
	cli_session_id: str                          # primary routing key
	sender: str                                  # display name, agent-supplied
	cwd: str                                     # informational; not used for routing
	surface: Literal["windows", "wsl"]
	joined_at: float
	alive: bool = True
	session_lost_permanently: bool = False
	session_ended_at: str | None = None
	session_end_reason: str | None = None
	left_at: float | None = None
	last_seen_seq: int = 0
	last_spoke_at: float | None = None


@dataclass
class Conversation:
	id: str
	title: str
	# Provenance of `title`, and the guard the session-title sync reads
	# (conversation_ops.sync_session_titles): "default" = the creation-time
	# "sender · cwd" placeholder, "session" = a synced Claude Code session title,
	# "agent" = given by an agent: gives way to the session's title while the
	# conversation has one member, "explicit" = convene-supplied, never overwritten.
	# None on records hydrated from a pre-title_source Firebase node; the sync
	# infers a value for those rather than assuming one.
	title_source: str | None = None
	# The last title an agent gave, kept while the session's is shown: it returns
	# when a second member joins, and a lookup by title finds it meanwhile.
	agent_title: str | None = None
	state: Literal["active", "ended"] = "active"
	continued_from: str | None = None
	origin: str | None = None  # join|spawn|resume|convene|fallback; None = pre-origin record, never a join candidate
	members_active: dict = None  # dict[cli_session_id, ConversationMember]
	members_history: list = None  # list[ConversationMember]
	messages: list = None
	pending_responses: dict = None
	wait_queue: collections.deque = None
	created_at: float = 0.0
	last_activity_at: float = 0.0
	ended_at: float | None = None
	hidden: bool = False
	lock: asyncio.Lock = None

	def __post_init__(self):
		if self.members_active is None: self.members_active = {}
		if self.members_history is None: self.members_history = []
		if self.messages is None: self.messages = []
		if self.pending_responses is None: self.pending_responses = {}
		if self.wait_queue is None: self.wait_queue = collections.deque()
		if self.lock is None: self.lock = asyncio.Lock()


class Registry:
	def __init__(self) -> None:
		self._pending: dict[tuple[str, str], PendingRequest] = {}
		self._background_pending: dict[tuple[str, str], PendingRequest] = {}
		self.total_answered: int = 0
		self.sessions = None  # SessionRegistry, attached by main.py; optional for tests
		self.held_questions = None  # HeldQuestions, attached by main.py; optional for tests
		self.spawn_catalog = None  # dict from spawn_catalog.build_catalog, attached by main.py; optional for tests
		self._global_away = False
		self._away_observers: list[Callable[[bool], None]] = []
		self._pending_mirror = None
		self._session_to_conversation_id: dict[str, str] = {}
		self._session_home_conversation_id: dict[str, str] = {}
		# Handoffs waiting for their fresh session (server/handoff.py): the next step, by the old session's id.
		self.handoffs: dict[str, str] = {}
		self.lost_dormant: set[str] = set()
		self.conversations: dict[str, "Conversation"] = {}
		self._session_create_locks: dict[str, asyncio.Lock] = {}
		# Bounded memory of recently terminally-handled (conversation_id,
		# request_id) pairs. Lets dispatch distinguish a benign replay of an
		# already-delivered/ended answer (e.g. the answers-listener reconnect
		# snapshot re-enqueueing an answer whose fire-and-forget slot delete had
		# not yet committed) from a genuinely unknown correlation, so the former
		# does not trigger a false "reply withdrawn" notice to John (M3).
		self._recently_resolved: "collections.OrderedDict[tuple[str, str], None]" = collections.OrderedDict()

	def session_create_lock(self, cli_session_id: str) -> asyncio.Lock:
		"""Returns (creating if needed) the per-session lock for the auto-create-on-first-call path.
		Guards against parallel tool calls (e.g. two concurrent ask_human invocations) both creating
		a new conversation for the same session."""
		lock = self._session_create_locks.get(cli_session_id)
		if lock is None:
			lock = asyncio.Lock()
			self._session_create_locks[cli_session_id] = lock
		return lock

	@property
	def session_to_conversation_id(self) -> dict[str, str]:
		return self._session_to_conversation_id

	@property
	def session_home_conversation_id(self) -> dict[str, str]:
		return self._session_home_conversation_id

	@property
	def global_away_mode(self) -> bool:
		return self._global_away

	@global_away_mode.setter
	def global_away_mode(self, value: bool) -> None:
		self._set_away(value)

	def bind_session(self, session_id: str, conversation_id: str) -> None:
		self._session_to_conversation_id[session_id] = conversation_id
		if self.sessions is not None:
			self.sessions.set_binding(session_id, conversation_id)

	def unbind_session(self, session_id: str) -> str | None:
		prior = self._session_to_conversation_id.pop(session_id, None)
		if self.sessions is not None:
			self.sessions.set_binding(session_id, None)
		return prior

	def set_session_home(self, session_id: str, conversation_id: str) -> None:
		self._session_home_conversation_id[session_id] = conversation_id

	@property
	def pending_count(self) -> int:
		return len(self._pending) + len(self._background_pending)

	@property
	def oldest_pending_age_seconds(self) -> float | None:
		records = list(self._pending.values()) + list(self._background_pending.values())
		if not records:
			return None
		now = datetime.now(timezone.utc)
		oldest = min(r.started_at for r in records)
		return (now - oldest).total_seconds()

	@property
	def active_conversations_count(self) -> int:
		return sum(1 for c in self.conversations.values() if c.state == "active")

	def add(
		self,
		conversation_id: str,
		cli_session_id: str,
		sender: str,
		request_id: str,
		msg_id: str | None = None,
		question: str | None = None,
		return_superseded: bool = False,
	) -> asyncio.Future | tuple[asyncio.Future, str | None]:
		"""Add a pending request keyed by (conversation_id, cli_session_id). A second
		ask from the same session in the same conversation supersedes the first:
		its future is resolved with SUPERSEDED_SENTINEL (REV-106) and its request_id
		returned (when return_superseded=True) so the caller can cancel the prior
		Firebase record."""
		key = (conversation_id, cli_session_id)
		prior_request_id = None
		existing = self._pending.pop(key, None)
		if existing is not None:
			prior_request_id = existing.request_id
			if existing.future is not None and not existing.future.done():
				existing.future.set_result(SUPERSEDED_SENTINEL)
			elif self.held_questions is not None:
				self.held_questions.note_closed(existing, SUPERSEDED_SENTINEL)
			self._fire_pending_mirror(conversation_id, -1)
		future = asyncio.get_event_loop().create_future()
		self._pending[key] = PendingRequest(
			conversation_id=conversation_id,
			sender=sender,
			request_id=request_id,
			future=future,
			cli_session_id=cli_session_id,
			msg_id=msg_id,
			question=question,
		)
		if existing is not None and existing.notices:
			# Session-directed notices attached to the superseded ask carry
			# over: they belong to the session, not to the individual question.
			self._pending[key].notices = existing.notices
		self._fire_pending_mirror(conversation_id, +1)
		if return_superseded:
			return future, prior_request_id
		return future

	def find_by_request_id(self, conversation_id: str, request_id: str) -> "PendingRequest | None":
		for record in list(self._pending.values()) + list(self._background_pending.values()):
			if record.conversation_id == conversation_id and record.request_id == request_id:
				return record
		return None

	def _owning_map(self, record: "PendingRequest") -> dict:
		return self._background_pending if record.background else self._pending

	def resolve(self, conversation_id: str, request_id: str, text: str) -> str | None:
		"""Resolve the pending whose request_id matches within conversation_id.
		request_id is the lookup key, so a stale or replayed answer for a
		superseded request cannot resolve the newer pending (T-148 by construction)."""
		record = self.find_by_request_id(conversation_id, request_id)
		if record is None:
			return None
		if record.future is not None and record.future.done():
			# The awaiting coroutine's wait_for already settled (its timeout or
			# cancel raced this answer). Leave the record for that coroutine's
			# terminal arm to pop; report unresolvable so the caller takes the
			# stale-reply path instead of splicing the answer as delivered (REV-108).
			return None
		record.answered = True
		self._owning_map(record).pop((record.conversation_id, record.cli_session_id), None)
		if record.future is not None and not record.future.done():
			if record.notices:
				text = "\n\n".join([*record.notices, text])
			record.future.set_result(text)
		self.total_answered += 1
		self.remember_resolved(conversation_id, record.request_id)
		self._fire_pending_mirror(conversation_id, -1)
		return record.request_id

	def remember_resolved(self, conversation_id: str, request_id: str | None) -> None:
		"""Remember a terminally-handled (conversation_id, request_id) so a later
		replay of its answer is recognized as benign rather than treated as an
		unknown correlation (M3). Bounded LRU eviction.
		Public: terminate_pending (gateway/pending_lifecycle.py) feeds this on terminal cleanup."""
		if request_id is None:
			return
		key = (conversation_id, request_id)
		self._recently_resolved.pop(key, None)
		self._recently_resolved[key] = None
		while len(self._recently_resolved) > _RECENTLY_RESOLVED_MAX:
			self._recently_resolved.popitem(last=False)

	def was_recently_resolved(self, conversation_id: str, request_id: str | None) -> bool:
		"""True if (conversation_id, request_id) was resolved/ended recently (so a
		replayed answer for it is a benign duplicate, not an unknown correlation)."""
		if request_id is None:
			return False
		return (conversation_id, request_id) in self._recently_resolved

	def pop_record(self, record: "PendingRequest") -> bool:
		"""Pop this exact record from the pending map (identity-checked: a newer
		record that superseded it at the same key is never removed - the T-148
		guard, by construction). Fires the mirror decrement. Never settles the
		future - terminate_pending (gateway/pending_lifecycle.py) owns settlement."""
		key = (record.conversation_id, record.cli_session_id)
		owning_map = self._owning_map(record)
		if owning_map.get(key) is not record:
			return False
		owning_map.pop(key)
		self._fire_pending_mirror(record.conversation_id, -1)
		return True

	def park_live(self, record: "PendingRequest") -> "PendingRequest | None":
		"""Swap a live blocking record for a future-less copy in the same slot,
		the form hydration rebuilds after a restart. Identity-checked like
		pop_record. It never settles the old future (park_pending in
		gateway/pending_lifecycle.py owns that) and fires no mirror delta, since
		the slot stays occupied. None when the slot no longer holds this record."""
		key = (record.conversation_id, record.cli_session_id)
		if record.background or self._pending.get(key) is not record:
			return None
		parked = PendingRequest(
			conversation_id=record.conversation_id,
			sender=record.sender,
			request_id=record.request_id,
			future=None,
			cli_session_id=record.cli_session_id,
			started_at=record.started_at,
			msg_id=record.msg_id,
			notices=list(record.notices),
			question=record.question,
		)
		self._pending[key] = parked
		return parked

	def unpark(self, record: "PendingRequest") -> "asyncio.Future | None":
		"""The reverse of park_live: swap a parked blocking record for a live copy
		with a fresh future, for an asker that came back to its question. No mirror
		delta, since the slot stays occupied. None when the slot no longer holds
		this record, or the record is a background or a live one."""
		key = (record.conversation_id, record.cli_session_id)
		if record.background or record.future is not None or self._pending.get(key) is not record:
			return None
		future = asyncio.get_running_loop().create_future()
		self._pending[key] = PendingRequest(
			conversation_id=record.conversation_id,
			sender=record.sender,
			request_id=record.request_id,
			future=future,
			cli_session_id=record.cli_session_id,
			started_at=record.started_at,
			msg_id=record.msg_id,
			notices=list(record.notices),
			question=record.question,
		)
		return future

	def all_pending(self) -> list["PendingRequest"]:
		"""Snapshot for bulk-respond on global exit (Slice I)."""
		return list(self._pending.values()) + list(self._background_pending.values())

	def add_parked(
		self,
		conversation_id: str,
		cli_session_id: str,
		sender: str,
		request_id: str,
		msg_id: str | None = None,
		question: str | None = None,
		started_at: datetime | None = None,
	) -> None:
		"""Register a future-less pending rebuilt from a persisted record (T-001).
		Same map and same supersede semantics as add(); nothing awaits a parked
		record - an arriving answer resolves it through the dispatch loop's
		parked branch instead of a future."""
		key = (conversation_id, cli_session_id)
		existing = self._pending.pop(key, None)
		if existing is not None:
			if existing.future is not None and not existing.future.done():
				existing.future.set_result(SUPERSEDED_SENTINEL)
			self._fire_pending_mirror(conversation_id, -1)
		record = PendingRequest(
			conversation_id=conversation_id,
			sender=sender,
			request_id=request_id,
			future=None,
			cli_session_id=cli_session_id,
			msg_id=msg_id,
			question=question,
		)
		if started_at is not None:
			record.started_at = started_at
		self._pending[key] = record
		self._fire_pending_mirror(conversation_id, +1)

	@property
	def parked_count(self) -> int:
		records = list(self._pending.values()) + list(self._background_pending.values())
		return sum(1 for r in records if r.future is None)

	def expired_parked(self, now: datetime, max_age_seconds: float) -> list["PendingRequest"]:
		"""Parked records whose ask is older than the horizon (the TTL sweep's input)."""
		records = list(self._pending.values()) + list(self._background_pending.values())
		return [
			r for r in records
			if r.future is None and (now - r.started_at).total_seconds() > max_age_seconds
		]

	def pending_for_conversation(self, conversation_id: str) -> list["PendingRequest"]:
		"""Snapshot of pending requests for a specific conversation."""
		records = list(self._pending.values()) + list(self._background_pending.values())
		return [p for p in records if p.conversation_id == conversation_id]

	def rekey_pendings(self, conversation_id: str, old: str, new: str) -> list[str]:
		"""Hand a session's open questions to the one that took it over; returns their request ids."""
		moved = []
		for pendings in (self._pending, self._background_pending):
			record = pendings.pop((conversation_id, old), None)
			if record is not None:
				record.cli_session_id = new
				pendings[(conversation_id, new)] = record
				moved.append(record.request_id)
		return moved

	def add_background(
		self,
		conversation_id: str,
		cli_session_id: str,
		sender: str,
		request_id: str,
		msg_id: str | None = None,
		question: str | None = None,
		started_at: datetime | None = None,
	) -> tuple[str, bool]:
		"""Create or append the session's single background ask.
		Appending grows the existing record's question text and keeps its
		request_id (one phone card, one reply resolves the slot). Never touches
		the blocking map, so blocking supersede semantics are unaffected."""
		key = (conversation_id, cli_session_id)
		existing = self._background_pending.get(key)
		if existing is not None:
			existing.question = f"{existing.question}\n\nAlso: {question}" if existing.question else question
			return existing.request_id, True
		record = PendingRequest(
			conversation_id=conversation_id, sender=sender, request_id=request_id,
			future=None, cli_session_id=cli_session_id, msg_id=msg_id,
			question=question, background=True,
		)
		if started_at is not None:
			record.started_at = started_at
		self._background_pending[key] = record
		self._fire_pending_mirror(conversation_id, +1)
		return request_id, False

	def live_blocking_pending(self, conversation_id: str, cli_session_id: str) -> "PendingRequest | None":
		"""The session's blocking pending, only if a coroutine is actually
		awaiting it (live future). Parked and background records return None."""
		record = self._pending.get((conversation_id, cli_session_id))
		if record is not None and record.future is not None and not record.future.done():
			return record
		return None

	def update_global_away_cache(self, active: bool) -> None:
		"""Listener entry point: update the in-memory cache to reflect a Firebase change."""
		self._set_away(active)

	def _set_away(self, value: bool) -> None:
		was = self._global_away
		self._global_away = bool(value)
		if self._global_away == was:
			return
		for observer in list(self._away_observers):
			try:
				observer(self._global_away)
			except Exception:
				logging.getLogger(__name__).exception("away observer raised")

	def add_away_observer(self, observer: Callable[[bool], None]) -> None:
		"""observer(active) runs synchronously on every change of the away flag,
		whichever path made it: the setter or the Firebase listener's cache update."""
		self._away_observers.append(observer)

	def set_pending_mirror(self, callback) -> None:
		"""Callback fires synchronously with (conversation_id, delta) on every pending-count
		mutation. Implementations typically schedule an asyncio task to write
		to Firebase; the callback itself is sync to keep Registry's interface clean."""
		self._pending_mirror = callback

	def fire_pending_mirror(self, conversation_id: str, delta: int) -> None:
		"""The pending-mirror bump for a pending Registry does not hold (an
		approval card, server/approvals.py), so the conversation's
		pending_responses counter counts it too."""
		self._fire_pending_mirror(conversation_id, delta)

	def _fire_pending_mirror(self, conversation_id: str, delta: int) -> None:
		if self._pending_mirror is None or delta == 0:
			return
		try:
			self._pending_mirror(conversation_id, delta)
		except Exception:
			logging.getLogger(__name__).exception("pending_mirror callback raised")

