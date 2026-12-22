"""Validation of the slash commands the Claude Code mod posts to
POST /sessions/{sid}/commands: what the phone offers in the reply box of the
session that is asking. An entry that fails is dropped and the rest stand."""

from __future__ import annotations

import re

MAX_COMMANDS = 500
MAX_DESCRIPTION = 120
_NAME = re.compile(r"\S{1,128}")


def parse_commands(body) -> list[dict] | None:
	"""The valid entries in the order sent, each name once; None when the body
	carries no command list at all."""
	if not isinstance(body, dict) or not isinstance(body.get("commands"), list):
		return None
	out: dict[str, dict] = {}
	for item in body["commands"]:
		if len(out) == MAX_COMMANDS:
			break
		name = item.get("name") if isinstance(item, dict) else None
		if not isinstance(name, str) or not _NAME.fullmatch(name) or name in out:
			continue
		description = item.get("description")
		text = " ".join(description.split()) if isinstance(description, str) else ""
		out[name] = {"name": name, "description": text[:MAX_DESCRIPTION]}
	return list(out.values())
