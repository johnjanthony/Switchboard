"""Session-title sync: Watchtower reports a Claude Code session title (the
transcript's AI-generated summary or a custom /title) as ring `name`. For a
SINGLE-member Active conversation whose title is still the creation default (or
a prior session-title write), that name becomes the conversation title so the
Operator list and phone Page A show something meaningful instead of
"Sender · cwd".

The guard is meta/title_source: "default" and "session" are overwritable,
"agent" (a title an agent gave) gives way while its room holds one member and
comes back when a second joins, "explicit" (convene) is never touched again.
"""

from __future__ import annotations

import asyncio

import pytest

from server.conversation_ops import set_agent_title, sync_session_titles
from server.registry import ConversationMember, Registry
from tests.conftest import make_active_conversation


class TitleBackend:
	def __init__(self) -> None:
		self.titles_written: list[tuple[str, str, str | None]] = []

	async def write_conversation_title(self, conv_id: str, title: str, title_source: str | None = None, agent_title: str | None = None) -> None:
		self.titles_written.append((conv_id, title, title_source))


def _registry_with_conv(conv):
	registry = Registry()
	registry.conversations[conv.id] = conv
	for session_id in conv.members_active:
		registry.bind_session(session_id, conv.id)
	return registry


@pytest.mark.asyncio
async def test_default_title_is_overwritten_by_session_name():
	conv = make_active_conversation(conversation_id="conv-1", member_session_id="s-1", sender="Claude")
	conv.title_source = "default"
	registry = _registry_with_conv(conv)
	backend = TitleBackend()

	updated = await sync_session_titles(registry, backend, {"s-1": {"name": "Fix undo in grouped steps"}})

	assert conv.title == "Fix undo in grouped steps"
	assert conv.title_source == "session"
	assert updated == ["conv-1"]
	assert backend.titles_written == [("conv-1", "Fix undo in grouped steps", "session")]


@pytest.mark.asyncio
async def test_explicit_title_is_never_overwritten():
	conv = make_active_conversation(conversation_id="conv-1", member_session_id="s-1")
	conv.title = "Deliberate Scope"
	conv.title_source = "explicit"
	registry = _registry_with_conv(conv)
	backend = TitleBackend()

	updated = await sync_session_titles(registry, backend, {"s-1": {"name": "Some session title"}})

	assert conv.title == "Deliberate Scope"
	assert conv.title_source == "explicit"
	assert updated == []
	assert backend.titles_written == []


@pytest.mark.asyncio
async def test_previously_synced_title_is_refreshed():
	"""A session title is not a one-shot: Claude Code re-titles a session as its
	subject shifts, and a conversation already carrying a synced title follows."""
	conv = make_active_conversation(conversation_id="conv-1", member_session_id="s-1")
	conv.title = "Old session title"
	conv.title_source = "session"
	registry = _registry_with_conv(conv)
	backend = TitleBackend()

	updated = await sync_session_titles(registry, backend, {"s-1": {"name": "New session title"}})

	assert conv.title == "New session title"
	assert updated == ["conv-1"]


@pytest.mark.asyncio
async def test_unchanged_title_writes_nothing():
	"""Rings arrive every few seconds; re-asserting an identical title would be a
	continuous RTDB write storm."""
	conv = make_active_conversation(conversation_id="conv-1", member_session_id="s-1")
	conv.title = "Steady title"
	conv.title_source = "session"
	registry = _registry_with_conv(conv)
	backend = TitleBackend()

	updated = await sync_session_titles(registry, backend, {"s-1": {"name": "Steady title"}})

	assert updated == []
	assert backend.titles_written == []


@pytest.mark.asyncio
async def test_multi_member_conversation_is_skipped():
	conv = make_active_conversation(conversation_id="conv-1", member_session_id="s-1", sender="Claude")
	conv.title_source = "default"
	conv.members_active["s-2"] = ConversationMember(
		cli_session_id="s-2", sender="Peer", cwd="C:/Work/X", surface="windows", joined_at=0.0,
	)
	registry = _registry_with_conv(conv)
	backend = TitleBackend()

	updated = await sync_session_titles(registry, backend, {"s-1": {"name": "Solo-agent title"}})

	assert conv.title == "test"
	assert updated == []
	assert backend.titles_written == []


