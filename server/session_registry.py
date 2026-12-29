"""SessionRegistry: every Claude Code session on the workstation, birth to death.

Sessions are first-class entities keyed by cli_session_id (== Claude Code
session_id == transcript stem == the id `claude --resume` takes). The registry
is push-fed only: the Claude Code mod's posts (session start and end, status,
telemetry, inbox polls) and switchboard MCP calls. The server runs as LocalSystem and cannot scan transcripts itself, so
nothing here reads the filesystem.

Same single-event-loop access model as Registry: no locking. RTDB mirroring
happens via the mirror callback (set by main.py), which diffs internally so
identical payloads do not re-write.
"""

from __future__ import annotations

import json
import logging
import time
import uuid
from dataclasses import dataclass, asdict, field
from datetime import datetime, timezone
from typing import Callable

from server.clock import now_iso
from server.model_label import resolve as resolve_model_label

SESSION_STATES = ("active", "idle", "awaiting_human", "awaiting_agent", "ended", "lost")
TERMINAL_STATES = ("ended", "lost")
# awaiting_* sessions may be legitimately silent for hours - but only while an
# actual in-memory blocking structure exists (a future-bearing pending for
# awaiting_human, a live wait-queue entry for awaiting_agent). The exemption is
# conditional (T-001): a hydrated awaiting_* record with no live structure is
# lost-markable on the normal silence threshold. It covers only sessions that
# have not polled since the server started: a blocked tool call does not pause
# the mod's inbox poll, so a polling session is judged by its poll alone.
SWEEP_EXEMPT_STATES = ("awaiting_human", "awaiting_agent")

# A stop from the phone is honoured only while this fresh: a stale one must
# never cancel a turn that started after John pressed it.
STOP_FRESH_SECONDS = 30.0

# A model or effort pick the session has not confirmed after this long is dropped.
CONTROL_REQUEST_SECONDS = 600


def map_hook_event_to_state(event: str, state: str) -> str | None:
	"""Translate an agent-status hook (event, display-state) pair into a registry
	state. The hook's display states (thinking/clear/waiting/tool:<n>) predate the
	registry and also drive the phone status row; this mapping is the only place
	the two vocabularies meet."""
	if event == "UserPromptSubmit":
		return "active"
	if event == "PostToolUse":
		return "active"
	if event == "Stop":
		return "idle"
	if event == "PreToolUse":
		if state == "clear":
			return "awaiting_human"
		if state == "waiting":
			return "awaiting_agent"
		return "active"
	return None


def _control_request(raw) -> dict | None:
	"""A stored control_request. RTDB drops null fields, so they are put back."""
	if not isinstance(raw, dict) or not isinstance(raw.get("id"), str):
		return None
	return {key: raw.get(key) for key in ("id", "model", "effort", "requested_at")}


@dataclass
class SessionRecord:
	cli_session_id: str
	cwd: str = ""
	surface: str = "windows"
	cli: str = "claude"
	started_at: str = ""
	last_event_at: str = ""
	state: str = "idle"
	state_detail: str | None = None
	conversation_id: str | None = None
	sender: str | None = None
	model: str | None = None
	# OBSERVED effort, reported by the session's mod together with `model` and
	# replaced with it. Distinct from `spawn_effort`, the commanded pick.
	effort: str | None = None
	# Commanded at spawn time (phone/Operator pick). Distinct from `model`,
	# which is the OBSERVED value the session's mod reports.
	spawn_model: str | None = None
	spawn_effort: str | None = None
	context_pct: float | None = None
	# Input tokens the last response was answered over, and the model's context
	# window, as the session's mod reports them (session.measure).
	context_tokens: int | None = None
	context_window: int | None = None
	end_reason: str | None = None
	source: str = "hook"
	name: str | None = None
	name_source: str | None = None
	last_transition_source: str | None = None
	in_tool: bool = False
	pending_notices: list = field(default_factory=list)
	# The content fingerprint of the session's mod (plugin/hooks/fingerprint.ts),
	# and whether it differs from the repo's: None until both are known.
	mod_fingerprint: str | None = None
	mod_stale: bool | None = None
	# A permission dialog is open in the session (server/approvals.py), and the
	# time the oldest open one opened. Approvals live in memory, so neither is
	# ever hydrated.
	awaiting_approval: bool = False
	approval_since: str | None = None
	# What the session waits for John at its terminal on, in the engine's word, as
	# its mod reports it, and since when. Hydrated: the mod reports a change once, and
	# repeats a wait every minute.
	waiting_for: str | None = None
	waiting_since: str | None = None
	# Whether the session is a terminal REPL, as its mod reports at session start; None = unknown.
	interactive: bool | None = None
	# The phone's model and effort pick for this running session
	# (server/session_control.py). control_supported: its mod can apply one.
	# control_model / control_effort: the pick in force, as the mod reports it.
	# control_request: an accepted pick the mod has not confirmed yet,
	# {id, model, effort, requested_at}; hydrated, so a restart does not lose it.
	control_supported: bool = False
	control_model: str | None = None
	control_effort: str | None = None
	control_request: dict | None = None
	# Subagents running now, as the session's mod reports them; None = a mod that
	# never has, which cannot stop them either. A stop John pressed that the
	# session has not taken yet: the stop itself lives in memory, so the flag is
	# never hydrated.
	background_agents: int | None = None
	stop_pending: bool = False
	# Whether the session can clear itself for a fresh one, as its mod reports it,
	# and when a handoff now under way was asked for (server/handoff.py).
	can_hand_off: bool = False
	handoff_requested_at: str | None = None
	# The end of what the session last said, and when (server/last_words.py). The
	# whole text is in session_last/<sid>.
	last_line: str | None = None
	last_said_at: str | None = None

	def to_payload(self) -> dict:
		payload = asdict(self)
		# Derived for display; hydrate_record never reads these back.
		payload["model_label"], payload["model_source"] = resolve_model_label(
			self.model, self.effort, self.spawn_model, self.spawn_effort,
		)
		return payload


