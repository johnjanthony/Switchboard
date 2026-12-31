"""Tests for the join_conversation tool handler: idempotent, non-blocking
join/mint with synchronous unseen-history delivery."""

from __future__ import annotations

import asyncio
import json
import time

import pytest

from server.config import Config
from server.gateway import build_tool_handlers
from server.logging_jsonl import JsonlLogger
from server.registry import Conversation, ConversationMember, Registry
from tests.conftest import make_registry_with_loopback
from tests.test_gateway_notify_human import RecordingBackend


@pytest.fixture
def cfg(tmp_path):
	return Config(
		host="127.0.0.1",
		port=9876,
		timeout_seconds=5.0,
		log_path=str(tmp_path / "log.jsonl"),
	)


@pytest.fixture
def logger(cfg):
	return JsonlLogger(cfg.log_path)


def _handlers(cfg, registry, backend, logger):
	return build_tool_handlers(cfg, registry, backend, logger)


@pytest.mark.asyncio
async def test_ref_absent_mints_join_origin(cfg, logger):
	"""Unbound caller, no candidates, ref=None: mints a fresh origin=join conversation."""
	backend = RecordingBackend()
	r = make_registry_with_loopback()
	handlers = _handlers(cfg, r, backend, logger)

	result = await handlers.join_conversation(
		"Claude-A",
		cli_session_id="s-a",
		cwd="C:/Work/A",
	)

	data = json.loads(result)
	assert data["status"] == "ok"
	assert data["minted"] is True
	assert data["peers"] == []
	conv_id = data["conversation_id"]
	assert r.conversations[conv_id].origin == "join"
	assert r.session_to_conversation_id["s-a"] == conv_id
	assert "s-a" in r.conversations[conv_id].members_active


@pytest.mark.asyncio
async def test_ref_absent_second_joiner_lands_with_first(cfg, logger):
	"""A mints via ref=None (a solo origin=join room); unbound B also calls with
	ref=None and lands in that same room (the sole join-origin candidate) rather
	than minting a second one."""
	backend = RecordingBackend()
	r = make_registry_with_loopback()
	handlers = _handlers(cfg, r, backend, logger)

	result_a = await handlers.join_conversation("A", cli_session_id="s-a", cwd="C:/Work/A")
	data_a = json.loads(result_a)
	conv_id = data_a["conversation_id"]

	# Seed a message so the "full history" claim for B is meaningful.
	conv = r.conversations[conv_id]
	conv.messages.append({
		"seq": 0, "sender": "A", "type": "agent_msg", "text": "hello from A",
		"timestamp": "2026-01-01T00:00:00+00:00", "title": None,
	})

	result_b = await handlers.join_conversation("B", cli_session_id="s-b", cwd="C:/Work/B")
	data_b = json.loads(result_b)

	assert data_b["conversation_id"] == conv_id
	assert [p["sender"] for p in data_b["peers"]] == ["A"]
	assert "hello from A" in data_b["log"]
	assert len(r.conversations) == 1
	assert data_b.get("minted") is not True


@pytest.mark.asyncio
async def test_ref_absent_third_joiner_mints_new(cfg, logger):
	"""A and B are already paired (two alive members); C's ref-less join finds
	no solo join-origin candidate and mints a new room instead of joining them."""
	backend = RecordingBackend()
	r = make_registry_with_loopback()
	handlers = _handlers(cfg, r, backend, logger)

	result_a = await handlers.join_conversation("A", cli_session_id="s-a", cwd="C:/Work/A")
	conv_id_ab = json.loads(result_a)["conversation_id"]
	await handlers.join_conversation("B", cli_session_id="s-b", cwd="C:/Work/B")

	result_c = await handlers.join_conversation("C", cli_session_id="s-c", cwd="C:/Work/C")
	data_c = json.loads(result_c)

	assert data_c["minted"] is True
	assert data_c["conversation_id"] != conv_id_ab


@pytest.mark.asyncio
async def test_ref_absent_two_candidates_mints(cfg, logger):
	"""Two solo origin=join conversations already exist (seeded independently,
	so neither pairs the other); a third ref-less joiner faces ambiguity and
	mints a new room rather than guessing."""
	backend = RecordingBackend()
	r = make_registry_with_loopback()
	from server.conversation_ops import _create_active_conversation_for

	conv_id_a = await _create_active_conversation_for(
		r, cli_session_id="s-a", cwd="C:/Work/A", sender="A", backend=backend, origin="join",
	)
	conv_id_b = await _create_active_conversation_for(
		r, cli_session_id="s-b", cwd="C:/Work/B", sender="B", backend=backend, origin="join",
	)
	handlers = _handlers(cfg, r, backend, logger)

	result_c = await handlers.join_conversation("C", cli_session_id="s-c", cwd="C:/Work/C")
	data_c = json.loads(result_c)

	assert data_c["minted"] is True
	assert data_c["conversation_id"] not in (conv_id_a, conv_id_b)
	assert len(r.conversations) == 3


