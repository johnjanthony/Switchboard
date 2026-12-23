"""John's spoken thoughts for a session that is not running: kept, through a
restart, until that session runs again."""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock, patch

import pytest

from server.held_replies import RETENTION_DAYS, HeldReplies
from tests.test_hydration import make_firebase_db_mock, make_logger

AT = "2026-12-23T14:05:09+00:00"
NOTE = "John (said 2026-12-23 14:05 UTC, held until you ran again): "


class FakeStore:
	"""The held_replies node, as the backend writes it."""

	def __init__(self) -> None:
		self.node: dict = {}
		self.down = False

	async def write_held_reply(self, session_id, reply_id, node):
		if self.down:
			raise RuntimeError("firebase down")
		self.node.setdefault(session_id, {})[reply_id] = node

	async def move_held_replies(self, old, new, replies):
		if self.down:
			raise RuntimeError("firebase down")
		await asyncio.sleep(0)
		for reply_id, node in replies.items():
			self.node.setdefault(new, {})[reply_id] = node
		await self.delete_held_replies(old, list(replies))

	async def delete_held_replies(self, session_id, reply_ids):
		for reply_id in reply_ids:
			self.node.get(session_id, {}).pop(reply_id, None)
		if not self.node.get(session_id):
			self.node.pop(session_id, None)


async def _settle():
	for _ in range(5):
		await asyncio.sleep(0)


def _held():
	store = FakeStore()
	return HeldReplies(store, make_logger()), store


@pytest.mark.asyncio
async def test_add_then_take_returns_oldest_first_once():
	held, store = _held()
	await held.add("sid-1", "-O2", "two", AT)
	await held.add("sid-1", "-O1", "one", AT)
	await held.add("sid-2", "-O3", "for another", AT)
	assert store.node["sid-1"]["-O1"] == {"text": "one", "at": AT}
	assert await held.take("sid-1") == [NOTE + "one", NOTE + "two"]
	assert await held.take("sid-1") == []
	await _settle()
	assert set(store.node) == {"sid-2"}


@pytest.mark.asyncio
async def test_take_does_not_wait_for_firebase():
	"""The mod gives a poll 1.5 s; a thought handed to a poll that timed out is lost."""
	held, store = _held()
	await held.add("sid-1", "-O1", "one", AT)
	gate = asyncio.Event()

	async def slow_delete(*_args):
		await gate.wait()
	store.delete_held_replies = slow_delete
	assert len(await asyncio.wait_for(held.take("sid-1"), timeout=0.5)) == 1
	gate.set()
	await _settle()


@pytest.mark.asyncio
async def test_a_reply_held_while_an_earlier_one_is_handed_over_stays():
	held, store = _held()
	await held.add("sid-1", "-O1", "one", AT)
	await held.take("sid-1")
	await held.add("sid-1", "-O2", "two", AT)
	await _settle()
	assert set(store.node["sid-1"]) == {"-O2"}
	assert await held.take("sid-1") == [NOTE + "two"]


@pytest.mark.asyncio
async def test_add_raises_when_firebase_refuses():
	held, store = _held()
	store.down = True
	with pytest.raises(RuntimeError):
		await held.add("sid-1", "-O1", "one", AT)
	assert await held.take("sid-1") == []


@pytest.mark.asyncio
async def test_same_reply_id_is_kept_once():
	held, _store = _held()
	await held.add("sid-1", "-O1", "one", AT)
	await held.add("sid-1", "-O1", "one", AT)
	assert await held.take("sid-1") == [NOTE + "one"]


@pytest.mark.asyncio
async def test_load_restores_after_a_restart():
	held, _store = _held()
	held.load({"sid-1": {"-O2": {"text": "two", "at": AT}, "-O1": {"text": "one", "at": AT}}})
	assert await held.take("sid-1") == [NOTE + "one", NOTE + "two"]


