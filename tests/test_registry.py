"""Tests for the pending-request registry."""

import asyncio
import json
from datetime import datetime, timezone, timedelta

import pytest

from server.registry import PendingRequest, Registry, SUPERSEDED_SENTINEL


class TestPendingByKey:
	def test_add_keys_by_session_and_resolve_by_request_id(self):
		async def run():
			r = Registry()
			fut = r.add("conv-1", "sess-A", "Claude", "req-1")
			assert isinstance(fut, asyncio.Future)
			assert r.find_by_request_id("conv-1", "req-1") is not None
			assert r.resolve("conv-1", "req-1", "answer") == "req-1"
			assert fut.result() == "answer"
			assert r.find_by_request_id("conv-1", "req-1") is None
		asyncio.run(run())

	def test_same_sender_different_sessions_do_not_collide(self):
		async def run():
			r = Registry()
			fut_a = r.add("conv-1", "sess-A", "Claude", "req-A")
			fut_b = r.add("conv-1", "sess-B", "Claude", "req-B")
			assert not fut_a.cancelled()
			assert r.resolve("conv-1", "req-A", "for A") == "req-A"
			assert fut_a.result() == "for A"
			assert not fut_b.done()
		asyncio.run(run())

	def test_same_session_supersedes_prior_pending(self):
		async def run():
			r = Registry()
			fut1, prior = r.add("conv-1", "sess-A", "Claude", "req-1", return_superseded=True)
			assert prior is None
			fut2, prior = r.add("conv-1", "sess-A", "Claude", "req-2", return_superseded=True)
			assert prior == "req-1"
			# REV-106: superseded, not cancelled - resolved with the sentinel so
			# the superseded asker's coroutine completes normally.
			assert fut1.done() and not fut1.cancelled()
			assert fut1.result() == SUPERSEDED_SENTINEL
		asyncio.run(run())

	def test_resolve_unknown_request_id_is_noop(self):
		async def run():
			r = Registry()
			r.add("conv-1", "sess-A", "Claude", "req-1")
			assert r.resolve("conv-1", "req-STALE", "text") is None
			assert r.find_by_request_id("conv-1", "req-1") is not None
		asyncio.run(run())

	def test_resolve_increments_total_answered(self):
		"""A successful resolve bumps total_answered (surfaced on /healthz and the
		Operator dashboard, which otherwise reads a permanently-zero counter)."""
		async def run():
			r = Registry()
			assert r.total_answered == 0
			r.add("conv-1", "sess-A", "Claude", "r1")
			r.resolve("conv-1", "r1", "the answer")
			assert r.total_answered == 1
			# A no-op resolve (unknown request_id) does not bump it.
			r.resolve("conv-1", "r1", "stale")
			assert r.total_answered == 1
		asyncio.run(run())

	def test_supersede_returns_none_when_slot_was_empty(self):
		async def run():
			r = Registry()
			fut, prior = r.add("conv-1", "sess-A", "Claude", "r1", return_superseded=True)
			assert prior is None
		asyncio.run(run())

	def test_supersede_is_per_session(self):
		async def run():
			r = Registry()
			fut_a = r.add("conv-1", "sess-A", "Claude", "r1")
			fut_b = r.add("conv-1", "sess-B", "Claude", "r2")
			assert not fut_a.cancelled()
			assert not fut_b.cancelled()
		asyncio.run(run())

	def test_resolve_unknown_returns_none(self):
		r = Registry()
		req_id = r.resolve("conv-1", "req-1", "orphan")
		assert req_id is None

	def test_all_pending_snapshot(self):
		async def run():
			r = Registry()
			r.add("conv-1", "sess-A", "Claude", "r1")
			r.add("conv-2", "sess-A", "Claude", "r2")
			r.add("conv-1", "sess-B", "Bob", "r3")
			pending = r.all_pending()
			assert len(pending) == 3
			req_ids = sorted(p.request_id for p in pending)
			assert req_ids == ["r1", "r2", "r3"]
		asyncio.run(run())

	def test_resolve_prepends_pending_notices(self):
		"""A convene notice attached to a pending (PendingRequest.notices) is
		prepended to the eventual human reply, separated by a blank line."""
		async def run():
			r = Registry()
			fut = r.add("conv-1", "sess-A", "Claude", "req-1")
			r.find_by_request_id("conv-1", "req-1").notices.append("You were convened into conv-9.")
			r.resolve("conv-1", "req-1", "yes, proceed")
			assert fut.result() == "You were convened into conv-9.\n\nyes, proceed"
		asyncio.run(run())



