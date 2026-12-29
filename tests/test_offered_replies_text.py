"""The skill and the mod's note name the same line of replies."""

from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def test_the_skill_and_the_note_name_the_same_line():
	note = (ROOT / "plugin/hooks/turn-end.ts").read_text(encoding="utf-8")
	skill = (ROOT / "plugin/skills/switchboard/SKILL.md").read_text(encoding="utf-8")
	assert "Reply buttons: Merge it | Leave the branch" in note
	assert "Reply buttons: Merge it | Leave the branch" in skill
	assert "`notify_human(message, sender, title?, format?, suggestions?)`" in skill