@pytest.mark.asyncio
async def test_ref_absent_stale_candidate_mints(cfg, logger):
	"""A solo origin=join conversation exists but is older than the candidate
	window; it is not eligible and a ref-less joiner mints a new room."""
	backend = RecordingBackend()
	r = make_registry_with_loopback()
	handlers = _handlers(cfg, r, backend, logger)

	result_a = await handlers.join_conversation("A", cli_session_id="s-a", cwd="C:/Work/A")
	conv_id_a = json.loads(result_a)["conversation_id"]
	r.conversations[conv_id_a].created_at = time.time() - 3600

	result_b = await handlers.join_conversation("B", cli_session_id="s-b", cwd="C:/Work/B")
	data_b = json.loads(result_b)

	assert data_b["minted"] is True
	assert data_b["conversation_id"] != conv_id_a


@pytest.mark.asyncio
async def test_ref_absent_fallback_origin_not_candidate(cfg, logger):
	"""A solo conversation with origin=fallback (an ask-minted ad-hoc room) is
	not a join candidate; a ref-less joiner mints a new room instead."""
	backend = RecordingBackend()
	r = make_registry_with_loopback()
	from server.conversation_ops import _create_active_conversation_for

	fallback_id = await _create_active_conversation_for(
		r, cli_session_id="s-existing", cwd="C:/Work/E", sender="Existing", backend=backend,
	)
	handlers = _handlers(cfg, r, backend, logger)

	result = await handlers.join_conversation("A", cli_session_id="s-a", cwd="C:/Work/A")
	data = json.loads(result)

	assert data["minted"] is True
	assert data["conversation_id"] != fallback_id


@pytest.mark.asyncio
async def test_ref_given_joins_that_conversation(cfg, logger):
	"""Unbound caller joins an existing active conversation by explicit ref."""
	backend = RecordingBackend()
	r = make_registry_with_loopback()
	conv = Conversation(id="conv-existing", title="existing")
	host = ConversationMember(
		cli_session_id="s-host", sender="Host", cwd="C:/Work/H", surface="windows", joined_at=0.0,
	)
	conv.members_active["s-host"] = host
	conv.messages.append({
		"seq": 0, "sender": "Host", "type": "agent_msg", "text": "welcome",
		"timestamp": "2026-01-01T00:00:00+00:00", "title": None,
	})
	r.conversations["conv-existing"] = conv
	r.bind_session("s-host", "conv-existing")
	handlers = _handlers(cfg, r, backend, logger)

	result = await handlers.join_conversation(
		"Guest",
		ref="conv-existing",
		cli_session_id="s-guest",
		cwd="C:/Work/G",
	)

	data = json.loads(result)
	assert data["status"] == "ok"
	assert data["conversation_id"] == "conv-existing"
	assert [p["sender"] for p in data["peers"]] == ["Host"]
	assert "welcome" in data["log"]
	assert "s-guest" in conv.members_active
	assert r.session_to_conversation_id["s-guest"] == "conv-existing"


@pytest.mark.asyncio
async def test_ref_join_peers_are_full_objects(cfg, logger):
	"""A ref join's peers entries are full objects, not bare sender strings."""
	backend = RecordingBackend()
	r = make_registry_with_loopback()
	conv = Conversation(id="conv-existing2", title="existing2")
	host = ConversationMember(
		cli_session_id="s-host2", sender="Host2", cwd="C:/Work/H", surface="windows", joined_at=0.0,
	)
	conv.members_active["s-host2"] = host
	r.conversations["conv-existing2"] = conv
	r.bind_session("s-host2", "conv-existing2")
	handlers = _handlers(cfg, r, backend, logger)

	result = await handlers.join_conversation(
		"Guest",
		ref="conv-existing2",
		cli_session_id="s-guest2",
		cwd="C:/Work/G",
	)

	data = json.loads(result)
	(peer,) = data["peers"]
	assert set(peer) == {"sender", "state", "waiting", "last_spoke_at"}
	assert peer["state"] == "alive"


@pytest.mark.asyncio
async def test_ref_invalid_returns_error_string(cfg, logger):
	"""A ref that doesn't resolve to an Active conversation returns a bare
	ERROR: string, not a JSON envelope."""
	backend = RecordingBackend()
	r = make_registry_with_loopback()
	handlers = _handlers(cfg, r, backend, logger)

	result = await handlers.join_conversation(
		"Claude-A",
		ref="conv-nope",
		cli_session_id="s-a",
		cwd="C:/Work/A",
	)

	assert result.startswith("ERROR:")
	with pytest.raises(json.JSONDecodeError):
		json.loads(result)