class TestPendingMirror:
	def test_add_calls_mirror_with_plus_one(self):
		async def run():
			calls = []
			r = Registry()
			r.set_pending_mirror(lambda conversation_id, delta: calls.append((conversation_id, delta)))
			r.add("conv-1", "sess-A", "Claude", "r1")
			assert calls == [("conv-1", 1)]
		asyncio.run(run())

	def test_resolve_calls_mirror_with_minus_one(self):
		async def run():
			calls = []
			r = Registry()
			r.set_pending_mirror(lambda conversation_id, delta: calls.append((conversation_id, delta)))
			r.add("conv-1", "sess-A", "Claude", "r1")
			calls.clear()
			r.resolve("conv-1", "r1", "ok")
			assert calls == [("conv-1", -1)]
		asyncio.run(run())

	def test_resolve_missing_does_not_call_mirror(self):
		async def run():
			calls = []
			r = Registry()
			r.set_pending_mirror(lambda conversation_id, delta: calls.append((conversation_id, delta)))
			r.resolve("conv-1", "r1", "ok")
			assert calls == []
		asyncio.run(run())

	def test_supersede_via_add_emits_minus_one_then_plus_one(self):
		"""When add() supersedes an existing entry, the prior is cancelled (mirror -1)
		and the new is added (mirror +1). Two calls."""
		async def run():
			calls = []
			r = Registry()
			r.set_pending_mirror(lambda conversation_id, delta: calls.append((conversation_id, delta)))
			r.add("conv-1", "sess-A", "Claude", "r1")
			calls.clear()
			r.add("conv-1", "sess-A", "Claude", "r2")
			assert calls == [("conv-1", -1), ("conv-1", 1)]
		asyncio.run(run())

class TestAwayModeCache:
	def test_update_global_away_cache(self):
		async def run():
			r = Registry()
			r.update_global_away_cache(True)
			assert r.global_away_mode is True
			r.update_global_away_cache(False)
			assert r.global_away_mode is False
		asyncio.run(run())


def test_conversation_member_schema():
	from server.registry import ConversationMember
	m = ConversationMember(
		cli_session_id="session-abc",
		sender="Claude-Win",
		cwd="C:\\Work\\Switchboard",
		surface="windows",
		joined_at=1000.0,
	)
	assert m.cli_session_id == "session-abc"
	assert m.alive is True               # default
	assert m.session_lost_permanently is False
	assert m.session_ended_at is None
	assert m.session_end_reason is None
	assert m.left_at is None
	assert m.last_seen_seq == 0


def test_conversation_active_ended_only():
	from server.registry import Conversation
	c = Conversation(
		id="conv-123",
		title="test",
	)
	assert c.state == "active"        # default
	assert c.continued_from is None
	assert c.members_active == {}
	assert c.members_history == []
	# `collab` attribute must not exist
	assert not hasattr(c, "collab")


def test_registry_session_routing_maps():
	from server.registry import Registry
	r = Registry()
	assert r.session_to_conversation_id == {}
	assert r.session_home_conversation_id == {}

	r.bind_session("session-x", "conv-1")
	assert r.session_to_conversation_id["session-x"] == "conv-1"

	r.set_session_home("session-x", "conv-1")
	assert r.session_home_conversation_id["session-x"] == "conv-1"


class TestActiveConversationsCount:
	def test_empty_registry_is_zero(self):
		r = Registry()
		assert r.active_conversations_count == 0

	def test_counts_only_active_state(self):
		from server.registry import Conversation
		r = Registry()
		r.conversations["c1"] = Conversation(id="c1", title="a", state="active")
		r.conversations["c2"] = Conversation(id="c2", title="b", state="ended")
		r.conversations["c3"] = Conversation(id="c3", title="c", state="active")
		assert r.active_conversations_count == 2

	def test_all_ended_is_zero(self):
		from server.registry import Conversation
		r = Registry()
		r.conversations["c1"] = Conversation(id="c1", title="a", state="ended")
		assert r.active_conversations_count == 0