@pytest.mark.asyncio
async def test_unbound_session_is_skipped():
	conv = make_active_conversation(conversation_id="conv-1", member_session_id="s-1")
	conv.title_source = "default"
	registry = Registry()
	registry.conversations["conv-1"] = conv  # deliberately NOT bound

	updated = await sync_session_titles(registry, TitleBackend(), {"s-1": {"name": "Orphan title"}})

	assert updated == []


@pytest.mark.asyncio
async def test_ended_conversation_is_skipped():
	conv = make_active_conversation(conversation_id="conv-1", member_session_id="s-1")
	conv.title_source = "default"
	conv.state = "ended"
	registry = _registry_with_conv(conv)

	updated = await sync_session_titles(registry, TitleBackend(), {"s-1": {"name": "Too late"}})

	assert updated == []


@pytest.mark.asyncio
async def test_blank_or_missing_name_is_skipped():
	conv = make_active_conversation(conversation_id="conv-1", member_session_id="s-1")
	conv.title_source = "default"
	registry = _registry_with_conv(conv)

	assert await sync_session_titles(registry, TitleBackend(), {"s-1": {"name": "   "}}) == []
	assert await sync_session_titles(registry, TitleBackend(), {"s-1": {"name": None}}) == []
	assert await sync_session_titles(registry, TitleBackend(), {"s-1": {"pct": 0.4}}) == []
	assert conv.title == "test"


@pytest.mark.asyncio
async def test_title_is_truncated_to_the_firebase_write_limit():
	"""write_conversation_title cuts a title at the limit; cut it in memory too so
	the in-memory title and the persisted one cannot disagree."""
	conv = make_active_conversation(conversation_id="conv-1", member_session_id="s-1")
	conv.title_source = "default"
	registry = _registry_with_conv(conv)
	backend = TitleBackend()

	await sync_session_titles(registry, backend, {"s-1": {"name": "T" * 300}})

	assert conv.title == "T" * 200
	assert backend.titles_written == [("conv-1", "T" * 200, "session")]


@pytest.mark.asyncio
async def test_a_ticket_summary_is_kept_whole():
	"""Session titles are often a Jira key and its summary, well over 80 characters."""
	conv = make_active_conversation(conversation_id="conv-1", member_session_id="s-1")
	conv.title_source = "session"
	name = "ABC-212 - Import: rows with an empty key are dropped without a word, and the summary counts them as loaded"

	await sync_session_titles(_registry_with_conv(conv), TitleBackend(), {"s-1": {"name": name}})

	assert conv.title == name


@pytest.mark.asyncio
async def test_legacy_record_with_placeholder_title_is_treated_as_default():
	"""Conversations hydrated from a pre-title_source Firebase node carry
	title_source=None. A still-placeholder title is safe to adopt."""
	conv = make_active_conversation(
		conversation_id="conv-1", member_session_id="s-1", sender="Claude", cwd="C:/Work/Switchboard",
	)
	conv.title = "Claude · C:/Work/Switchboard"
	conv.title_source = None
	registry = _registry_with_conv(conv)

	updated = await sync_session_titles(registry, TitleBackend(), {"s-1": {"name": "Adopted title"}})

	assert conv.title == "Adopted title"
	assert updated == ["conv-1"]


@pytest.mark.asyncio
async def test_legacy_record_with_chosen_title_is_treated_as_explicit():
	conv = make_active_conversation(conversation_id="conv-1", member_session_id="s-1", sender="Claude")
	conv.title = "A title someone chose"
	conv.title_source = None
	registry = _registry_with_conv(conv)

	updated = await sync_session_titles(registry, TitleBackend(), {"s-1": {"name": "Should not win"}})

	assert conv.title == "A title someone chose"
	assert updated == []


