"""Firebase backend implementation."""

from __future__ import annotations

import asyncio
import time
import uuid as _uuid
from pathlib import Path
from typing import AsyncIterator, Callable

import firebase_admin
from firebase_admin import credentials, db, messaging, storage

from server.command_freshness import command_age_seconds, command_ttl_seconds
from server.gateway.bg_tasks import _spawn_bg
from server.logging_jsonl import JsonlLogger
from server.messenger import (
	Backend,
	MessageWriter,
	ResponsePoller,
	AwayModeMirror,
	ConversationStore,
	IncomingResponse,
	CorrelationToken,
	MAX_CONVERSATION_TITLE_CHARS,
)
from server.push_text import MAX_BODY_CHARS, push_data
from server.push_tokens import PushTokens


async def _no_op_async_logger(_message: str) -> None:
	"""Fallback when no JsonlLogger is configured. SupervisedListener and
	LoopSupervisor both require an async error_logger; this satisfies the
	type without doing anything."""
	return None


def _increment(n: int) -> object:
	"""Wrapper for atomic Firebase RTDB increment. Returns the documented
	server-value sentinel that the RTDB backend interprets as an atomic
	add-n operation. Centralized so tests can monkeypatch it.

	firebase-admin 7.x for Python does not expose ServerValue.increment as a
	helper — the underlying wire format is {".sv": {"increment": n}}, which
	is what the JS/Java SDK helpers produce. We emit that sentinel directly."""
	return {".sv": {"increment": n}}


def _member_payload(member) -> dict:
	"""The members_active node shape (write_conversation_member and
	move_conversation_member write the identical dict)."""
	return {
		"cli_session_id": member.cli_session_id,
		"sender": member.sender,
		"cwd": member.cwd,
		"surface": member.surface,
		"alive": member.alive,
		"session_lost_permanently": member.session_lost_permanently,
		"session_ended_at": member.session_ended_at,
		"session_end_reason": member.session_end_reason,
		"joined_at": member.joined_at,
		"last_seen_seq": member.last_seen_seq,
	}


def _storage_paths_in_messages(messages) -> list[str]:
	"""Collect the non-empty Storage object paths (storage_path) referenced by a
	conversation's message nodes, so they can be deleted alongside the RTDB
	teardown. Tolerant of a None/empty node and non-dict entries."""
	if not isinstance(messages, dict):
		return []
	paths: list[str] = []
	for node in messages.values():
		if isinstance(node, dict):
			sp = node.get("storage_path")
			if isinstance(sp, str) and sp:
				paths.append(sp)
	return paths

# FCM refuses a message whose data passes 4 KB.
_PR_PUSH_MAX_BYTES = 2500


class _TokenReplaced(Exception):
	"""Ends the transaction that drops a dead token: the app has written another one meanwhile."""