class TestParkedPendings:
	def _park(self, r, conv="conv-1", sid="sess-A", req="req-1", question="Deploy?"):
		r.add_parked(conv, sid, "Claude", req, msg_id="m-1", question=question)
		return r.find_by_request_id(conv, req)

	def test_add_parked_registers_future_less_record(self):
		r = Registry()
		rec = self._park(r)
		assert rec is not None
		assert rec.future is None
		assert rec.question == "Deploy?"
		assert rec.msg_id == "m-1"
		assert r.pending_count == 1
		assert r.parked_count == 1

	def test_resolve_parked_record_pops_and_records_resolution(self):
		r = Registry()
		self._park(r)
		assert r.resolve("conv-1", "req-1", "yes") == "req-1"
		assert r.find_by_request_id("conv-1", "req-1") is None
		assert r.was_recently_resolved("conv-1", "req-1")
		assert r.parked_count == 0

	def test_resolve_parked_leaves_notices_for_the_caller(self):
		r = Registry()
		rec = self._park(r)
		rec.notices.append("CONVENE NOTICE")
		assert r.resolve("conv-1", "req-1", "yes") == "req-1"
		assert rec.notices == ["CONVENE NOTICE"]

	def test_reask_supersedes_parked_record(self):
		async def run():
			r = Registry()
			self._park(r)
			fut, prior = r.add("conv-1", "sess-A", "Claude", "req-2", return_superseded=True)
			assert prior == "req-1"
			assert not fut.done()
			assert r.parked_count == 0
			assert r.pending_count == 1
		asyncio.run(run())

	def test_pop_record_and_terminate_paths_handle_parked_records(self):
		r = Registry()
		self._park(r)
		rec = r.find_by_request_id("conv-1", "req-1")
		assert r.pop_record(rec) is True
		assert r.pending_count == 0

	def test_expired_parked_honors_horizon_and_skips_live(self):
		async def run():
			r = Registry()
			old = self._park(r)
			old.started_at = datetime.now(timezone.utc) - timedelta(hours=73)
			r.add_parked("conv-2", "sess-B", "Claude", "req-fresh")
			r.add("conv-3", "sess-C", "Claude", "req-live")
			expired = r.expired_parked(datetime.now(timezone.utc), 72 * 3600)
			assert [e.request_id for e in expired] == ["req-1"]
		asyncio.run(run())


class TestPopRecordAndResolveGuard:
	def test_pop_record_pops_exact_record_and_fires_mirror(self):
		async def run():
			r = Registry()
			deltas = []
			r.set_pending_mirror(lambda conv, d: deltas.append((conv, d)))
			r.add("conv-1", "sess-A", "Claude", "req-1")
			rec = r.find_by_request_id("conv-1", "req-1")
			assert r.pop_record(rec) is True
			assert r.pending_count == 0
			assert deltas == [("conv-1", 1), ("conv-1", -1)]
			assert not rec.future.done()  # pop_record never settles the future
			assert r.pop_record(rec) is False  # idempotent: second pop is a no-op
		asyncio.run(run())

	def test_pop_record_refuses_stale_record_after_supersede(self):
		async def run():
			r = Registry()
			r.add("conv-1", "sess-A", "Claude", "req-1")
			old = r.find_by_request_id("conv-1", "req-1")
			r.add("conv-1", "sess-A", "Claude", "req-2")
			assert r.pop_record(old) is False
			assert r.pending_count == 1
			assert r.find_by_request_id("conv-1", "req-2") is not None
		asyncio.run(run())

	def test_pop_record_handles_parked_records(self):
		r = Registry()
		r.add_parked("conv-1", "sess-A", "Claude", "req-1")
		rec = r.find_by_request_id("conv-1", "req-1")
		assert r.pop_record(rec) is True
		assert r.pending_count == 0

	def test_resolve_returns_none_when_future_already_done(self):
		async def run():
			r = Registry()
			fut = r.add("conv-1", "sess-A", "Claude", "req-1")
			fut.cancel()  # what wait_for does internally on timeout or MCP cancel
			assert r.resolve("conv-1", "req-1", "late answer") is None
			# The record stays: the asker's terminal arm owns the pop (REV-108).
			assert r.find_by_request_id("conv-1", "req-1") is not None
			assert r.total_answered == 0
			assert not r.was_recently_resolved("conv-1", "req-1")
		asyncio.run(run())

	def test_remember_resolved_is_public(self):
		r = Registry()
		r.remember_resolved("conv-1", "req-9")
		assert r.was_recently_resolved("conv-1", "req-9")