async def _name(conv, backend, title):
	set_agent_title(conv, backend, title)
	for _ in range(5):
		await asyncio.sleep(0)  # its write goes out in the background


def _join(registry, conv, session_id):
	conv.members_active[session_id] = ConversationMember(
		cli_session_id=session_id, sender="Peer", cwd="C:/Work/X", surface="windows", joined_at=0.0,
	)
	registry.bind_session(session_id, conv.id)


@pytest.mark.asyncio
async def test_an_agents_title_gives_way_while_it_is_alone_and_returns_with_a_second_member():
	conv = make_active_conversation(conversation_id="conv-1", member_session_id="s-1")
	conv.title_source = "default"
	registry = _registry_with_conv(conv)
	backend = TitleBackend()
	names = {"s-1": {"name": "ABC-1 - Fix undo"}}
	await _name(conv, backend, "Refactor collab")
	assert (conv.title, conv.title_source) == ("Refactor collab", "agent")

	await sync_session_titles(registry, backend, names)
	assert (conv.title, conv.title_source) == ("ABC-1 - Fix undo", "session")

	_join(registry, conv, "s-2")
	assert await sync_session_titles(registry, backend, names) == ["conv-1"]
	assert (conv.title, conv.title_source) == ("Refactor collab", "agent")
	assert await sync_session_titles(registry, backend, names) == []

	del conv.members_active["s-2"]
	await sync_session_titles(registry, backend, names)
	assert conv.title == "ABC-1 - Fix undo"
	assert [t[1:] for t in backend.titles_written] == [
		("Refactor collab", "agent"), ("ABC-1 - Fix undo", "session"), ("Refactor collab", "agent"), ("ABC-1 - Fix undo", "session"),
	]


@pytest.mark.asyncio
async def test_an_agent_alone_under_its_sessions_title_does_not_replace_it():
	conv = make_active_conversation(conversation_id="conv-1", member_session_id="s-1")
	conv.title, conv.title_source = "ABC-1 - Fix undo", "session"
	backend = TitleBackend()

	await _name(conv, backend, "Refactor collab")

	assert (conv.title, conv.title_source, conv.agent_title) == ("ABC-1 - Fix undo", "session", "Refactor collab")
	assert backend.titles_written == [("conv-1", "ABC-1 - Fix undo", "session")]


@pytest.mark.asyncio
async def test_a_convened_room_stays_explicit_when_an_agent_retitles_it():
	conv = make_active_conversation(conversation_id="conv-1", member_session_id="s-1")
	conv.title, conv.title_source = "Convened 2 agents", "explicit"
	registry = _registry_with_conv(conv)

	await _name(conv, TitleBackend(), "Refactor collab")
	await sync_session_titles(registry, TitleBackend(), {"s-1": {"name": "ABC-1 - Fix undo"}})

	assert (conv.title, conv.title_source) == ("Refactor collab", "explicit")


@pytest.mark.asyncio
async def test_a_blank_agent_title_changes_nothing_and_a_long_one_is_cut():
	conv = make_active_conversation(conversation_id="conv-1", member_session_id="s-1")
	conv.title, conv.title_source = "Kept", "default"
	backend = TitleBackend()

	await _name(conv, backend, "  ")
	assert (conv.title, conv.agent_title, backend.titles_written) == ("Kept", None, [])

	await _name(conv, backend, "T" * 300)
	assert conv.title == conv.agent_title == "T" * 200


@pytest.mark.asyncio
async def test_a_shared_room_no_agent_named_keeps_its_session_title():
	conv = make_active_conversation(conversation_id="conv-1", member_session_id="s-1")
	conv.title, conv.title_source = "ABC-1 - Fix undo", "session"
	registry = _registry_with_conv(conv)
	_join(registry, conv, "s-2")

	assert await sync_session_titles(registry, TitleBackend(), {"s-2": {"name": "Other"}}) == []
	assert conv.title == "ABC-1 - Fix undo"