class FirebaseBackend(
	MessageWriter,
	ResponsePoller,
	AwayModeMirror,
	ConversationStore,
	Backend,
):
	def __init__(
		self,
		service_account_json: str,
		database_url: str,
		storage_bucket: str | None = None,
		logger: JsonlLogger | None = None,
		away_mode_provider=None,
		title_provider: Callable[[str], str | None] | None = None,
	) -> None:
		self._logger = logger
		self._database_url = database_url
		self._away_mode_provider = away_mode_provider
		self._title_provider = title_provider
		if storage_bucket and storage_bucket.startswith("gs://"):
			self._storage_bucket = storage_bucket[5:]
		else:
			self._storage_bucket = storage_bucket

		self._initialized = False
		try:
			firebase_admin.get_app()
			self._initialized = True
		except ValueError:
			cred = credentials.Certificate(service_account_json)
			firebase_admin.initialize_app(cred, {
				'databaseURL': database_url,
				'storageBucket': self._storage_bucket,
			})
			self._initialized = True

		self._response_queue: asyncio.Queue[IncomingResponse] = asyncio.Queue()
		self._loop = asyncio.get_running_loop()
		# SupervisedListener instances, keyed by listener name. Populated by
		# the start_*/poll_* methods that own each listener. aclose() iterates
		# this map to stop everything cleanly on shutdown.
		from server.firebase_supervisor import SupervisedListener  # type: ignore
		self._supervised: dict[str, SupervisedListener] = {}
		self._away_mode_cmd_queue: asyncio.Queue[dict] = asyncio.Queue()
		self._status_request_queue: asyncio.Queue[dict] = asyncio.Queue()
		self._push_tokens = PushTokens()
		self._push_tokens_lock = asyncio.Lock()

	async def aclose(self) -> None:
		# Stop supervised listeners first so their watchdogs don't try to
		# reconnect while we're tearing the backend down.
		for sup in list(self._supervised.values()):
			try:
				await sup.stop()
			except Exception as exc:
				if self._logger:
					await self._logger.surface_error(
						f"supervisor_stop_failed: {sup.name} {exc}"
					)
		self._supervised.clear()

	def listener_health(self) -> list:
		"""Return per-listener health snapshots for /healthz.

		Returns a list of dicts (one per supervised listener) with name,
		state, last_event_at_seconds_ago, crash_count, last_crash_at.
		Timestamps are converted to "seconds ago" relative to time.monotonic()
		so the route response is a stable, JSON-friendly shape."""
		import time
		now = time.monotonic()
		out: list = []
		for sup in self._supervised.values():
			h = sup.health()
			out.append({
				"name": h.name,
				"state": h.state,
				"last_event_seconds_ago": (
					(now - h.last_event_at) if h.last_event_at is not None else None
				),
				"crash_count": h.crash_count,
				"last_crash_seconds_ago": (
					(now - h.last_crash_at) if h.last_crash_at is not None else None
				),
			})
		# Stable ordering for diffing.
		out.sort(key=lambda d: d["name"])
		return out

	async def mark_question_cancelled(self, conversation_id: str, request_id: str) -> None:
		# Messages live at /messages/<conv_id>.
		conv_id = conversation_id
		msgs_ref = db.reference(f"messages/{conv_id}")
		card_ids = await self._question_card_ids(conv_id, request_id)
		if card_ids:
			msg_id = card_ids[0]
			await asyncio.to_thread(
				lambda: msgs_ref.child(msg_id).child("cancelled").set(True)
			)
		for card_id in card_ids:
			self._dismiss_question_notification(conv_id, card_id)
		# Cancellation is a resolution — clear the pending_questions record too.
		try:
			await self.remove_pending_question_record(conv_id, request_id)
		except Exception:
			pass  # best-effort cleanup; don't mask the cancel itself

	async def _question_card_ids(self, conv_id: str, request_id: str) -> list[str]:
		"""Every question card written for request_id, in snapshot order. An
		appended background ask writes one card per append under the same
		request_id, and each card posted its own notification."""
		msgs_ref = db.reference(f"messages/{conv_id}")
		def _walk():
			snapshot = msgs_ref.get()
			if not isinstance(snapshot, dict):
				return []
			return [
				msg_id for msg_id, payload in snapshot.items()
				if isinstance(payload, dict) and payload.get("request_id") == request_id
			]
		return await asyncio.to_thread(_walk)

	async def set_pending_question_session(self, conversation_id: str, request_id: str, cli_session_id: str) -> None:
		"""Hand an open question's record to the session that took its asker over."""
		ref = db.reference(f"conversations/{conversation_id}/pending_questions/{request_id}")
		await asyncio.to_thread(ref.update, {"cliSessionId": cli_session_id})

	async def add_pending_question_record(
		self,
		conversation_id: str,
		request_id: str,
		*,
		sender: str,
		msg_id: str | None,
		question_text: str,
		suggestions: list[str] | None = None,
		cli_session_id: str | None = None,
		asked_at: str | None = None,
		background: bool = False,
		approval: bool = False,
	) -> None:
		"""Persist an in-flight ask_human at
		/conversations/<id>/pending_questions/<request_id> per the 2026-05-19 spec."""
		ref = db.reference(f"conversations/{conversation_id}/pending_questions/{request_id}")
		record = {
			"sender": sender,
			"questionText": question_text,
			"cancelled": False,
			"msgId": msg_id,
			"suggestions": suggestions,
			"cliSessionId": cli_session_id,
			"askedAt": asked_at,
		}
		# Absence means blocking; only write the field when True so hydration's
		# absence-as-blocking rule stays intact.
		if background:
			record["background"] = True
		# Marks an approval card's record (server/approvals.py), which hydration
		# cancels rather than parks.
		if approval:
			record["approval"] = True
		await asyncio.to_thread(ref.set, record)

	async def update_pending_question_text(self, conversation_id: str, request_id: str, question_text: str) -> None:
		"""Refresh the record's questionText after Registry.add_background grew it
		with an appended follow-up question."""
		ref = db.reference(f"conversations/{conversation_id}/pending_questions/{request_id}")
		await asyncio.to_thread(lambda: ref.update({"questionText": question_text}))

	async def remove_pending_question_record(
		self,
		conversation_id: str,
		request_id: str,
	) -> None:
		ref = db.reference(f"conversations/{conversation_id}/pending_questions/{request_id}")
		await asyncio.to_thread(ref.delete)

	async def write_agent_status(
		self,
		conv_id: str,
		sender: str,
		state: str,
		detail: str | None,
	) -> None:
		ref = db.reference(f'conversations/{conv_id}/agent_status/{sender}')
		if state == "clear":
			await asyncio.to_thread(ref.delete)
			return
		payload = {
			"state": state,
			"detail": detail,
			"updated_at": {".sv": "timestamp"},  # Firebase server timestamp sentinel
		}
		await asyncio.to_thread(lambda: ref.set(payload))

	async def send_stale_reply_notice(self, conversation_id: str, sender: str) -> None:
		await self.write_conversation_message(
			conversation_id, "system", "system",
			f"Reply for {sender} couldn't be delivered — the question was withdrawn.",
			format="plain",
			rejected=True,
		)

	async def load_away_mode_snapshot(self, registry) -> None:
		def _read():
			global_val = db.reference('global_settings/away_mode').get()
			return global_val
		global_val = await asyncio.to_thread(_read)
		registry.update_global_away_cache(bool(global_val))

	async def start_away_mode_listeners(self, registry) -> None:
		from server.firebase_supervisor import SupervisedListener

		def _on_global(event):
			active = bool(event.data) if event.data is not None else False
			try:
				self._loop.call_soon_threadsafe(registry.update_global_away_cache, active)
			except Exception as exc:
				if self._logger:
					asyncio.run_coroutine_threadsafe(
						self._logger.surface_error(f"away_mode_global listener error: {exc}"),
						self._loop,
					)

		err = self._logger.surface_error if self._logger else _no_op_async_logger
		self._supervised["away_mode_global"] = SupervisedListener(
			name="away_mode_global",
			path="global_settings/away_mode",
			callback=_on_global,
			error_logger=err,
			loop=self._loop,
		)
		self._supervised["away_mode_global"].start()
		# Per-channel away_mode overrides were retired in the conversations redesign.
		# The global flag (above) is the only away-mode signal the server now uses.

	async def reset_all_pending_responses(self) -> None:
		def _reset():
			conversations = db.reference('conversations').get(shallow=True) or {}
			if not isinstance(conversations, dict) or not conversations:
				return
			updates = {f'conversations/{conv_id}/pending_responses': 0 for conv_id in conversations.keys()}
			db.reference().update(updates)
		await asyncio.to_thread(_reset)

	async def clear_unread_counts(self) -> None:
		def _clear():
			conversations = db.reference('conversations').get(shallow=True) or {}
			if not isinstance(conversations, dict) or not conversations:
				return
			db.reference().update({f'conversations/{conv_id}/unread_count': 0 for conv_id in conversations})
		await asyncio.to_thread(_clear)

	async def list_conversation_ids(self) -> list[str]:
		def _get():
			snapshot = db.reference('conversations').get(shallow=True) or {}
			return list(snapshot.keys()) if isinstance(snapshot, dict) else []
		return await asyncio.to_thread(_get)

	async def get_conversation_meta(self, conv_id: str) -> dict | None:
		def _get():
			return db.reference(f"conversations/{conv_id}/meta").get()
		return await asyncio.to_thread(_get)

	async def _delete_conversation_blobs(self, conv_id: str) -> None:
		"""Best-effort: delete every Storage blob referenced by conv_id's message
		nodes (read-before-delete). Degrades silently when Storage is
		unconfigured; a per-blob failure is logged and skipped. NEVER raises -
		the caller must still delete the RTDB nodes."""
		if not self._storage_bucket:
			return
		def _read():
			return db.reference(f"messages/{conv_id}").get()
		try:
			messages = await asyncio.to_thread(_read)
		except Exception as exc:
			if self._logger is not None:
				await self._logger.surface_error(f"blob_cleanup_read_failed conv={conv_id}: {exc}")
			return
		paths = _storage_paths_in_messages(messages)
		if not paths:
			return
		def _delete_blobs():
			failures: list[tuple[str, Exception]] = []
			bucket = storage.bucket(self._storage_bucket)
			for p in paths:
				try:
					bucket.blob(p).delete()
				except Exception as exc:
					failures.append((p, exc))
			return failures
		failures = await asyncio.to_thread(_delete_blobs)
		if failures and self._logger is not None:
			for p, exc in failures:
				await self._logger.surface_error(f"blob_delete_failed conv={conv_id} path={p}: {exc}")

	async def delete_conversation_nodes(self, conv_id: str) -> None:
		"""Atomically delete a conversation's index card and its companion
		top-level /messages and /answers nodes (multi-location update). Storage
		blobs referenced by the message nodes are deleted first (best-effort);
		the RTDB teardown always runs even if a blob delete failed."""
		await self._delete_conversation_blobs(conv_id)
		def _delete():
			db.reference().update({
				f"conversations/{conv_id}": None,
				f"messages/{conv_id}": None,
				f"answers/{conv_id}": None,
			})
		await asyncio.to_thread(_delete)

	async def clear_pending_away_mode_commands(self) -> None:
		"""Clear the queued /away_mode_commands on server startup, before the
		command listener attaches, so a stale toggle left by a crash-before-delete
		cannot replay from the listener's initial snapshot and silently flip away
		mode (M06, decided 2026-06-11).

		Does NOT reset the away flag. Away mode persists across a service restart
		(T-029); the flag is hydrated from Firebase by load_away_mode_snapshot.
		Forcing it off on startup used to be necessary when a restart left
		pre-restart agents without MCP tools, but Claude Code re-establishes its
		MCP session after a restart (verified 2026-07-24), so a pre-restart agent
		resumes rather than getting stuck in a Stop-hook loop.
		"""
		def _clear():
			db.reference('away_mode_commands').delete()
		await asyncio.to_thread(_clear)

	async def delete_legacy_away_mode_node(self) -> None:
		"""One-shot startup migration: delete the old away_mode/ top-level node.
		Idempotent — if the node doesn't exist, this is a no-op."""
		def _do():
			ref = db.reference('away_mode')
			if ref.get(shallow=True) is not None:
				ref.delete()
		await asyncio.to_thread(_do)

	def make_pending_mirror_writer(self):
		"""Returns a sync callable (conversation_id, delta) that schedules an atomic
		pending_responses Firebase increment under /conversations/<conv_id>/pending_responses."""
		import logging as _logging
		def _write(conversation_id: str, delta: int) -> None:
			def _do():
				db.reference(f'conversations/{conversation_id}/pending_responses').set(_increment(delta))
			try:
				_spawn_bg(asyncio.to_thread(_do), label=f"pending_mirror:{conversation_id}:{delta:+d}")
			except RuntimeError:
				# No running loop — common in synchronous unit tests where Registry
				# mutations happen outside an event loop. Production paths always
				# have a loop; an exception here in production is a bug worth seeing.
				_logging.getLogger(__name__).debug(
					"pending_mirror skipped: no running event loop (conversation_id=%s, delta=%d)",
					conversation_id, delta,
				)
		return _write

	async def _send_fcm(
		self,
		channel_key: str,
		message_type: str,
		sender: str,
		content: str,
		fcm_data: dict,
		*,
		format: str = "plain",
		suggestions: list[str] | None = None,
		filename: str | None = None,
		session_id: str | None = None,
		spoken: str | None = None,
	) -> None:
		title = (
			f"Question from {sender}" if message_type == "question"
			else f"Update from {sender}"
		)
		title_provider = getattr(self, "_title_provider", None)
		fcm_data = push_data(
			fcm_data, title=title, body=content, sender=sender, format=format,
			conversation_title=title_provider(channel_key) if title_provider is not None else None,
			session_id=session_id, suggestions=suggestions, filename=filename, spoken=spoken,
		)
		await self._push(fcm_data, topic="questions" if message_type == "question" else "notifications")

	async def _push(self, data: dict[str, str], *, topic: str, priority: str = "high") -> None:
		"""Send to every device that registered itself. The topic, which is public,
		gets it only while none of them is a real phone: until the app that
		registers is installed, or when the phone's token has just turned out dead.

		Data-only messages: onMessageReceived runs on the client in foreground,
		background, AND killed states, so the client always controls the PendingIntent
		and its extras. Any android.notification field (even just channel_id) flips
		FCM into "notification message" mode and lets Android render the tray entry
		itself, bypassing our service - so we do NOT set AndroidNotification here.
		They need high priority to avoid doze deferral."""
		if self._push_tokens.is_stale:
			await self._read_stale_push_tokens()
		android = messaging.AndroidConfig(priority=priority)
		tried_tokens: set[str] = set()
		reached_devices: set[str] = set()
		dead, failures = [], []
		is_phone_reached = False
		# The phone may register while this is going out, so look again after each round, and judge
		# by what was sent to, never by what is registered by then.
		while targets := [t for t in self._push_tokens.targets() if t[0] not in reached_devices and t[1] not in tried_tokens]:
			results = await asyncio.gather(
				*(asyncio.to_thread(messaging.send, messaging.Message(token=token, data=data, android=android)) for _, token, _ in targets),
				return_exceptions=True,
			)
			for (device_id, token, is_phone), result in zip(targets, results):
				tried_tokens.add(token)
				if isinstance(result, (messaging.UnregisteredError, messaging.SenderIdMismatchError)):
					self._push_tokens.forget(device_id, token)
					dead.append((device_id, token, result))
					continue
				# An error that says nothing of the token counts as reached: it may have arrived.
				reached_devices.add(device_id)
				is_phone_reached = is_phone_reached or is_phone
				if isinstance(result, BaseException):
					failures.append(result)
		if not is_phone_reached:
			try:
				await asyncio.to_thread(messaging.send, messaging.Message(topic=topic, data=data, android=android))
			except Exception as exc:
				failures.append(exc)
		for device_id, token, error in dead:
			await self._blank_push_token(device_id, token, error)
		if failures:
			self._push_tokens.note_error(str(failures[0]))
			raise failures[0]

	async def _read_stale_push_tokens(self) -> None:
		try:
			await self.refresh_push_tokens()
		except Exception as exc:
			self._push_tokens.note_error(f"push_tokens could not be read: {exc}")
			# What was known is most likely still right. With nothing known, there is nobody to send to.
			if not self._push_tokens.is_loaded:
				raise

	async def _blank_push_token(self, device_id: str, token: str, error: Exception) -> None:
		"""Take a token FCM called dead out of its record, unless that holds another
		one by now. Blanked, because a transaction cannot delete."""
		def blank(current):
			if current != token:
				raise _TokenReplaced
			return ""
		try:
			await asyncio.to_thread(lambda: db.reference(f"push_tokens/{device_id}/token").transaction(blank))
			if self._logger:
				await self._logger.info(f"push_token_dropped: device={device_id} {type(error).__name__}")
		except _TokenReplaced:
			pass
		except Exception as exc:
			if self._logger:
				await self._logger.surface_error(f"push_token_drop_error: device={device_id} {exc}")

	async def refresh_push_tokens(self) -> None:
		# One read at a time, so that an older one never lands last.
		async with self._push_tokens_lock:
			self._push_tokens.replace(await asyncio.to_thread(lambda: db.reference("push_tokens").get()))

	async def start_push_token_listener(self) -> None:
		from server.firebase_supervisor import SupervisedListener

		async def _refresh() -> None:
			try:
				await self.refresh_push_tokens()
			except Exception as exc:
				self._push_tokens.mark_stale()
				if self._logger:
					await self._logger.surface_error(f"push_tokens_read_error: {exc}")

		def _on_event(_event) -> None:
			self._loop.call_soon_threadsafe(lambda: _spawn_bg(_refresh(), label="push_tokens"))

		self._supervised["push_tokens"] = SupervisedListener(
			name="push_tokens",
			path="push_tokens",
			callback=_on_event,
			error_logger=self._logger.surface_error if self._logger else _no_op_async_logger,
			loop=self._loop,
		)
		self._supervised["push_tokens"].start()

	def push_health(self) -> dict:
		return self._push_tokens.health()

	def _dismiss_question_notification(self, conv_id: str, msg_id: str) -> None:
		"""Clear a question's notification on the phone once the question has
		ended; Wear OS bridging clears the watch's copy. Backgrounded so no
		terminal path waits on FCM."""
		_spawn_bg(self._send_question_dismissal(conv_id, msg_id), label=f"fcm_dismiss:{conv_id}:{msg_id}")

	async def _dismiss_answered_question(self, conv_id: str, card_id: str) -> None:
		"""Dismiss every card of the question John's reply answered: the attached
		card, then any other card under its request_id (an appended background
		ask). A failed lookup still dismisses the attached card."""
		card_ids = [card_id]
		try:
			request_id = await asyncio.to_thread(
				lambda: db.reference(f"messages/{conv_id}/{card_id}/request_id").get()
			)
			if request_id:
				card_ids += [c for c in await self._question_card_ids(conv_id, request_id) if c != card_id]
		except Exception as exc:
			if self._logger:
				await self._logger.surface_error(f"firebase_dismiss_lookup_error: conv={conv_id} msg={card_id} {exc}")
		for c in card_ids:
			self._dismiss_question_notification(conv_id, c)

	async def _send_question_dismissal(self, conv_id: str, msg_id: str) -> None:
		# Normal priority: FCM may demote an app's high-priority messages when
		# they show no notification, and question pushes depend on high
		# priority. A dismiss can wait for the phone to wake. No body, so a
		# phone build without the dismiss handler drops it unseen.
		data = {"conv_id": conv_id, "sb_message_type": "dismiss", "message_id": msg_id}
		try:
			await self._push(data, topic="questions", priority="normal")
		except Exception as exc:
			if self._logger:
				await self._logger.surface_error(f"firebase_fcm_dismiss_error: conv={conv_id} msg={msg_id} {exc}")

	async def fetch_database_rules(self) -> str:
		"""Read the DEPLOYED RTDB rules via the REST management endpoint
		(<database_url>/.settings/rules.json), authenticated with the admin
		credential's OAuth token. Read-only; used by the startup rules audit
		(server/rules_audit.py, REV-004)."""
		def _do_fetch() -> str:
			import urllib.request
			app = firebase_admin.get_app()
			token = app.credential.get_access_token().access_token
			url = f"{self._database_url.rstrip('/')}/.settings/rules.json?access_token={token}"
			with urllib.request.urlopen(url, timeout=10) as resp:
				return resp.read().decode("utf-8")
		return await asyncio.to_thread(_do_fetch)

	async def read_document(self, conv_id: str, msg_id: str) -> tuple[bytes, str]:
		"""Return (bytes, filename) for a document message, downloading the blob via
		the Admin SDK. Raises LookupError if the message is missing, is not a
		document, or has no resolvable storage path. Raises ValueError if the blob
		exceeds _MAX_DOCUMENT_BYTES (guard fires before download)."""
		from server.gateway.document import _blob_path_from_url, _MAX_DOCUMENT_BYTES

		msg = await asyncio.to_thread(
			lambda: db.reference(f"messages/{conv_id}/{msg_id}").get()
		)
		if not isinstance(msg, dict) or msg.get("type") != "document":
			raise LookupError(f"no document message at {conv_id}/{msg_id}")

		filename = msg.get("filename") or "document"
		blob_path = msg.get("storage_path") or _blob_path_from_url(msg.get("url"))
		if not blob_path:
			raise LookupError(f"document message has no resolvable blob path: {conv_id}/{msg_id}")

		def _download():
			bucket = storage.bucket(self._storage_bucket)
			blob = bucket.blob(blob_path)
			blob.reload()  # populate metadata (size) before downloading
			if blob.size is not None and blob.size > _MAX_DOCUMENT_BYTES:
				raise ValueError(f"document exceeds max size ({blob.size} bytes, max {_MAX_DOCUMENT_BYTES})")
			return blob.download_as_bytes()

		data = await asyncio.to_thread(_download)
		return data, filename

	async def _upload_file(self, local_path: Path) -> tuple[str, str]:
		if not self._storage_bucket:
			raise ValueError("Firebase Storage not configured (missing FIREBASE_STORAGE_BUCKET)")

		def _do_upload():
			bucket = storage.bucket(self._storage_bucket)
			blob_name = f"documents/{_uuid.uuid4().hex}/{local_path.name}"
			blob = bucket.blob(blob_name)
			blob.upload_from_filename(str(local_path))
			url = blob.generate_signed_url(version="v4", expiration=7 * 24 * 60 * 60)
			return url, blob_name

		return await asyncio.to_thread(_do_upload)

	async def _upload_bytes(self, filename: str, data: bytes) -> tuple[str, str]:
		from server.gateway.document import guess_content_type
		if not self._storage_bucket:
			raise ValueError("Firebase Storage not configured (missing FIREBASE_STORAGE_BUCKET)")

		def _do_upload():
			bucket = storage.bucket(self._storage_bucket)
			blob_name = f"documents/{_uuid.uuid4().hex}/{filename}"
			blob = bucket.blob(blob_name)
			blob.upload_from_string(data, content_type=guess_content_type(filename))
			url = blob.generate_signed_url(version="v4", expiration=7 * 24 * 60 * 60)
			return url, blob_name

		return await asyncio.to_thread(_do_upload)

	async def send_timeout_followup(
		self,
		request_id: str,
		conversation_id: str,
		timeout_seconds: int,
		correlation: CorrelationToken,
	) -> None:
		try:
			await self.write_conversation_message(
				conversation_id, "system", "notify",
				f"Question timed out after {timeout_seconds}s (request: {request_id})",
			)
		except Exception as exc:
			if self._logger:
				await self._logger.surface_error(f"firebase_timeout_notify_error: {exc}")

	async def delete_response_slot(self, slot: str) -> None:
		def _delete():
			# Slots are full RTDB paths under the top-level answers node
			# ("answers/<conv_id>/<request_id>"). Anything else is a bug
			# upstream; refuse rather than delete an arbitrary path.
			if slot.startswith("answers/"):
				db.reference(slot).delete()
		await self._loop.run_in_executor(None, _delete)

	async def poll_away_mode_commands(self) -> AsyncIterator[dict]:
		async def _enqueue(cmd: dict) -> None:
			await self._away_mode_cmd_queue.put(cmd)
		self._start_command_listener("away_mode_commands", _enqueue)
		while True:
			yield await self._away_mode_cmd_queue.get()

	async def poll_status_request_commands(self) -> AsyncIterator[dict]:
		async def _enqueue(cmd: dict) -> None:
			await self._status_request_queue.put(cmd)
		self._start_command_listener(
			"widget/status_request", _enqueue, name="status_request", stale_notice=False,
		)
		while True:
			yield await self._status_request_queue.get()

	async def poll_responses(self) -> AsyncIterator[IncomingResponse]:
		# Answers arrive via start_conversation_answers_listener, which
		# enqueues IncomingResponse onto _response_queue; this iterator just
		# drains the queue.
		while True:
			yield await self._response_queue.get()

	async def write_admin_notification(self, text: str) -> None:
		"""Push a system broadcast to /admin_notifications/<push_key>.
		Phone-side admin listener surfaces these in a dedicated synthetic channel."""
		from datetime import datetime, timezone
		now = datetime.now(timezone.utc).isoformat()
		ref = db.reference("admin_notifications").push()
		payload = {
			"sender": "system",
			"type": "notify",
			"text": text,
			"format": "markdown",
			"timestamp": now,
		}
		await asyncio.to_thread(ref.set, payload)

	async def list_admin_notifications(self) -> dict:
		def _get():
			return db.reference("admin_notifications").get() or {}
		return await asyncio.to_thread(_get)

	async def delete_admin_notifications(self, keys) -> None:
		keys = list(keys)
		if not keys:
			return
		def _delete():
			db.reference("admin_notifications").update({k: None for k in keys})
		await asyncio.to_thread(_delete)

	async def send_text(self, text: str, *, push: bool = True) -> None:
		# The line in the app comes first: it is what stays when the push fails.
		await self.write_admin_notification(text)
		if self._logger:
			await self._logger.info(f"admin_notice: push={push} {text[:200]}")
		if not push:
			return
		try:
			# No conv_id: the phone shows it on its Updates channel, with nothing to reply to.
			data = {"title": "Switchboard", "body": text[:MAX_BODY_CHARS], "sb_message_type": "notify", "message_id": f"admin-{_uuid.uuid4().hex[:12]}"}
			await self._push(data, topic="notifications")
		except Exception as exc:
			if self._logger:
				await self._logger.surface_error(f"firebase_fcm_error: {exc}")

	# -------------------------------------------------------------------------
	# New-schema node writers (Task 29)
	# -------------------------------------------------------------------------

	async def delete_open_conversation_node(self) -> None:
		"""One-shot chunk 5 cleanup: the open-marker RTDB node is retired; deleting
		it sends the phone's open-accent listener a permanent null."""
		await asyncio.to_thread(lambda: db.reference("global_settings/open_conversation_id").delete())

	async def set_global_away_mode(self, value: bool) -> None:
		"""Write the away-mode flag to /global_settings/away_mode."""
		ref = db.reference("global_settings/away_mode")
		await asyncio.to_thread(ref.set, bool(value))

	async def set_global_wsl_available(self, available: bool) -> None:
		"""Write whether WSL is detected on this host to /global_settings/wsl_available."""
		ref = db.reference("global_settings/wsl_available")
		await asyncio.to_thread(ref.set, bool(available))

	async def publish_spawn_options(self, catalog: dict) -> None:
		"""Full-node overwrite of /spawn_options with the per-CLI pick lists the
		spawn dialogs render and the server validates against."""
		from server.clock import now_iso
		payload = {"published_at": now_iso(), **catalog}
		ref = db.reference("spawn_options")
		await asyncio.to_thread(ref.set, payload)

	async def write_quota(self, quota: dict | None) -> None:
		"""Publish the account's plan usage as the sessions' mods report it.
		firebase_admin rejects set(None), so None deletes the node."""
		ref = db.reference("quota")
		if quota is None:
			await asyncio.to_thread(ref.delete)
		else:
			await asyncio.to_thread(lambda: ref.set(quota))

	async def write_pr_inbox(self, node: dict) -> None:
		"""Publish the pull request lists as the PR bridge read them."""
		await asyncio.to_thread(lambda: db.reference("pr_inbox").set(node))

	async def write_pr_auto(self, node: dict) -> None:
		"""Publish the auto mode's switches, limits and team for the phone's usage page."""
		await asyncio.to_thread(lambda: db.reference("pr_auto").set(node))

	async def write_pr_bridge_alive(self, alive: bool) -> None:
		await asyncio.to_thread(lambda: db.reference("pr_inbox/bridge_alive").set(alive))

	async def update_pr_rounds(self, changes: dict[str, dict | None]) -> None:
		"""Write or, for None, delete the respond rounds the phone can open."""
		await asyncio.to_thread(lambda: db.reference("pr_rounds").update(changes))

	async def list_pr_round_nodes(self) -> list[str]:
		found = await asyncio.to_thread(lambda: db.reference("pr_rounds").get(shallow=True))
		return list(found) if isinstance(found, dict) else []

	async def write_pr_result(self, command_id: str, state: str, text: str) -> None:
		"""What became of something the phone asked of a round, under the
		entry's own id."""
		from server.clock import now_iso
		node = {"state": state, "text": text, "at": now_iso()}
		await asyncio.to_thread(lambda: db.reference(f"pr_results/{command_id}").set(node))

	async def list_pr_results(self) -> dict:
		found = await asyncio.to_thread(lambda: db.reference("pr_results").get())
		return found if isinstance(found, dict) else {}

	async def delete_pr_results(self, ids) -> None:
		await asyncio.to_thread(lambda: db.reference("pr_results").update({i: None for i in ids}))

	async def write_reply_result(self, command_id: str, state: str) -> None:
		"""The receipt for one of John's replies to a notification, under the
		message command's own key (server/notification_replies.py)."""
		from server.clock import now_iso
		node = {"state": state, "at": now_iso()}
		await asyncio.to_thread(lambda: db.reference(f"reply_results/{command_id}").set(node))

	async def reply_result_exists(self, command_id: str) -> bool:
		return await asyncio.to_thread(lambda: db.reference(f"reply_results/{command_id}").get()) is not None

	async def get_message_suggestions(self, conv_id: str, message_id: str) -> list[str]:
		"""The replies a message offers. No replies when its row is gone, or never was: an id that
		can be no key is read as one, since the caller asks again until it is answered."""
		try:
			ref = db.reference(f"messages/{conv_id}/{message_id}/suggestions")
		except ValueError:
			return []
		found = await asyncio.to_thread(ref.get)
		return [reply for reply in found if isinstance(reply, str)] if isinstance(found, list) else []

	async def list_reply_results(self) -> dict:
		found = await asyncio.to_thread(lambda: db.reference("reply_results").get())
		return found if isinstance(found, dict) else {}

	async def delete_reply_results(self, ids) -> None:
		await asyncio.to_thread(lambda: db.reference("reply_results").update({i: None for i in ids}))

	async def write_held_reply(self, session_id: str, reply_id: str, node: dict) -> None:
		"""Something John said to a session that is not running (server/held_replies.py)."""
		await asyncio.to_thread(lambda: db.reference(f"held_replies/{session_id}/{reply_id}").set(node))

	async def move_held_replies(self, old: str, new: str, replies: dict[str, dict]) -> None:
		changes = {f"{new}/{i}": node for i, node in replies.items()} | {f"{old}/{i}": None for i in replies}
		await asyncio.to_thread(lambda: db.reference("held_replies").update(changes))

	async def delete_held_replies(self, session_id: str, reply_ids: list[str]) -> None:
		# By id: another may be written for the session while this runs.
		await asyncio.to_thread(lambda: db.reference(f"held_replies/{session_id}").update({i: None for i in reply_ids}))

	async def send_pr_push(self, body: str, announce_id: str, *, title: str = "Pull requests", target: str = "list") -> None:
		"""Tell the phone what newly waits on John; a tap opens the lists, or
		the round `target` names (`round:<key>`). No conversation is involved, so nothing is written but the notification. A
		repeat of the same announcement replaces it on the phone."""
		raw = body.encode("utf-8")
		if len(raw) > _PR_PUSH_MAX_BYTES:
			body = raw[:_PR_PUSH_MAX_BYTES].decode("utf-8", "ignore") + "..."
		data = {
			"sb_message_type": "pr", "title": title, "body": body,
			"pr_target": target, "message_id": f"pr-{announce_id}",
		}
		await self._push(data, topic="notifications")

	async def read_quota(self) -> dict | None:
		"""The last published plan usage, for the quota store to start from."""
		value = await asyncio.to_thread(lambda: db.reference("quota").get())
		return value if isinstance(value, dict) else None

	async def write_presence(self, server_at: str) -> None:
		"""Publish the server's heartbeat: the phone's and Operator's sign that
		the server is up and reaching Firebase."""
		await asyncio.to_thread(lambda: db.reference("presence/server_at").set(server_at))

	async def write_widget_status(self, status: dict) -> None:
		"""Publish the Claude service-status view (level, description, incidents,
		fetched_at, watch_state, button) for all surfaces to render."""
		await asyncio.to_thread(lambda: db.reference("widget/status").set(status))

	async def write_session_record(self, cli_session_id: str, payload: dict) -> None:
		"""Publish one session record under /sessions/<cli_session_id>. Ids are
		uuid-like and RTDB-safe as-is."""
		await asyncio.to_thread(lambda: db.reference(f"sessions/{cli_session_id}").set(payload))

	async def delete_session_record(self, cli_session_id: str) -> None:
		def _delete():
			db.reference(f"sessions/{cli_session_id}").delete()
			db.reference(f"session_acks/{cli_session_id}").delete()
			db.reference(f"session_commands/{cli_session_id}").delete()
			db.reference(f"session_last/{cli_session_id}").delete()
		await asyncio.to_thread(_delete)

	async def write_session_commands(self, cli_session_id: str, commands: list[dict]) -> None:
		"""Publish the slash commands a session's agent can run, for the phone's
		reply box. Its own node, because the phone and Operator load all of
		sessions/ and every status change rewrites a record there."""
		ref = db.reference(f"session_commands/{cli_session_id}")
		await asyncio.to_thread(lambda: ref.set({"commands": commands}))

	async def write_session_last(self, cli_session_id: str, node: dict) -> None:
		"""Publish what a session last said, in a node of its own for the same reason."""
		await asyncio.to_thread(lambda: db.reference(f"session_last/{cli_session_id}").set(node))

	async def set_session_home(self, session_id: str, conv_id: str | None) -> None:
		"""Persist a cli session's home-conversation pointer.

		Pass conv_id=None to delete the stored pointer (idempotent — Firebase
		delete on a missing node is a no-op). Used by session-fallback to clear
		a stale home pointer once the home conversation has ended and the
		session has gone dormant."""
		ref = db.reference(f"cli_sessions/{session_id}/home_conversation_id")
		if conv_id is None:
			await asyncio.to_thread(ref.delete)
		else:
			await asyncio.to_thread(ref.set, conv_id)

	async def write_conversation_member(self, conv_id: str, member) -> None:
		"""Write a member entry under /conversations/<id>/members_active/<sender>."""
		ref = db.reference(f"conversations/{conv_id}/members_active/{member.sender}")
		await asyncio.to_thread(ref.set, _member_payload(member))

	async def set_conversation_state(self, conv_id: str, state: str, *, ended_at: float | None = None) -> None:
		"""Update a conversation's state (active/ended) at /conversations/<id>/meta/state.
		Hydration reads from meta.state — writing the top-level /state path was a bug
		that let Ended conversations resurrect on restart."""
		if ended_at is not None:
			# One update so the state and the end time land together.
			meta_ref = db.reference(f"conversations/{conv_id}/meta")
			await asyncio.to_thread(meta_ref.update, {"state": state, "ended_at": ended_at})
			return
		ref = db.reference(f"conversations/{conv_id}/meta/state")
		await asyncio.to_thread(ref.set, state)

	async def write_conversation_meta(
		self,
		conv_id: str,
		*,
		title: str,
		state: str,
		continued_from: str | None,
		created_at: float,
		last_activity_at: float,
		ended_at: float | None,
		hidden: bool,
		origin: str | None = None,
		title_source: str | None = None,
		agent_title: str | None = None,
	) -> None:
		"""Write the top-level conversation fields (everything except members and messages)."""
		ref = db.reference(f"conversations/{conv_id}/meta")
		# update() not set(): set() overwrites the whole /meta node and would
		# clobber sibling fields (preview) if ever called on an existing
		# conversation (F-80). All current callers are creation-only, but the
		# partial write makes the method safe to call post-creation too.
		payload = {
			"title": title[:MAX_CONVERSATION_TITLE_CHARS],
			"state": state,
			"continued_from": continued_from,
			"created_at": created_at,
			"last_activity_at": last_activity_at,
			"ended_at": ended_at,
			"hidden": hidden,
		}
		if origin is not None:
			payload["origin"] = origin
		if title_source is not None:
			payload["title_source"] = title_source
		if agent_title is not None:
			payload["agent_title"] = agent_title
		await asyncio.to_thread(lambda: ref.update(payload))

	async def remove_conversation_member(self, conv_id: str, sender: str) -> None:
		"""Remove a member entry under /conversations/<id>/members_active/<sender>."""
		ref = db.reference(f"conversations/{conv_id}/members_active/{sender}")
		await asyncio.to_thread(ref.delete)

	async def move_conversation_member(self, source_id: str, target_id: str, member, old_sender: str, *, end_source: bool = False, ended_at: float | None = None) -> None:
		"""Move a member between conversations as ONE multi-location update
		(REV-104): remove from source, add to target, optionally end the
		source. Member nodes are keyed by the raw sender string (the same
		convention as write/remove_conversation_member); the state path is
		meta/state - hydration reads meta.state, the top-level path was a
		resurrection bug."""
		updates = {
			f"conversations/{source_id}/members_active/{old_sender}": None,
			f"conversations/{target_id}/members_active/{member.sender}": _member_payload(member),
		}
		if end_source:
			updates[f"conversations/{source_id}/meta/state"] = "ended"
			if ended_at is not None:
				updates[f"conversations/{source_id}/meta/ended_at"] = ended_at
		ref = db.reference()
		await asyncio.to_thread(ref.update, updates)

	async def write_conversation_member_history(self, conv_id: str, member) -> None:
		"""Write a departed member to /conversations/<id>/members_history/<sender>.
		Keyed by sender (same convention as members_active). Includes parting
		metadata (left_at, session_ended_at, session_end_reason) so hydration can
		restore members_history after restart."""
		ref = db.reference(f"conversations/{conv_id}/members_history/{member.sender}")
		await asyncio.to_thread(ref.set, {
			"cli_session_id": member.cli_session_id,
			"sender": member.sender,
			"cwd": member.cwd,
			"surface": member.surface,
			"alive": member.alive,
			"session_lost_permanently": member.session_lost_permanently,
			"session_ended_at": member.session_ended_at,
			"session_end_reason": member.session_end_reason,
			"joined_at": member.joined_at,
			"left_at": member.left_at,
			"last_seen_seq": member.last_seen_seq,
		})

	async def write_conversation_message(
		self,
		conv_id: str,
		sender_or_message,
		message_type: str | None = None,
		text: str | None = None,
		*,
		request_id: str | None = None,
		format: str = "plain",
		suggestions: list[str] | None = None,
		title: str | None = None,
		url: str | None = None,
		filename: str | None = None,
		attached_to_msg_id: str | None = None,
		rejected: bool = False,
		suppress_push: bool = False,
		command_id: str | None = None,
		content: bytes | None = None,
		session_id: str | None = None,
		spoken: str | None = None,
	):
		"""Append a message to /messages/<conv_id>.

		Two call forms are accepted:

		1. Legacy dict form (used by conversation_ops / dispatch callers that pass
		   the in-memory message dict directly):
		     write_conversation_message(conv_id, message_dict) -> str (push key)

		2. Expanded keyword form (matches write_channel_message semantics; used by
		   all migrated callers that previously called write_channel_message):
		     write_conversation_message(conv_id, sender, message_type, text, ...)
		     -> tuple[CorrelationToken, str | None]  i.e. (correlation, msg_id)

		session_id (the session that sent it) and spoken (what the car reads in
		place of the text) go into the push only, never into the message row.

		Returns:
		  - dict form: str push key (for backward compat)
		  - expanded form: (correlation, msg_id) tuple matching write_channel_message
		    return semantics so callers are drop-in replaceable.
		"""
		from datetime import datetime, timezone

		# ---- Legacy dict form: second arg is a dict --------------------------------
		if isinstance(sender_or_message, dict):
			message = sender_or_message
			ref = db.reference(f"messages/{conv_id}").push()
			await asyncio.to_thread(ref.set, message)
			return ref.key

		# ---- Expanded form: second arg is sender string ----------------------------
		sender = sender_or_message
		if message_type is None or text is None:
			raise TypeError("write_conversation_message: message_type and text are required when sender is a str")

		# Document upload: if url is a local path, or the bytes came with the call
		# (read in the session, as a WSL session's are), upload to Firebase Storage first
		effective_url = url
		effective_filename = filename
		storage_path = None
		if message_type == "document" and content is not None:
			try:
				effective_url, storage_path = await self._upload_bytes(filename, content)
				if self._logger:
					await self._logger.info(f"firebase_upload_success: {effective_url}")
			except Exception as exc:
				# Fail loudly, as a path upload does below.
				if self._logger:
					await self._logger.surface_error(f"firebase_upload_failed: {exc}")
				raise
		elif message_type == "document" and url and not (url.startswith("http://") or url.startswith("https://")):
			try:
				from pathlib import Path as _Path
				path = _Path(url)
				effective_url, storage_path = await self._upload_file(path)
				if effective_filename is None:
					effective_filename = path.name
				if self._logger:
					await self._logger.info(f"firebase_upload_success: {effective_url}")
			except Exception as exc:
				# Fail loudly: do NOT fall through writing the local filesystem
				# path as the message url (the phone can't fetch it, and the
				# agent would be told "ok"). Re-raise so send_document_human's
				# try/except returns an ERROR string to the agent.
				if self._logger:
					await self._logger.surface_error(f"firebase_upload_failed: {exc}")
				raise

		now = datetime.now(timezone.utc).isoformat()
		payload = {
			"type": message_type,
			"sender": sender,
			"text": text,
			"format": format,
			"timestamp": now,
			"cancelled": False,
			"rejected": rejected,
		}
		if title is not None:
			payload["title"] = title[:80]
		if request_id is not None:
			payload["request_id"] = request_id
		if effective_url is not None:
			payload["url"] = effective_url
		if effective_filename is not None:
			payload["filename"] = effective_filename
		if storage_path is not None:
			payload["storage_path"] = storage_path
		if suggestions is not None:
			payload["suggestions"] = list(suggestions)
		if attached_to_msg_id is not None:
			payload["attached_to_msg_id"] = attached_to_msg_id
		if command_id is not None:
			payload["command_id"] = command_id

		if self._logger:
			await self._logger.info(f"firebase_write_conv_message: {conv_id}")

		# Auto-unhide conversation on question writes — mirror the write_channel_message
		# behaviour so the phone surfaces the conversation when a question arrives.
		if message_type == "question":
			await asyncio.to_thread(lambda: db.reference(f"conversations/{conv_id}/meta/hidden").set(False))

		ref = db.reference(f"messages/{conv_id}").push()
		await asyncio.to_thread(ref.set, payload)
		msg_id = ref.key

		# John's reply attached to a question ends it, whichever surface sent the
		# answer. Cancel-side endings dismiss in mark_question_cancelled instead.
		# The card lookup runs in the background so the reply write waits on nothing.
		if message_type == "human" and attached_to_msg_id is not None:
			_spawn_bg(
				self._dismiss_answered_question(conv_id, attached_to_msg_id),
				label=f"fcm_dismiss_answered:{conv_id}:{attached_to_msg_id}",
			)

		# At-desk gate: only allowlist types buzz when away mode is off
		provider = getattr(self, "_away_mode_provider", None)
		held_at_desk = provider is not None and not provider() and message_type not in ("question", "notify", "document")

		# Atomically increment unread_count for every non-human message the
		# at-desk gate lets through: John reads the rest at his terminal, and a
		# mark for them would stay until he opens the conversation on the phone
		# or next leaves away mode.
		if message_type != "human" and not held_at_desk:
			try:
				def _bump_unread():
					db.reference(f"conversations/{conv_id}/unread_count").set(_increment(1))
				await asyncio.to_thread(_bump_unread)
			except Exception:
				pass  # best-effort; don't fail the message write on counter glitch

		# Update conversation-level last_activity_at + preview (mirrors channel behaviour).
		# last_activity_at is a FLOAT seconds-since-epoch in meta (Android reads it as
		# Double); the message's `timestamp` field above uses ISO-string for the message
		# log. Using the iso string here would clobber the float and break Android's
		# parse, dropping the conversation row from Page A.
		preview = text[:120].replace("\n", " ").strip()
		now_ts = datetime.now(timezone.utc).timestamp()
		await asyncio.to_thread(lambda: db.reference(f"conversations/{conv_id}/meta").update({
			"last_activity_at": now_ts,
			"preview": preview,
		}))

		# FCM notification.
		# suppress_push (REV-109): a rate-limited agent_msg still writes and
		# bumps unread, but must not buzz the phone.
		if message_type != "human" and not suppress_push and not held_at_desk:
			fcm_data: dict = {
				"conv_id": conv_id,
				"sb_message_type": message_type,
				"message_id": msg_id,
			}
			if message_type == "question" and request_id is not None:
				fcm_data["request_id"] = request_id
			try:
				await self._send_fcm(
					conv_id, message_type, sender, text, fcm_data,
					format=format, suggestions=suggestions, filename=effective_filename, session_id=session_id, spoken=spoken,
				)
			except Exception as exc:
				if self._logger:
					await self._logger.surface_error(f"firebase_fcm_error: {exc}")

		# Correlation is the conversation id; answers resolve by (conv_id, request_id).
		return conv_id, msg_id

	async def set_conversation_last_activity(self, conv_id: str, ts: float) -> None:
		"""Update /conversations/<id>/meta/last_activity_at."""
		ref = db.reference(f"conversations/{conv_id}/meta/last_activity_at")
		await asyncio.to_thread(ref.set, ts)

	async def write_conversation_title(self, conv_id: str, title: str, title_source: str | None = None, agent_title: str | None = None) -> None:
		"""Update /conversations/<id>/meta/title without touching sibling fields.
		Targeted update (not a full meta set) so a post-creation title change
		from message_and_await_agent reaches the phone without clobbering
		preview, state, or activity timestamps (M3).

		title_source travels in the SAME update as the title it describes: split
		across two writes, a crash between them would leave a title whose
		provenance says something else, and the sync guard reads that provenance."""
		ref = db.reference(f"conversations/{conv_id}/meta")
		payload = {"title": title[:MAX_CONVERSATION_TITLE_CHARS]}
		if title_source is not None:
			payload["title_source"] = title_source
		if agent_title is not None:
			payload["agent_title"] = agent_title
		await asyncio.to_thread(lambda: ref.update(payload))

	def _schedule_command_delete(self, node: str, cmd_id: str) -> None:
		"""Bridge-safe Firebase delete from a listener-thread callback (M32):
		loop.run_in_executor is not thread-safe off-loop, so bounce via
		call_soon_threadsafe and do the blocking delete in a worker thread."""
		def _delete():
			db.reference(f"{node}/{cmd_id}").delete()
		self._loop.call_soon_threadsafe(
			lambda: _spawn_bg(asyncio.to_thread(_delete), label=f"fb_command_delete:{node}/{cmd_id}"),
		)

	def _start_command_listener(
		self, node: str, handler, *, name: str | None = None,
		delete_before_dispatch: bool = False, stale_notice: bool = True,
		pass_command_id: bool = False,
	) -> None:
		"""Shared listener for the /<node> command queues (combine_commands,
		force_end_commands, spawn_commands, away_mode_commands, widget/status_request).

		- `name` overrides the /healthz supervisor key (defaults to node).
		- `stale_notice` suppresses the phone notice for transient idempotent
		  commands (the drop is still logged and deleted).
		- `pass_command_id` calls handler(cmd, command_id=<push key>) so the
		  handler can stamp its output with the entry the client wrote. Off by
		  default; only the message listener sets it.
		- Processes the initial snapshot as well as incremental puts, so
		  commands written while the server was down are dispatched on
		  (re)connect (H12/M13; T-015 queue-until-online).
		- Gates every dispatch on the command's issued_at freshness: commands
		  older than command_ttl_seconds are deleted with a phone-visible
		  notice (unless stale_notice=False), never executed and never silently
		  dropped, and always logged (decided 2026-06-11). Missing/unparseable
		  stamps fail open (dispatch).
		- Delivery is at-least-once for idempotent handlers (combine/
		  force_end/convene): the delete runs only after the handler completes
		  without raising, so a crash or a raising handler leaves the entry to
		  re-deliver on the next restart snapshot; a per-run processed-id set
		  dedupes redeliveries within this process. A deduped redelivery is
		  not re-deleted; a lingering entry is executed or TTL-dropped by a
		  later restart.
		- delete_before_dispatch=True switches to at-most-once for a
		  NON-idempotent handler (spawn mints a conversation and launches a
		  process every run, so a replay double-spawns). The command is
		  deleted and the delete is awaited BEFORE the handler runs, so a
		  crash cannot replay it from the next restart snapshot. A lost spawn
		  (crash after the delete commits but before the launcher fires) is
		  the safer failure mode — John re-taps when nothing appears, versus a
		  confusing duplicate agent in a phantom conversation.
		- Runs on the Firebase SDK listener thread: every loop-affined call
		  is bridged via call_soon_threadsafe (M32).
		"""
		from server.firebase_supervisor import SupervisedListener
		key = name or node
		if key in self._supervised:
			return

		processed: set[str] = set()

		def _invoke(c: dict, cid: str):
			return handler(c, command_id=cid) if pass_command_id else handler(c)

		def _dispatch_entry(cmd_id: str, cmd: dict) -> None:
			if cmd_id in processed:
				return
			processed.add(cmd_id)
			age = command_age_seconds(cmd.get("issued_at"))
			ttl = command_ttl_seconds(cmd)
			if age is not None and age > ttl:
				if self._logger:
					log_coro = self._logger.surface_error(
						f"stale_command_dropped: {key}/{cmd_id} issued_at={cmd.get('issued_at')}"
					)
					self._loop.call_soon_threadsafe(
						lambda c=log_coro: _spawn_bg(c, label=f"fb_stale_command_log:{key}/{cmd_id}"),
					)
				# The phone gives up on a reply itself, and says so with John's words. One
				# still here may be a copy of a reply that was delivered.
				if stale_notice and cmd.get("via") != "notification":
					notice = (
						f"Dropped stale {node[:-1].replace('_', ' ')} from {cmd.get('issued_at')}: "
						f"the server was offline when it was sent and it is older than "
						f"{ttl // 60} minutes. Re-send it if still wanted."
					)
					# An away-mode command arrives with the spawn it is for, whose notice is enough.
					coro = self.send_text(notice, push=node != "away_mode_commands")
					self._loop.call_soon_threadsafe(
						lambda c=coro: _spawn_bg(c, label=f"fb_stale_command_notice:{node}/{cmd_id}"),
					)
				self._schedule_command_delete(node, cmd_id)
				return
			if delete_before_dispatch:
				# At-most-once for the non-idempotent spawn handler: delete the
				# command and await that delete, THEN run the handler, so a
				# crash cannot replay the command and double-launch.
				async def _delete_then_handle(c=cmd, cid=cmd_id):
					await asyncio.to_thread(lambda: db.reference(f"{node}/{cid}").delete())
					await _invoke(c, cid)
				self._loop.call_soon_threadsafe(
					lambda: _spawn_bg(_delete_then_handle(), label=f"fb_command:{node}/{cmd_id}"),
				)
				return
			# Route via _spawn_bg so a hanging or raising handler shows up in
			# logs and the task isn't GC-eligible mid-execution. The delete runs
			# only AFTER the handler returns cleanly (REV-105): a raising
			# handler leaves the command entry in Firebase, so the next
			# restart's snapshot re-delivers it (real at-least-once). Within
			# this process the `processed` set suppresses a replay; a
			# re-delivered entry older than the TTL takes the stale branch
			# above instead.
			async def _handle_then_delete(c=cmd, cid=cmd_id):
				await _invoke(c, cid)
				await asyncio.to_thread(lambda: db.reference(f"{node}/{cid}").delete())
			self._loop.call_soon_threadsafe(
				lambda: _spawn_bg(_handle_then_delete(), label=f"fb_command:{node}/{cmd_id}"),
			)

		def _on_event(event):
			if event.event_type != "put" or not event.data:
				return
			path = event.path.strip("/")
			data = event.data
			if not path:
				# Initial/reconnect snapshot: the whole node.
				if isinstance(data, dict):
					# Push keys sort in the order they were sent.
					for cmd_id, cmd in sorted(data.items()):
						if isinstance(cmd, dict):
							_dispatch_entry(cmd_id, cmd)
				return
			if "/" in path:
				return  # nested field write; commands are pushed whole
			if isinstance(data, dict):
				_dispatch_entry(path, data)

		err = self._logger.surface_error if self._logger else _no_op_async_logger
		sup = SupervisedListener(
			name=key,
			path=node,
			callback=_on_event,
			error_logger=err,
			loop=self._loop,
		)
		self._supervised[key] = sup
		sup.start()

	async def start_combine_command_listener(self, handler) -> None:
		"""Listen for entries under /combine_commands; dispatch handler(cmd_dict)
		for each queued or new entry (initial snapshot included; TTL-gated)."""
		self._start_command_listener("combine_commands", handler)

	async def start_message_command_listener(self, handler) -> None:
		"""Listen for entries under /message_commands; dispatch handler(cmd_dict, command_id=<push key>)
		for each queued or new entry (initial snapshot included; TTL-gated)."""
		self._start_command_listener("message_commands", handler, pass_command_id=True)

	async def start_session_control_command_listener(self, handler) -> None:
		"""Listen for entries under /session_control_commands; dispatch handler(cmd_dict)
		for each queued or new entry (initial snapshot included; TTL-gated)."""
		self._start_command_listener("session_control_commands", handler)

	async def start_session_stop_command_listener(self, handler) -> None:
		"""Listen for entries under /stop_commands; dispatch handler(cmd_dict)
		for each queued or new entry (initial snapshot included; TTL-gated)."""
		self._start_command_listener("stop_commands", handler)

	async def start_pr_command_listener(self, handler) -> None:
		"""Listen for entries under /pr_commands. At-most-once: an entry is
		deleted before it runs, so a restart never repeats one."""
		self._start_command_listener(
			"pr_commands", handler, delete_before_dispatch=True, stale_notice=False, pass_command_id=True,
		)

	async def start_handoff_command_listener(self, handler) -> None:
		"""Listen for entries under /handoff_commands; dispatch handler(cmd_dict)
		for each queued or new entry (initial snapshot included; TTL-gated)."""
		self._start_command_listener("handoff_commands", handler)

	async def start_force_end_command_listener(self, handler) -> None:
		"""Listen for entries under /force_end_commands; dispatch handler(cmd_dict)
		for each queued or new entry (initial snapshot included; TTL-gated)."""
		self._start_command_listener("force_end_commands", handler)

	async def start_convene_command_listener(self, handler) -> None:
		"""Listen for entries under /convene_commands; dispatch handler(cmd_dict)
		for each queued or new entry (initial snapshot included; TTL-gated).
		At-least-once: convene routing is idempotent (already-a-member counts as
		success), so replay after a crash re-converges instead of duplicating."""
		self._start_command_listener("convene_commands", handler)

	async def start_conversation_answers_listener(self) -> None:
		"""Listen for answer events under /answers/<conv_id>/<request_id>.

		correlation is the conv_id; request_id (from the answer path) is the
		resolution key. sender rides along for display/logging only.

		Answers payload written by the phone/Operator: {text, sender,
		request_id, written_at}. The slot stored in IncomingResponse is the
		full RTDB path 'answers/<conv_id>/<request_id>' so
		delete_response_slot can delete it directly.
		"""
		from server.firebase_supervisor import SupervisedListener

		listener_name = "conversation_answers"
		if listener_name in self._supervised:
			return

		def _enqueue_answer(conv_id: str, request_id: str, data: dict) -> None:
			text = data.get("text")
			sender = data.get("sender")
			if not isinstance(text, str) or not isinstance(sender, str):
				# Malformed writes must not vanish silently. This runs on the
				# Firebase listener thread, so bounce the log write to the loop
				# with per-call bindings (the lambda default pins THIS event's
				# coroutine, not the loop variable).
				if self._logger:
					log_coro = self._logger.surface_error(
						f"malformed_answer_dropped: answers/{conv_id}/{request_id} "
						f"text_type={type(text).__name__} sender_type={type(sender).__name__}"
					)
					self._loop.call_soon_threadsafe(
						lambda c=log_coro: _spawn_bg(c, label=f"malformed_answer_log:{conv_id}:{request_id}"),
					)
				return
			slot = f"answers/{conv_id}/{request_id}"  # full path for the slot delete
			resp = IncomingResponse(correlation=conv_id, text=text, slot=slot, request_id=request_id, sender=sender)
			# Bounce to the event loop: this runs on the Firebase listener
			# thread, and _spawn_bg / asyncio.create_task require a running loop.
			# Without this bounce, every answer event raises RuntimeError inside
			# the SupervisedListener wrapper and the reply is silently lost.
			coro = self._response_queue.put(resp)
			self._loop.call_soon_threadsafe(
				lambda c=coro: _spawn_bg(c, label=f"conv_answer_enqueue:{conv_id}:{sender}"),
			)

		def _on_answer(event):
			if event.event_type != "put" or not event.data:
				return
			path = event.path.strip("/")
			if not path:
				# Initial/reconnect snapshot: data is the whole /answers node,
				# {conv_id: {request_id: entry}}. Replay any undelivered
				# answers (H06): a reply written while the listener was
				# detached would otherwise never be enqueued and the asker
				# would block the full 24h. Idempotent: dispatch_responses
				# deletes the slot on resolve and stale-notices unknown
				# correlations.
				data = event.data
				if not isinstance(data, dict):
					return
				for conv_id, answers in data.items():
					if not isinstance(answers, dict):
						continue
					for request_id, entry in answers.items():
						if isinstance(entry, dict):
							_enqueue_answer(conv_id, request_id, entry)
				return
			# Incremental put, path form: <conv_id>/<request_id>
			parts = path.split("/")
			if len(parts) != 2:
				return
			data = event.data
			if not isinstance(data, dict):
				return
			_enqueue_answer(parts[0], parts[1], data)

		err = self._logger.surface_error if self._logger else _no_op_async_logger
		sup = SupervisedListener(
			name=listener_name,
			path="answers",
			callback=_on_answer,
			error_logger=err,
			loop=self._loop,
		)
		self._supervised[listener_name] = sup
		sup.start()

	async def start_spawn_command_listener(self, handler) -> None:
		"""Listen for entries under /spawn_commands; dispatch handler(cmd_dict)
		for each queued or new entry (initial snapshot included; TTL-gated).

		delete_before_dispatch=True: spawn is non-idempotent (mints a
		conversation + launches a process), so the command is deleted before
		the handler runs to make replay-after-crash impossible (at-most-once)."""
		self._start_command_listener("spawn_commands", handler, delete_before_dispatch=True)
