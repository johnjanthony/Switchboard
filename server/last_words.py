"""Pure: what a session last said, as the Claude Code mod posts it to
POST /sessions/{sid}/last_words, and the one line of it the board shows."""

from __future__ import annotations

import math
import re
from dataclasses import dataclass

MAX_TEXT = 10_000
MAX_LINE = 140
# A clock that runs ahead by more would keep every later report out.
_MAX_AHEAD_MS = 60_000

# Of a very long line only the end can show, so nothing more of it is looked at.
_MAX_LOOK = 600

_FENCE = re.compile(r"(?:\s*(?:[-*+]|\d+[.)])\s)*\s*(`{3,}|~{3,})(.*)")
_RULE = re.compile(r"[-*_=\s]{3,}")
_LEAD = re.compile(r"(>\s*)*(#{1,6}\s+|[-*+]\s+(\[[ xX]\]\s+)?|\d+[.)]\s+)?")
_LINK = re.compile(r"!?\[([^\]]*)\]\((?:[^()]|\([^()]*\))*\)")
# Only around whole words, so that the stars of two file patterns stay.
_EMPHASIS = re.compile(r"(?<![^\s(\[\"'])(\*{1,3})(\S|\S.*?\S)\1(?![\w*])")


@dataclass(frozen=True)
class LastWords:
	text: str
	failed: bool
	cut: bool
	said_at_ms: float


def parse_last_words(body: object, now_ms: float) -> LastWords | None:
	"""The report, its text cut at the start since a question stands at the end;
	None when it has no words."""
	text = body.get("text") if isinstance(body, dict) else None
	if not isinstance(text, str) or not text.strip():
		return None
	text = text.strip()
	at = body.get("said_at")
	is_time = isinstance(at, (int, float)) and not isinstance(at, bool) and math.isfinite(at) and 0 < at <= now_ms + _MAX_AHEAD_MS
	return LastWords(text[-MAX_TEXT:], body.get("failed") is True, len(text) > MAX_TEXT, at if is_time else now_ms)


def last_line(text: str, limit: int = MAX_LINE) -> str:
	"""The last line that reads as words, as plain text: no table, no code block.
	Too long, it loses its start. Empty when there is none."""
	lines = text.splitlines()
	prose, is_open = _outside_code(lines, "")
	if is_open:
		# Cut at its start, the text may begin inside a block, whose end then looks like a start.
		prose, _ = _outside_code(lines, "any")
	found = next(filter(None, map(_plain, reversed(prose))), "")
	if len(found) <= limit:
		return found
	tail = found[-(limit - 3):]
	return "..." + (tail.split(" ", 1)[1] if " " in tail[:30] else tail).lstrip()


def _outside_code(lines: list[str], fence: str) -> tuple[list[str], bool]:
	"""The lines outside code blocks, and whether the last block was left open.
	`fence` opened the block the lines start in, "any" when it is not known."""
	prose = []
	for line in lines:
		match = _FENCE.match(line)
		if match is None:
			if not fence:
				prose.append(line)
		elif not fence:
			fence = match[1]
		# A block ends with its own sign, at least as long, and nothing after it.
		elif not match[2].strip() and (fence == "any" or match[1].startswith(fence)):
			fence = ""
	return prose, bool(fence)


def _plain(line: str) -> str:
	line = line.strip()
	if line.startswith("|") or _RULE.fullmatch(line):
		return ""
	line = _LEAD.sub("", line, count=1) if len(line) <= _MAX_LOOK else line[-_MAX_LOOK:]
	line = _EMPHASIS.sub(r"\2", _LINK.sub(r"\1", line)).replace("`", "")
	return " ".join(line.split())