class SessionRegistry:
	def __init__(self, now: Callable[[], str] = now_iso, mono: Callable[[], float] | None = None) -> None:
		self._records: dict[str, SessionRecord] = {}
		self._now = now
		self._mono = mono or time.monotonic
		self._mirror: Callable[[str, dict | None], None] | None = None
		self._mirror_canon: dict[str, str] = {}
		self._recent_resumes: list = []
		# Stop requests by session, stamped with the monotonic clock. Kept apart
		# from SessionRecord so a stop never outlives this process; only the
		# record's stop_pending is mirrored, for the phone's "Stopping...".
		self._stops: dict[str, float] = {}
		# Last inbox poll by session, on the monotonic clock: the liveness
		# heartbeat. Kept apart from SessionRecord, like stops, so a poll every
		# 2 s never reaches Firebase.
		self._polls: dict[str, float] = {}
		self._poll_counts: dict[str, int] = {}
		# Latest sign of life by session and the time its conversation binding was
		# made, both on the monotonic clock. Kept off SessionRecord, like polls and
		# stops: they change on every hook and poll, so mirroring or hydrating them
		# would flood Firebase, and a restart must start every session's clock fresh.
		self._life: dict[str, float] = {}
		self._bound_at: dict[str, float] = {}
		self._repo_mod_fingerprint: str | None = None

	# -- reads ------------------------------------------------------------

	def get(self, cli_session_id: str) -> SessionRecord | None:
		return self._records.get(cli_session_id)

	def snapshot(self) -> list[SessionRecord]:
		return sorted(self._records.values(), key=lambda r: r.last_event_at, reverse=True)

	def counts_by_state(self) -> dict[str, int]:
		counts: dict[str, int] = {}
		for r in self._records.values():
			counts[r.state] = counts.get(r.state, 0) + 1
		return counts

	# -- mirror -----------------------------------------------------------

	def set_mirror(self, callback: Callable[[str, dict | None], None]) -> None:
		"""callback(cli_session_id, payload_or_None). None means delete (prune)."""
		self._mirror = callback

	def _fire_mirror(self, record: SessionRecord) -> None:
		if self._mirror is None:
			return
		payload = record.to_payload()
		canon = json.dumps(payload, sort_keys=True, separators=(",", ":"), default=str)
		if self._mirror_canon.get(record.cli_session_id) == canon:
			return
		self._mirror_canon[record.cli_session_id] = canon
		try:
			self._mirror(record.cli_session_id, payload)
		except Exception:
			logging.getLogger(__name__).exception("session mirror callback raised")

	def _fire_mirror_delete(self, cli_session_id: str) -> None:
		self._mirror_canon.pop(cli_session_id, None)
		if self._mirror is None:
			return
		try:
			self._mirror(cli_session_id, None)
		except Exception:
			logging.getLogger(__name__).exception("session mirror callback raised")

	# -- writes -----------------------------------------------------------

	def _ensure(self, cli_session_id: str, source: str) -> SessionRecord:
		rec = self._records.get(cli_session_id)
		if rec is None:
			now = self._now()
			rec = SessionRecord(cli_session_id=cli_session_id, started_at=now, last_event_at=now, source=source)
			self._records[cli_session_id] = rec
		return rec

	def record_session_start(
		self, cli_session_id: str, *, cwd: str, cli: str = "claude", start_source: str | None = None,
		interactive: bool | None = None,
	) -> SessionRecord:
		from server.conversation_ops import _infer_surface
		self._life[cli_session_id] = self._mono()
		rec = self._ensure(cli_session_id, source="hook")
		# A resumed id starts a new life that has not polled yet; its last
		# life's stamp would mark it lost before its first poll.
		self._polls.pop(cli_session_id, None)
		now = self._now()
		rec.cwd = cwd or rec.cwd
		rec.surface = _infer_surface(rec.cwd) if rec.cwd else rec.surface
		rec.cli = cli
		rec.started_at = now
		rec.last_event_at = now
		rec.state = "idle"
		rec.state_detail = start_source
		rec.end_reason = None
		rec.last_transition_source = "session_start"
		if interactive is not None:
			rec.interactive = interactive
		# A new process starts on the session's own model.
		rec.control_supported = False
		rec.control_model = None
		rec.control_effort = None
		# Reported again at the first poll.
		rec.background_agents = None
		rec.can_hand_off = False
		rec.handoff_requested_at = None
		rec.control_request = None
		self._set_waiting(rec, None)
		self._drop_stop(rec)
		self._fire_mirror(rec)
		return rec

	def record_seen(self, cli_session_id: str, *, cwd: str, interactive: bool | None) -> SessionRecord:
		"""A running process is under this id now: its plugin reloaded, or it
		cleared, branched or resumed. The same life, so what the record holds of the
		turn, the phone's pick and the mod's reports stays, and an ended record stays
		ended."""
		self._life[cli_session_id] = self._mono()
		existing = self._records.get(cli_session_id)
		if existing is not None and existing.state == "ended":
			return existing
		rec = self._ensure(cli_session_id, source="hook")
		before = None if existing is None else rec.to_payload()
		if cwd and not rec.cwd:
			from server.conversation_ops import _infer_surface
			rec.cwd = cwd
			rec.surface = _infer_surface(cwd)
		if interactive is not None:
			rec.interactive = interactive
		if rec.state == "lost":
			rec.state = "idle"
			rec.end_reason = None
			rec.last_transition_source = "seen"
			# The stamp that lost it would lose it again before its next poll.
			self._polls.pop(cli_session_id, None)
		changed = before is None or rec.to_payload() != before
		rec.last_event_at = self._now()
		if changed:
			self._fire_mirror(rec)
		return rec

	def upsert_from_hook(
		self, cli_session_id: str, *, state: str, detail: str | None = None,
		cwd: str | None = None, event: str | None = None, in_tool: bool | None = None,
		cli: str | None = None,
	) -> SessionRecord:
		self._life[cli_session_id] = self._mono()
		rec = self._ensure(cli_session_id, source="hook")
		if rec.state == "ended":
			# REV-114: an explicit SessionEnd is authoritative. A straggler
			# hook POST (a Stop status post racing POST /session_end at session exit)
			# must not resurrect the record - that would hide the phone Resume
			# affordance until the sweeper falsely re-marks the session lost.
			# A genuine new life for this id arrives as a SessionStart
			# (record_session_start), which still resets state. "lost" is
			# deliberately not guarded: it is the sweeper's presumption, and a
			# live hook event is proof of life.
			return rec
		if cli:
			rec.cli = cli
		if cwd and not rec.cwd:
			from server.conversation_ops import _infer_surface
			rec.cwd = cwd
			rec.surface = _infer_surface(cwd)
		if rec.state != state and event:
			rec.last_transition_source = f"hook:{event}"
		rec.state = state
		rec.state_detail = detail
		rec.last_event_at = self._now()
		if rec.end_reason is not None:
			rec.end_reason = None
		if in_tool is not None:
			rec.in_tool = in_tool
		self._fire_mirror(rec)
		return rec

	def touch_mcp(self, cli_session_id: str, *, cwd: str, sender: str | None = None) -> SessionRecord:
		self._life[cli_session_id] = self._mono()
		rec = self._ensure(cli_session_id, source="mcp")
		if cwd:
			from server.conversation_ops import _infer_surface
			rec.cwd = cwd
			rec.surface = _infer_surface(cwd)
		if sender:
			rec.sender = sender
		rec.last_event_at = self._now()
		self._fire_mirror(rec)
		return rec

	def record_session_end(self, cli_session_id: str, *, reason: str, ended_at: str) -> SessionRecord | None:
		rec = self._records.get(cli_session_id)
		if rec is None:
			return None
		rec.state = "ended"
		rec.end_reason = reason
		rec.last_event_at = ended_at or self._now()
		rec.last_transition_source = "session_end"
		rec.in_tool = False
		rec.handoff_requested_at = None
		self._set_waiting(rec, None)
		self._drop_stop(rec)
		self._fire_mirror(rec)
		return rec

	def record_spawn_choice(
		self, cli_session_id: str, *, model: str | None, effort: str | None, cwd: str | None = None,
	) -> SessionRecord:
		"""Commanded model/effort from a phone/Operator spawn. Resume paths read
		these back so the choice survives --resume (which resets effort)."""
		rec = self._ensure(cli_session_id, source="spawn")
		if cwd and not rec.cwd:
			# Seed the stub so the roster row names the project instead of
			# showing an empty cwd while the launched agent's SessionStart is
			# still in flight. An established record's own cwd wins.
			from server.conversation_ops import _infer_surface
			rec.cwd = cwd
			rec.surface = _infer_surface(cwd)
		rec.spawn_model = model
		rec.spawn_effort = effort
		rec.last_event_at = self._now()
		self._fire_mirror(rec)
		return rec

	def has_said_since(self, cli_session_id: str, said_at: str) -> bool:
		"""Whether what the session said at said_at, or something later, is known."""
		rec = self._records.get(cli_session_id)
		if rec is None or rec.last_said_at is None:
			return False
		return datetime.fromisoformat(rec.last_said_at) >= datetime.fromisoformat(said_at)

	def note_last_words(self, cli_session_id: str, line: str, said_at: str) -> bool:
		"""Keep the end of what a running session last said. No event of the
		session: a later last_event_at would mark one John has already looked at."""
		rec = self._records.get(cli_session_id)
		if rec is None or rec.state == "ended" or self.has_said_since(cli_session_id, said_at):
			return False
		rec.last_line, rec.last_said_at = line, said_at
		self._fire_mirror(rec)
		return True

	def apply_telemetry(self, cli_session_id: str, report: dict) -> SessionRecord | None:
		"""Apply a validated telemetry report (server/telemetry.py) from the
		session's mod. Keys absent from the report are unchanged. context_pct
		keeps the 0-1 scale every consumer reads: tokens over window. An ended
		record is left alone, since its session end is authoritative (REV-114).
		A report is proof of life, but it never changes state: a lost session
		revives on its next inbox poll. It bumps last_event_at unless it carries
		the wait alone: a dialog John opened and closed is no event of the
		session, and would flag an idle one he has acknowledged. Only a report
		that created the record or changed a field is mirrored: the rate limits
		go to the quota store, so a rate-limits-only report would otherwise
		rewrite sessions/<sid> for last_event_at alone."""
		self._life[cli_session_id] = self._mono()
		existing = self._records.get(cli_session_id)
		if existing is not None and existing.state == "ended":
			return None
		rec = self._ensure(cli_session_id, source="telemetry")
		before = None if existing is None else rec.to_payload()
		context = report.get("context")
		if context is not None:
			rec.context_window = context["window"]
			rec.context_tokens = context["tokens"]
			rec.context_pct = None if rec.context_tokens is None else rec.context_tokens / rec.context_window
		if "model" in report:
			rec.model = report["model"]
		if "effort" in report:
			rec.effort = report["effort"]
		if "cwd" in report:
			# The session was moved since it started: the desktop app starts one in a
			# spare folder of its own, and /cd or a worktree moves one too.
			from server.conversation_ops import _infer_surface
			rec.cwd = report["cwd"]
			rec.surface = _infer_surface(rec.cwd)
		title = report.get("title")
		if title is not None:
			rec.name = title["name"]
			rec.name_source = title["source"]
		if "mod_fingerprint" in report:
			rec.mod_fingerprint = report["mod_fingerprint"]
			self._judge_mod(rec)
		control = report.get("control")
		if control is not None:
			rec.control_supported = True
			rec.control_model = control["model"]
			rec.control_effort = control["effort"]
			if rec.control_request is not None and rec.control_request["id"] == control["id"]:
				rec.control_request = None
		if "background_agents" in report:
			rec.background_agents = report["background_agents"]
		if "can_hand_off" in report:
			rec.can_hand_off = report["can_hand_off"]
		if "waiting_for" in report:
			self._set_waiting(rec, report["waiting_for"])
		changed = before is None or rec.to_payload() != before
		if set(report) != {"waiting_for"}:
			rec.last_event_at = self._now()
		if changed:
			self._fire_mirror(rec)
		return rec

	def _set_waiting(self, rec: SessionRecord, word: str | None) -> None:
		"""waiting_since is when this wait began, so a repeated word leaves it."""
		if word != rec.waiting_for:
			rec.waiting_for = word
			rec.waiting_since = None if word is None else self._now()

	def _judge_mod(self, rec: SessionRecord) -> None:
		if rec.mod_fingerprint is None or self._repo_mod_fingerprint is None:
			rec.mod_stale = None
		else:
			rec.mod_stale = rec.mod_fingerprint != self._repo_mod_fingerprint

	def set_repo_mod_fingerprint(self, fingerprint: str | None) -> None:
		"""The repo's mod fingerprint (server/build_info.py mod_fingerprint), set
		at every sweep tick so an edit to plugin/hooks without a server restart
		re-judges every session. A changed verdict is mirrored; ended records
		are left alone."""
		self._repo_mod_fingerprint = fingerprint
		for rec in self._records.values():
			if rec.state == "ended":
				continue
			before = rec.mod_stale
			self._judge_mod(rec)
			if rec.mod_stale != before:
				self._fire_mirror(rec)

	def mod_health(self) -> dict:
		"""/healthz's mod block: the repo's fingerprint and the sessions not
		ended whose mod differs from it (a lost desktop session may be alive)."""
		return {
			"repo_fingerprint": self._repo_mod_fingerprint,
			"stale_sessions": sorted(
				sid for sid, rec in self._records.items() if rec.state != "ended" and rec.mod_stale is True
			),
		}

	def set_binding(self, cli_session_id: str, conversation_id: str | None) -> None:
		"""Reflect Registry.bind_session/unbind_session onto the record. Unknown
		ids are ignored: binding is an attribute of a session, not a birth event."""
		if conversation_id is None:
			self._bound_at.pop(cli_session_id, None)
		else:
			self._bound_at[cli_session_id] = self._mono()
		rec = self._records.get(cli_session_id)
		if rec is None:
			return
		rec.conversation_id = conversation_id
		self._fire_mirror(rec)

	def set_sender(self, cli_session_id: str, sender: str) -> None:
		"""Record the session's display name. Called from the conversation
		membership paths, which hold the DISAMBIGUATED sender - the roster shows
		exactly what the phone bubbles show. Unknown ids are ignored."""
		rec = self._records.get(cli_session_id)
		if rec is None or not sender:
			return
		rec.sender = sender
		self._fire_mirror(rec)

	def set_awaiting_approval(self, cli_session_id: str, since: str | None) -> None:
		"""Mark the session's open permission dialog (since: when its oldest open
		approval opened) or clear it (None). A dialog proves the session exists,
		so an unknown id gets a record; an ended record is never marked."""
		if since is not None:
			self._life[cli_session_id] = self._mono()
		rec = self._ensure(cli_session_id, source="hook")
		if rec.state == "ended" and since is not None:
			return
		rec.awaiting_approval = since is not None
		rec.approval_since = since
		self._fire_mirror(rec)

	def queue_notice(self, cli_session_id: str, text: str) -> bool:
		"""Queue a wake notice that waits for the session's inbox poll
		(GET /sessions/{sid}/inbox). At-most-once: pop_notices clears on read; the
		convene intro message in the conversation is the backstop for a lost one."""
		rec = self._records.get(cli_session_id)
		if rec is None or not text:
			return False
		rec.pending_notices.append(text)
		self._fire_mirror(rec)
		return True

	def pop_notices(self, cli_session_id: str) -> list[str]:
		rec = self._records.get(cli_session_id)
		if rec is None or not rec.pending_notices:
			return []
		notices = list(rec.pending_notices)
		rec.pending_notices.clear()
		self._fire_mirror(rec)
		return notices

	def drop_notice(self, cli_session_id: str, text: str) -> bool:
		"""Take back one queued notice equal to text; False when none is queued,
		as after a poll has popped it."""
		rec = self._records.get(cli_session_id)
		if rec is None or text not in rec.pending_notices:
			return False
		rec.pending_notices.remove(text)
		self._fire_mirror(rec)
		return True

	def request_stop(self, cli_session_id: str) -> bool:
		"""Queue a stop for what the session is running; False for an unknown session."""
		rec = self._records.get(cli_session_id)
		if rec is None:
			return False
		self._stops[cli_session_id] = self._mono()
		rec.stop_pending = True
		self._fire_mirror(rec)
		return True

	def take_stop(self, cli_session_id: str) -> bool:
		"""Pop the session's stop: True only when one was queued within
		STOP_FRESH_SECONDS. An older one is left for expire_stops, which tells John."""
		requested_at = self._stops.get(cli_session_id)
		if requested_at is None or self._mono() - requested_at > STOP_FRESH_SECONDS:
			return False
		rec = self._records[cli_session_id]
		self._drop_stop(rec)
		self._fire_mirror(rec)
		return True

	def expire_stops(self) -> list[SessionRecord]:
		"""Drop the stops no poll took in time, returning their sessions."""
		now = self._mono()
		dropped = []
		for sid in [sid for sid, at in self._stops.items() if now - at > STOP_FRESH_SECONDS]:
			rec = self._records.get(sid)
			if rec is None:
				del self._stops[sid]
				continue
			self._drop_stop(rec)
			self._fire_mirror(rec)
			dropped.append(rec)
		return dropped

	def _drop_stop(self, rec: SessionRecord) -> None:
		self._stops.pop(rec.cli_session_id, None)
		rec.stop_pending = False

	def request_handoff(self, cli_session_id: str) -> None:
		"""Note that the session is handing off, for the phone's "Handing off..."."""
		rec = self._records[cli_session_id]
		if rec.handoff_requested_at is None:
			rec.handoff_requested_at = self._now()
			self._fire_mirror(rec)

	def cancel_handoff(self, cli_session_id: str) -> None:
		rec = self._records.get(cli_session_id)
		if rec is not None and rec.handoff_requested_at is not None:
			rec.handoff_requested_at = None
			self._fire_mirror(rec)

	def expire_handoffs(self, now_ts: float) -> list[SessionRecord]:
		"""Drop the handoffs that did not finish in time, returning their sessions."""
		from server.handoff import REQUEST_SECONDS
		dropped = []
		for rec in self._records.values():
			if rec.handoff_requested_at is None:
				continue
			age = _age_seconds(rec.handoff_requested_at, now_ts)
			if age is None or age > REQUEST_SECONDS:
				rec.handoff_requested_at = None
				self._fire_mirror(rec)
				dropped.append(rec)
		return dropped

	def succeed(self, old: str, new: str) -> None:
		"""The fresh session of a handoff goes on in the old one's process: it takes
		what describes that process, its name until it has its own, and the
		messages still waiting for it."""
		rec = self._ensure(new, source="handoff")
		before = self._records.get(old)
		if before is None:
			return
		rec.cwd, rec.surface, rec.cli, rec.interactive = before.cwd, before.surface, before.cli, before.interactive
		rec.spawn_model, rec.spawn_effort = before.spawn_model, before.spawn_effort
		if not rec.name:
			rec.name, rec.name_source = before.name, before.name_source
		rec.pending_notices = [*before.pending_notices, *rec.pending_notices]
		before.pending_notices = []
		self.record_session_end(old, reason="clear", ended_at="")
		self._fire_mirror(rec)

	def request_control(self, cli_session_id: str, model: str | None, effort: str | None) -> str:
		"""Hold an accepted model and effort pick for the session, replacing one it
		has not confirmed; returns the request's id."""
		rec = self._records[cli_session_id]
		request_id = f"ctl-{uuid.uuid4().hex[:12]}"
		rec.control_request = {"id": request_id, "model": model, "effort": effort, "requested_at": self._now()}
		self._fire_mirror(rec)
		return request_id

	def pending_control(self, cli_session_id: str) -> dict | None:
		"""The pick to hand the session at this poll. It repeats until the mod
		confirms its id, so a lost response costs one poll."""
		rec = self._records.get(cli_session_id)
		if rec is None or rec.control_request is None:
			return None
		return {key: rec.control_request.get(key) for key in ("id", "model", "effort")}

	def expire_controls(self, now_ts: float) -> list[SessionRecord]:
		"""Drop the picks no session confirmed in time, and those of ended ones."""
		dropped = []
		for rec in self._records.values():
			if rec.control_request is None:
				continue
			age = _age_seconds(rec.control_request.get("requested_at"), now_ts)
			if rec.state == "ended" or age is None or age > CONTROL_REQUEST_SECONDS:
				rec.control_request = None
				self._fire_mirror(rec)
				dropped.append(rec)
		return dropped

	def mono(self) -> float:
		"""The registry's monotonic clock, for callers comparing against its stamps."""
		return self._mono()

	def last_life(self, cli_session_id: str) -> float | None:
		"""Monotonic time of the session's latest sign of life, or None if none seen."""
		return self._life.get(cli_session_id)

	def bound_at(self, cli_session_id: str) -> float | None:
		"""Monotonic time the session was last bound to a conversation, or None."""
		return self._bound_at.get(cli_session_id)

	def note_poll(self, cli_session_id: str) -> None:
		"""Record an inbox poll. A poll from an unknown session creates its
		record; one from a lost session revives it, since a poll is proof of
		life. An ended record stays ended: its session end is authoritative."""
		self._life[cli_session_id] = self._mono()
		rec = self._records.get(cli_session_id)
		if rec is not None and rec.state == "ended":
			return
		self._polls[cli_session_id] = self._mono()
		self._poll_counts[cli_session_id] = self._poll_counts.get(cli_session_id, 0) + 1
		if rec is None:
			self._fire_mirror(self._ensure(cli_session_id, source="poll"))
			return
		if rec.state == "lost":
			rec.state = "idle"
			rec.end_reason = None
			rec.last_transition_source = "poll"
			rec.last_event_at = self._now()
			self._fire_mirror(rec)

	def has_polled(self, cli_session_id: str) -> bool:
		"""True once the session has polled its inbox since the server started
		(and since its latest session start)."""
		return cli_session_id in self._polls

	def poll_count(self, cli_session_id: str) -> int:
		"""How often the session has polled its inbox since the server started. A
		count that grows is the only proof that it is there now: the state lags a
		crash by the sweep's threshold."""
		return self._poll_counts.get(cli_session_id, 0)

	def mark_wait_cancelled(self, cli_session_id: str) -> None:
		"""John cancelled the blocking tool call from the CLI; without this the
		roster shows a stale awaiting_* chip until the next hook event. The cancel
		can also come after the turn's own end (Esc, or a stop), which has already
		set the state and which no hook event follows."""
		rec = self._records.get(cli_session_id)
		if rec is None or rec.state not in SWEEP_EXEMPT_STATES:
			return
		rec.state = "active"
		rec.state_detail = "wait-cancelled"
		rec.last_transition_source = "cancel"
		rec.last_event_at = self._now()
		self._fire_mirror(rec)

	def note_spawn_resume(self, cli_session_id: str, cwd: str) -> None:
		"""Sentinel bookkeeping: remember spawn-driven resumes so /session_start can
		detect if CC ever stops preserving session ids across --resume (verified
		preserved 2026-07-07; this is the tripwire, not a mechanism)."""
		self._recent_resumes.append({"session_id": cli_session_id, "cwd": cwd, "at": self._mono()})
		if len(self._recent_resumes) > 32:
			del self._recent_resumes[0]

	def check_resume_id_change(self, new_session_id: str, cwd: str) -> str | None:
		now = self._mono()
		self._recent_resumes = [e for e in self._recent_resumes if now - e["at"] <= 180.0]
		if new_session_id in self._records:
			return None
		for i, entry in enumerate(self._recent_resumes):
			if entry["cwd"] == cwd and entry["session_id"] != new_session_id:
				del self._recent_resumes[i]
				return entry["session_id"]
		return None

	def hydrate_record(self, data: dict) -> None:
		"""Rebuild one record from its RTDB payload at startup. Trusts the stored
		state and last_event_at (honest ages); the sweeper judges from there."""
		sid = data.get("cli_session_id")
		if not isinstance(sid, str) or not sid:
			return
		rec = SessionRecord(
			cli_session_id=sid,
			cwd=data.get("cwd") or "",
			surface=data.get("surface") or "windows",
			cli=data.get("cli") or "claude",
			started_at=data.get("started_at") or "",
			last_event_at=data.get("last_event_at") or "",
			state=data.get("state") if data.get("state") in SESSION_STATES else "idle",
			state_detail=data.get("state_detail"),
			conversation_id=data.get("conversation_id"),
			sender=data.get("sender"),
			model=data.get("model"),
			effort=data.get("effort"),
			spawn_model=data.get("spawn_model"),
			spawn_effort=data.get("spawn_effort"),
			context_pct=data.get("context_pct"),
			context_tokens=data.get("context_tokens"),
			context_window=data.get("context_window"),
			end_reason=data.get("end_reason"),
			source="hydration",
			name=data.get("name"),
			name_source=data.get("name_source"),
			last_transition_source=data.get("last_transition_source"),
			in_tool=bool(data.get("in_tool", False)),
			pending_notices=list(data.get("pending_notices") or []),
			mod_fingerprint=data.get("mod_fingerprint"),
			interactive=data.get("interactive") if isinstance(data.get("interactive"), bool) else None,
			control_supported=data.get("control_supported") is True,
			control_model=data.get("control_model"),
			control_effort=data.get("control_effort"),
			control_request=_control_request(data.get("control_request")),
			can_hand_off=data.get("can_hand_off") is True,
			handoff_requested_at=data.get("handoff_requested_at"),
			last_line=data.get("last_line"),
			last_said_at=data.get("last_said_at"),
			waiting_for=data.get("waiting_for"),
			waiting_since=data.get("waiting_since"),
			background_agents=data.get("background_agents") if isinstance(data.get("background_agents"), int) else None,
		)
		self._judge_mod(rec)
		self._records[sid] = rec
		# Seed the canon so hydration does not immediately re-write RTDB with
		# an identical payload.
		payload = rec.to_payload()
		self._mirror_canon[sid] = json.dumps(payload, sort_keys=True, separators=(",", ":"), default=str)
		# A stored open dialog or untaken stop is stale after a restart (both live
		# in memory): write the cleared record back now, not at its next change.
		if data.get("awaiting_approval") or data.get("stop_pending"):
			self._mirror_canon.pop(sid, None)
			self._fire_mirror(rec)

	# -- sweep ------------------------------------------------------------

	def sweep(
		self,
		*,
		now_ts: float,
		lost_after_seconds: float,
		poll_lost_after_seconds: float,
		retention_seconds: float,
		in_grace: bool = False,
		live_ask_ids: set | None = None,
		live_wait_ids: set | None = None,
	) -> list[str]:
		"""Apply staleness rules. Returns the ids pruned (terminal past retention)
		so the caller can delete their RTDB entries. During the grace period no
		session is marked lost. Otherwise a session that has polled since the
		server started is lost after poll_lost_after_seconds without a poll, and
		one that never polled (a -p run, a record hydrated after a
		restart that has not polled yet) after lost_after_seconds of silence.
		A never-polled session awaiting a human or an agent with a live structure
		behind it is exempt; a polling session is not, since its poll runs through
		a blocked tool call."""
		pruned: list[str] = []
		mono_now = self._mono()
		for sid, rec in list(self._records.items()):
			if rec.state in TERMINAL_STATES:
				age = _age_seconds(rec.last_event_at, now_ts)
				if age is not None and age > retention_seconds:
					del self._records[sid]
					self._polls.pop(sid, None)
					self._poll_counts.pop(sid, None)
					self._life.pop(sid, None)
					self._bound_at.pop(sid, None)
					pruned.append(sid)
					self._fire_mirror_delete(sid)
				continue
			if in_grace:
				continue
			polled_at = self._polls.get(sid)
			if (
				polled_at is None
				and rec.state in SWEEP_EXEMPT_STATES
				and _exemption_live(rec.state, sid, live_ask_ids, live_wait_ids)
			):
				continue
			if polled_at is not None:
				if mono_now - polled_at <= poll_lost_after_seconds:
					continue
			else:
				age = _age_seconds(rec.last_event_at, now_ts)
				if age is None or age <= lost_after_seconds:
					continue
			rec.state = "lost"
			rec.end_reason = "presumed-dead"
			rec.in_tool = False
			self._set_waiting(rec, None)
			self._fire_mirror(rec)
		return pruned