class TestSupersedeResolvesNotCancels:
	def test_supersede_resolves_prior_live_future_with_sentinel(self):
		async def run():
			r = Registry()
			fut1 = r.add("conv-1", "sess-A", "Claude", "req-1")
			fut2, prior = r.add("conv-1", "sess-A", "Claude", "req-2", return_superseded=True)
			assert prior == "req-1"
			assert fut1.done() and not fut1.cancelled()
			assert fut1.result() == SUPERSEDED_SENTINEL
			assert not fut2.done()
		asyncio.run(run())

	def test_supersede_carries_notices_to_new_record(self):
		async def run():
			r = Registry()
			r.add("conv-1", "sess-A", "Claude", "req-1")
			r.find_by_request_id("conv-1", "req-1").notices.append("CONVENE NOTICE")
			r.add("conv-1", "sess-A", "Claude", "req-2")
			assert r.find_by_request_id("conv-1", "req-2").notices == ["CONVENE NOTICE"]
		asyncio.run(run())

	def test_add_parked_supersede_also_resolves(self):
		async def run():
			r = Registry()
			fut1 = r.add("conv-1", "sess-A", "Claude", "req-1")
			r.add_parked("conv-1", "sess-A", "Claude", "req-2")
			assert fut1.result() == SUPERSEDED_SENTINEL
		asyncio.run(run())


@pytest.mark.asyncio
async def test_park_live_swaps_a_live_record_for_a_parked_copy_in_its_slot():
	r = Registry()
	fut = r.add("conv-1", "sess-A", "Claude", "req-1", msg_id="m1", question="Ship it?")
	live = r.find_by_request_id("conv-1", "req-1")
	live.notices.append("a convene notice")
	count = r.pending_count

	parked = r.park_live(live)

	assert parked is not None and parked is not live
	assert parked.future is None
	assert (parked.sender, parked.request_id, parked.msg_id, parked.question, parked.started_at, parked.notices) == (
		"Claude", "req-1", "m1", "Ship it?", live.started_at, ["a convene notice"])
	assert r.find_by_request_id("conv-1", "req-1") is parked
	assert r.pending_count == count
	assert r.parked_count == 1
	assert not fut.done()  # settling the old future is park_pending's job


@pytest.mark.asyncio
async def test_park_live_refuses_a_record_its_slot_no_longer_holds():
	r = Registry()
	r.add("conv-1", "sess-A", "Claude", "req-1")
	old = r.find_by_request_id("conv-1", "req-1")
	r.add("conv-1", "sess-A", "Claude", "req-2")  # a newer ask supersedes it
	assert r.park_live(old) is None
	assert r.find_by_request_id("conv-1", "req-2").future is not None


@pytest.mark.asyncio
async def test_park_live_refuses_a_background_record():
	r = Registry()
	r.add_background("conv-1", "sess-A", "Claude", "req-b", question="Also?")
	assert r.park_live(r.find_by_request_id("conv-1", "req-b")) is None


@pytest.mark.asyncio
async def test_unpark_puts_a_future_back_in_a_parked_record_s_slot():
	r = Registry()
	asked = datetime.now(timezone.utc) - timedelta(hours=1)
	r.add_parked("conv-1", "sess-A", "Claude", "req-1", msg_id="m1", question="Ship it?", started_at=asked)
	parked = r.find_by_request_id("conv-1", "req-1")
	parked.notices.append("a convene notice")
	deltas = []
	r.set_pending_mirror(lambda conversation_id, delta: deltas.append(delta))

	fut = r.unpark(parked)

	live = r.live_blocking_pending("conv-1", "sess-A")
	assert live is not None and live is not parked and live.future is fut and not fut.done()
	assert (live.sender, live.request_id, live.msg_id, live.question, live.started_at, live.notices) == (
		"Claude", "req-1", "m1", "Ship it?", asked, ["a convene notice"])
	assert (r.pending_count, r.parked_count, deltas) == (1, 0, [])
	assert r.resolve("conv-1", "req-1", "yes") == "req-1"
	assert fut.result() == "a convene notice\n\nyes"


@pytest.mark.asyncio
async def test_unpark_refuses_a_replaced_a_live_and_a_background_record():
	r = Registry()
	r.add_parked("conv-1", "sess-A", "Claude", "req-1")
	old = r.find_by_request_id("conv-1", "req-1")
	r.add("conv-1", "sess-A", "Claude", "req-2")
	r.add_background("conv-1", "sess-A", "Claude", "req-b", question="Also?")
	live = r.find_by_request_id("conv-1", "req-2")
	future = live.future
	assert r.unpark(old) is None
	assert r.unpark(live) is None
	assert r.unpark(r.find_by_request_id("conv-1", "req-b")) is None
	assert r.find_by_request_id("conv-1", "req-2") is live and live.future is future