@pytest.mark.asyncio
async def test_load_ignores_malformed_entries():
	held, _store = _held()
	for data in (None, "x", [], {"sid-1": "x"}):
		held.load(data)
	held.load({"sid-1": {"-O1": "x", "-O2": {"at": AT}, "-O3": {"text": "no time"}, "-O4": {"text": "good", "at": AT}}})
	assert await held.take("sid-1") == [NOTE + "good"]


@pytest.mark.asyncio
async def test_prune_drops_only_past_14_days():
	held, store = _held()
	now = datetime(2026, 12, 23, 12, 0, tzinfo=timezone.utc)
	assert RETENTION_DAYS == 14
	await held.add("old", "-O1", "gone", (now - timedelta(days=14, minutes=1)).isoformat())
	await held.add("old", "-O2", "kept", (now - timedelta(days=13, hours=23)).isoformat())
	assert await held.prune(now) == 1
	assert set(store.node["old"]) == {"-O2"}
	[text] = await held.take("old")
	assert text.endswith(": kept")


@pytest.mark.asyncio
async def test_move_gives_them_to_the_successor():
	held, store = _held()
	await held.add("old", "-O1", "one", AT)
	await held.add("new", "-O2", "two", AT)
	await held.move("old", "new")
	assert set(store.node) == {"new"} and set(store.node["new"]) == {"-O1", "-O2"}
	assert await held.take("old") == []
	assert await held.take("new") == [NOTE + "one", NOTE + "two"]


@pytest.mark.asyncio
async def test_one_that_arrives_during_a_move_moves_too():
	held, store = _held()
	await held.add("old", "-O1", "one", AT)
	gate = asyncio.Event()
	write = store.write_held_reply

	async def slow_write(*args):
		await write(*args)
		await gate.wait()
	store.write_held_reply = slow_write
	arriving = asyncio.create_task(held.add("old", "-O2", "two", AT))
	await _settle()
	moving = asyncio.create_task(held.move("old", "new"))
	await _settle()
	gate.set()
	await asyncio.gather(arriving, moving)
	await _settle()
	assert set(store.node) == {"new"} and set(store.node["new"]) == {"-O1", "-O2"}
	assert await held.take("new") == [NOTE + "one", NOTE + "two"]


@pytest.mark.asyncio
async def test_one_that_arrives_after_a_move_goes_to_the_successor():
	held, store = _held()
	await held.move("old", "newer")
	await held.move("newer", "newest")
	await held.add("old", "-O1", "one", AT)
	assert set(store.node) == {"newest"}
	assert await held.take("newest") == [NOTE + "one"]


@pytest.mark.asyncio
async def test_a_move_firebase_refuses_still_reaches_the_successor():
	held, store = _held()
	await held.add("old", "-O1", "one", AT)
	store.down = True
	with pytest.raises(RuntimeError):
		await held.move("old", "new")
	assert await held.take("new") == [NOTE + "one"]


@pytest.mark.asyncio
async def test_hydration_loads_them():
	from server.hydration import hydrate_from_firebase
	from server.registry import Registry
	held, _store = _held()
	snapshot = {"held_replies": {"sid-1": {"-O1": {"text": "one", "at": AT}}}}
	with patch("server.hydration.db", make_firebase_db_mock(snapshot)):
		await hydrate_from_firebase(Registry(), None, make_logger(), held=held)
	assert await held.take("sid-1") == [NOTE + "one"]


@pytest.mark.asyncio
async def test_the_hourly_sweep_prunes_them():
	from server.gateway.dispatch import dispatch_conversation_sweep
	from server.registry import Registry
	held = AsyncMock()
	held.prune.return_value = 0
	backend = AsyncMock()
	backend.list_admin_notifications.return_value = {}

	class _Sup:
		def record_success(self): pass
		async def record_crash(self, exc): pass
	task = asyncio.create_task(dispatch_conversation_sweep(
		Registry(), backend, make_logger(), _Sup(), retention_hours=72, admin_retention_hours=168, held=held,
	))
	await asyncio.sleep(0.05)
	task.cancel()
	await asyncio.gather(task, return_exceptions=True)
	held.prune.assert_awaited_once()