def _age_seconds(iso: str, now_ts: float) -> float | None:
	if not iso:
		return None
	try:
		return now_ts - datetime.fromisoformat(iso).timestamp()
	except ValueError:
		return None


def _exemption_live(state: str, sid: str, live_ask_ids: set | None, live_wait_ids: set | None) -> bool:
	"""Blanket exemption when the caller supplied no liveness info (legacy
	callers, tests); otherwise exempt only a state backed by its live structure."""
	if live_ask_ids is None and live_wait_ids is None:
		return True
	if state == "awaiting_human":
		return sid in (live_ask_ids or set())
	return sid in (live_wait_ids or set())


class LivenessGrace:
	"""Holds back lost-marking for grace_seconds after the sweep loop starts,
	and again whenever a tick arrives more than a quarter interval late (the
	machine slept, or the loop stalled), so sessions have time to resume
	polling before anyone is judged. Wall-clock seconds.

	A poll stamp is at most one tick gap plus one 2 s poll old, so with a tick
	never more than 75 s apart outside grace, a sleep alone cannot age a stamp
	past the 90 s default poll threshold."""

	def __init__(self, grace_seconds: float, interval: float, start_ts: float) -> None:
		self._grace_seconds = grace_seconds
		self._max_gap = 1.25 * interval
		self._grace_until = start_ts + grace_seconds
		self._last_tick = start_ts

	def tick(self, now_ts: float) -> bool:
		"""True while this tick falls in a grace period."""
		if now_ts - self._last_tick > self._max_gap:
			self._grace_until = now_ts + self._grace_seconds
		self._last_tick = now_ts
		return now_ts < self._grace_until