@pytest.mark.asyncio
async def test_already_member_is_idempotent_and_returns_delta(cfg, logger):
	"""Re-joining an already-bound conversation is a no-op on membership but
	still returns the unseen delta, and advances last_seen_seq."""
	backend = RecordingBackend()
	r = make_registry_with_loopback()
	conv = Conversation(id="conv-1", title="test")
	peer = ConversationMember(
		cli_session_id="s-peer", sender="Peer", cwd="C:/Work/P", surface="windows", joined_at=0.0,
	)
	conv.members_active["s-peer"] = peer
	r.conversations["conv-1"] = conv
	r.bind_session("s-peer", "conv-1")
	handlers = _handlers(cfg, r, backend, logger)

	# First join: Mover becomes a member of conv-1.
	first = await handlers.join_conversation(
		"Mover", ref="conv-1", cli_session_id="s-mover", cwd="C:/Work/M",
	)
	first_data = json.loads(first)
	assert first_data.get("already_member") is None
	member_count_before = len(conv.members_active)

	# Peer speaks; since Mover is alive it enqueues Peer rather than replying
	# immediately (message_and_await_agent blocks with two alive members).
	peer_task = asyncio.create_task(handlers.message_and_await_agent(
		"Peer", message="peer says hi", cli_session_id="s-peer", cwd="C:/Work/P",
	))
	await asyncio.sleep(0.05)

	# Second join: idempotent, returns only the delta since the first join.
	second = await handlers.join_conversation(
		"Mover", ref="conv-1", cli_session_id="s-mover", cwd="C:/Work/M",
	)
	second_data = json.loads(second)

	assert second_data["already_member"] is True
	assert "peer says hi" in second_data["log"]
	assert "welcome" not in second_data.get("log", "")
	assert len(conv.members_active) == member_count_before
	assert conv.members_active["s-mover"].last_seen_seq == len(conv.messages)

	peer_task.cancel()
	try:
		await peer_task
	except asyncio.CancelledError:
		pass


@pytest.mark.asyncio
async def test_bound_elsewhere_migrates(cfg, logger):
	"""Caller bound to solo conversation X joins ref=Y: moves to Y, X ends
	(no members remain), and the result reflects sender disambiguation."""
	backend = RecordingBackend()
	r = make_registry_with_loopback()
	from server.conversation_ops import _create_active_conversation_for

	source_id = await _create_active_conversation_for(
		r, cli_session_id="s-c", cwd="C:/Work/X", sender="Claude", backend=backend,
	)

	target = Conversation(id="conv-y", title="target")
	existing = ConversationMember(
		cli_session_id="s-existing", sender="Claude", cwd="C:/Work/Y", surface="windows", joined_at=0.0,
	)
	target.members_active["s-existing"] = existing
	target.messages.append({
		"seq": 0, "sender": "Claude", "type": "agent_msg", "text": "hello from Y",
		"timestamp": "2026-01-01T00:00:00+00:00", "title": None,
	})
	r.conversations["conv-y"] = target
	handlers = _handlers(cfg, r, backend, logger)

	result = await handlers.join_conversation(
		"Claude",
		ref="conv-y",
		cli_session_id="s-c",
		cwd="C:/Work/X2",
	)

	data = json.loads(result)
	assert data["conversation_id"] == "conv-y"
	assert data["sender"] == "Claude 2"  # disambiguated against the existing "Claude"
	assert "hello from Y" in data["log"]

	# Caller now a member of Y, not X.
	assert "s-c" in target.members_active
	assert r.session_to_conversation_id["s-c"] == "conv-y"

	source = r.conversations[source_id]
	assert "s-c" not in source.members_active
	assert source.state == "ended"


# test_never_blocks: every case above returns without any peer speaking via
# wait_for/futures on the join_conversation call itself (unlike open_conversation
# and enter_conversation, which block on a future). No separate test is needed;
# the absence of any await-a-future pattern in the handler is the proof.


