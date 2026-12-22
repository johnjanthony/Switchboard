"""Validation of the slash commands the Claude Code mod posts to
POST /sessions/{sid}/commands: what the phone offers in the reply box of the
session that is asking. An entry that fails is dropped and the rest stand."""

from __future__ import annotations

import re

MAX_COMMANDS = 500
MAX_DESCRIPTION = 120
MAX_HINT = 200
_NAME = re.compile(r"\S{1,128}")


def _line(value, limit: int) -> str:
	return " ".join(value.split())[:limit] if isinstance(value, str) else ""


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
		out[name] = {"name": name, "description": _line(item.get("description"), MAX_DESCRIPTION)}
		hint = _line(item.get("argument_hint"), MAX_HINT)
		if hint:
			out[name]["argument_hint"] = hint
	return list(out.values())
