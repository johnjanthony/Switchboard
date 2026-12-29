"""Whatever tells an agent that it now shares a conversation with others names the skill's
collaboration file, and that file is where the skill says it is."""
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

from server.config import Config
from server.conversation_ops import COLLAB_RULES_HINT, _convene_notice
from server.logging_jsonl import JsonlLogger
from server.registry import Conversation, ConversationMember, Registry
from server.spawn import SpawnHandler

SKILL = Path(__file__).resolve().parent.parent / "plugin" / "skills" / "switchboard"


def _handler(tmp_path) -> SpawnHandler:
	config = Config(host="127.0.0.1", port=9876, timeout_seconds=60, log_path=str(tmp_path / "log.jsonl"), windows_spawn_root=tmp_path)
	return SpawnHandler(config, AsyncMock(), JsonlLogger(config.log_path), Registry())


def _conversation() -> Conversation:
	conv = Conversation(id="conv-1", title="Review")
	conv.members_active["s-1"] = ConversationMember(cli_session_id="s-1", sender="Claude Win", cwd="C:/x", surface="windows", joined_at=0.0)
	return conv


def test_the_file_the_hint_names_is_in_the_skill():
	assert "collaboration.md" in COLLAB_RULES_HINT
	rules = (SKILL / "collaboration.md").read_text(encoding="utf-8")
	for part in ("# The conversation tools", "# Collab composition patterns", "# Collaboration rules", "## Waiting without going dark"):
		assert part in rules
	skill = (SKILL / "SKILL.md").read_text(encoding="utf-8")
	assert "read `collaboration.md` in this skill's folder" in skill
	# The rules stand in one of the two files only.
	assert "# Collaboration rules" not in skill


def test_what_puts_an_agent_among_others_carries_it(tmp_path):
	handler, conv = _handler(tmp_path), _conversation()
	among_others = [
		handler._format_fresh_prompt({"prompt": "Review it."}, conv, join_existing=True),
		handler._format_fresh_prompt({}, conv, join_existing=True),
		handler._format_resume_prompt({"source_conversation_id": "conv-0"}, conv.members_active["s-1"], "conv-1", solo=False),
		handler._format_resume_session_prompt({}, SimpleNamespace(cwd="C:/x"), "Claude Win", conv, 1),
		_convene_notice("conv-1", "Claude Win", ["Reviewer"]),
	]
	for prompt in among_others:
		assert COLLAB_RULES_HINT in prompt
	# The task John typed still comes last.
	assert among_others[0].endswith("INITIAL TASK:\nReview it.")


def test_what_leaves_an_agent_alone_does_not(tmp_path):
	handler, conv = _handler(tmp_path), _conversation()
	alone = [
		handler._format_fresh_prompt({"prompt": "Do it."}, conv, join_existing=False),
		handler._format_resume_prompt({"source_conversation_id": "conv-0"}, conv.members_active["s-1"], "conv-1", solo=True),
		handler._format_resume_session_prompt({}, SimpleNamespace(cwd="C:/x"), "Claude Win", None, 0),
		handler._format_resume_session_prompt({}, SimpleNamespace(cwd="C:/x"), "Claude Win", conv, 0),
	]
	for prompt in alone:
		assert "collaboration.md" not in prompt