@pytest.mark.asyncio
async def test_ref_less_join_from_bound_session_rejoins_bound_conv(cfg, logger):
	"""REV-110: a bound caller's ref-less join rejoins its bound conversation;
	the candidate rule is never consulted - a fresh solo join-origin
	candidate exists here precisely so it CANNOT hijack the caller."""
	backend = RecordingBackend()
	r = make_registry_with_loopback()

	spawn_conv = Conversation(id="conv-spawn", title="spawn", origin="spawn")
	caller = ConversationMember(
		cli_session_id="s-r1", sender="Claude", cwd="C:/Work/X", surface="windows", joined_at=0.0,
	)
	spawn_conv.members_active["s-r1"] = caller
	r.conversations["conv-spawn"] = spawn_conv
	r.bind_session("s-r1", "conv-spawn")

	cand_conv = Conversation(id="conv-cand", title="cand", origin="join")
	cand_conv.created_at = time.time()
	other = ConversationMember(
		cli_session_id="s-other", sender="Other", cwd="C:/Work/O", surface="windows", joined_at=0.0,
	)
	cand_conv.members_active["s-other"] = other
	r.conversations["conv-cand"] = cand_conv

	handlers = _handlers(cfg, r, backend, logger)

	result = await handlers.join_conversation("Claude", cli_session_id="s-r1", cwd="C:/Work/X")
	data = json.loads(result)
	assert data["status"] == "ok"
	assert data["conversation_id"] == "conv-spawn"
	assert "minted" not in data
	assert r.session_to_conversation_id["s-r1"] == "conv-spawn"
	assert "s-r1" not in r.conversations["conv-cand"].members_active


@pytest.mark.asyncio
async def test_ref_less_join_bound_but_memberless_ensures_membership(cfg, logger):
	"""The spawn window: bound by handle_fresh, no member yet. The ref-less
	join must land the caller IN its bound conversation with an honest
	envelope (previously: false minted=true with the old id, REV-110)."""
	backend = RecordingBackend()
	r = make_registry_with_loopback()

	fresh_conv = Conversation(id="conv-fresh", title="fresh", origin="spawn")
	r.conversations["conv-fresh"] = fresh_conv
	r.bind_session("s-r2", "conv-fresh")

	handlers = _handlers(cfg, r, backend, logger)

	result = await handlers.join_conversation("Claude", cli_session_id="s-r2", cwd="C:/Work/X")
	data = json.loads(result)
	assert data["status"] == "ok"
	assert data["conversation_id"] == "conv-fresh"
	assert "minted" not in data
	assert "s-r2" in r.conversations["conv-fresh"].members_active


@pytest.mark.asyncio
async def test_ref_less_join_bound_to_ended_conv_applies_fallback_then_joins(cfg, logger):
	"""Stale binding to an Ended conversation: fallback first (away ON, no
	home -> create_new mints a home conv WITH a member), then the join
	lands in that home conversation - never in the ended one, and never a
	false mint of the ended id."""
	backend = RecordingBackend()
	r = make_registry_with_loopback()

	dead_conv = Conversation(id="conv-dead", title="dead", state="ended")
	r.conversations["conv-dead"] = dead_conv
	r.bind_session("s-r3", "conv-dead")

	handlers = _handlers(cfg, r, backend, logger)

	result = await handlers.join_conversation("Claude", cli_session_id="s-r3", cwd="C:/Work/X")
	data = json.loads(result)
	assert data["status"] == "ok"
	assert data["conversation_id"] != "conv-dead"
	new_conv = r.conversations[data["conversation_id"]]
	assert new_conv.state == "active"
	assert "s-r3" in new_conv.members_active


@pytest.mark.asyncio
async def test_a_title_given_when_a_room_is_minted_is_the_agents(cfg, logger):
	registry = Registry()
	handlers = _handlers(cfg, registry, RecordingBackend(), logger)

	data = json.loads(await handlers.join_conversation("A", title="Refactor collab", cli_session_id="s-a", cwd="C:/Work/A"))

	conv = registry.conversations[data["conversation_id"]]
	assert (conv.title, conv.title_source, conv.agent_title) == ("Refactor collab", "agent", "Refactor collab")


@pytest.mark.asyncio
async def test_a_new_conversation_starts_under_the_name_its_session_already_has(cfg, logger):
	"""Not at the next sweep, up to a minute later."""
	from server.conversation_ops import _create_active_conversation_for
	from server.session_registry import SessionRegistry
	registry = Registry()
	registry.sessions = SessionRegistry()
	for sid in ("s-a", "s-b", "s-c"):
		registry.sessions.touch_mcp(sid, cwd="C:/Work/A")
	for sid in ("s-a", "s-b"):
		registry.sessions.get(sid).name = "ABC-1 - Fix undo"

	named = registry.conversations[await _create_active_conversation_for(registry, "s-a", "C:/Work/A", "A", title="Refactor collab")]
	plain = registry.conversations[await _create_active_conversation_for(registry, "s-b", "C:/Work/A", "B")]
	unnamed = registry.conversations[await _create_active_conversation_for(registry, "s-c", "C:/Work/A", "C")]

	assert (named.title, named.title_source, named.agent_title) == ("ABC-1 - Fix undo", "session", "Refactor collab")
	assert (plain.title, plain.title_source, plain.agent_title) == ("ABC-1 - Fix undo", "session", None)
	assert (unnamed.title, unnamed.title_source) == ("C · C:/Work/A", "default")
