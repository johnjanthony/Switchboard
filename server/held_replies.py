"""What John said to a session that is not running, kept until it runs again.

Stored under held_replies/<session id>/<reply id>, so a service restart keeps
them. The session's inbox poll hands them over."""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone

from server.gateway.bg_tasks import _spawn_bg

RETENTION_DAYS = 14


class HeldReplies:
	def __init__(self, backend, logger) -> None:
		self._backend = backend
		self._logger = logger
		self._held: dict[str, dict[str, dict]] = {}
		self._successor: dict[str, str] = {}
		self._moving = asyncio.Lock()

	async def add(self, session_id: str, reply_id: str, text: str, at: str) -> None:
		"""Returns once Firebase has it, and raises if that fails: John is told
		that his words are saved on the strength of this."""
		session_id = self._current(session_id)
		node = {"text": text, "at": at}
		await self._backend.write_held_reply(session_id, reply_id, node)
		self._held.setdefault(session_id, {})[reply_id] = node
		if (current := self._current(session_id)) != session_id:  # handed off during the write
			await self.move(session_id, current)

	async def take(self, session_id: str) -> list[str]:
		"""What was held for the session, oldest first, as notices for its agent.
		The stored copies go in the background: the mod gives a poll 1.5 s, and
		one that outlasts it loses what it carried."""
		taken = self._held.pop(session_id, None)
		if not taken:
			return []
		_spawn_bg(self._forget(session_id, list(taken)), label=f"fb_delete_held:{session_id}")
		await self._logger.info(f"held_replies_delivered: session={session_id} count={len(taken)}")
		# A reply id is a push key, so its order is the order they were said in.
		return [_notice(node) for _, node in sorted(taken.items())]

	async def move(self, old: str, new: str) -> None:
		"""A session handed off to a fresh one never runs again under its old id:
		what is held for it, and whatever still arrives for it, goes to the new
		one. The memory changes first, in one step, so that nothing falls between."""
		self._successor[old] = new
		moved = self._held.pop(old, None)
		if not moved:
			return
		self._held.setdefault(new, {}).update(moved)
		async with self._moving:
			await self._backend.move_held_replies(old, new, moved)

	async def _forget(self, session_id: str, reply_ids: list[str]) -> None:
		# After a move still being written, which would bring them back.
		async with self._moving:
			await self._backend.delete_held_replies(session_id, reply_ids)

	def _current(self, session_id: str) -> str:
		while session_id in self._successor:
			session_id = self._successor[session_id]
		return session_id

	def load(self, data: dict | None) -> None:
		"""Restore from the held_replies node, once, before the listeners start."""
		if not isinstance(data, dict):
			return
		for session_id, replies in data.items():
			if not isinstance(replies, dict):
				continue
			for reply_id, node in replies.items():
				if isinstance(node, dict) and isinstance(node.get("text"), str) and _parse(node.get("at")) is not None:
					self._held.setdefault(session_id, {})[reply_id] = {"text": node["text"], "at": node["at"]}

	async def prune(self, now: datetime) -> int:
		"""Drop what is older than RETENTION_DAYS. Returns how many."""
		horizon = now - timedelta(days=RETENTION_DAYS)
		dropped = 0
		for session_id in list(self._held):
			stale = [i for i, node in self._held[session_id].items() if _parse(node["at"]) < horizon]
			if not stale:
				continue
			for reply_id in stale:
				del self._held[session_id][reply_id]
			if not self._held[session_id]:
				del self._held[session_id]
			dropped += len(stale)
			await self._backend.delete_held_replies(session_id, stale)
		return dropped


def _notice(node: dict) -> str:
	return f"John (said {_parse(node['at']):%Y-%m-%d %H:%M} UTC, held until you ran again): {node['text']}"


def _parse(at: object) -> datetime | None:
	try:
		parsed = datetime.fromisoformat(at)
	except (TypeError, ValueError):
		return None
	return parsed.astimezone(timezone.utc) if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)
