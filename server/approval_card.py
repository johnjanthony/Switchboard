"""The approval card: how an open permission dialog reads on John's phone, and
how his reply becomes the dialog's answer. Pure: no I/O."""

from __future__ import annotations

import hashlib
import json
import re

APPROVAL_SUGGESTIONS = ["Allow", "Deny"]
DEFAULT_DENY_MESSAGE = "John denied this from his phone."

_ALLOW_REPLIES = frozenset({
	"allow", "yes", "y", "approve", "approved", "ok", "okay",
	# As they are said aloud in the car.
	"allow it", "yes allow it", "go ahead", "yes go ahead", "approve it", "yes approve it",
})
_DENY_REPLIES = frozenset({"deny", "no", "n"})
_CUT_CHARS = 1500
_WRITE_PREVIEW_LINES = 20
_SUMMARY_CHARS = 80
_SPOKEN_CHARS = 300
_SPOKEN_DESCRIPTION_CHARS = 150
_FOOTER = "Reply Allow or Deny, or tell Claude what to do instead."


def input_digest(tool_input: object) -> str:
	"""SHA-256 over a tool input's canonical JSON: the key that joins a hook's
	request to the mod's report of the same call."""
	canonical = json.dumps(tool_input, sort_keys=True, separators=(",", ":"), ensure_ascii=False, default=str)
	return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def decide_reply(text: str) -> dict:
	"""The PermissionRequest decision for John's reply to a card. A few words
	allow and a few deny; anything else denies with his words as the reason the
	model reads. Never sets interrupt: the model carries on, and in away mode
	asks him what to do instead."""
	reply = (text or "").strip()
	word = _words(reply)
	if word in _ALLOW_REPLIES:
		return {"behavior": "allow"}
	if not reply or word in _DENY_REPLIES:
		return {"behavior": "deny", "message": DEFAULT_DENY_MESSAGE}
	return {"behavior": "deny", "message": reply}


def is_only_okay(text: str) -> bool:
	"""An "okay" can mean no more than "I heard it", and Android Auto puts a
	button of that name under every message it reads out."""
	return _words(text) in ("ok", "okay")


def _words(reply: str) -> str:
	# Dictation adds its own commas and full stops.
	return " ".join(re.sub(r"[.!,]", "", reply.lower()).split())


def hook_output(decision: dict) -> dict:
	"""The JSON a PermissionRequest command hook prints to answer its dialog."""
	return {"hookSpecificOutput": {"hookEventName": "PermissionRequest", "decision": decision}}


def render_card(tool: str, tool_input: object, *, in_subagent: bool) -> tuple[str, str]:
	"""(title, text) for an approval card. The text's first line is plain, since
	the phone's notification shows only its first 100 characters."""
	who = f"{tool} in a subagent" if in_subagent else tool
	summary = _summary(tool, tool_input)
	first = f"Approve {who}: {summary}" if summary else f"Approve {who}"
	return f"Approve {tool}?", f"{first}\n\n{_details(tool, tool_input)}\n\n{_FOOTER}"


def render_spoken(tool: str, tool_input: object, *, in_subagent: bool) -> str:
	"""The request as the car reads it out, after the sender's name. Whatever is
	not read is said to be unread, since John decides on what he heard."""
	who = "A subagent wants to" if in_subagent else "Wants to"
	return f"{who} {_spoken_request(tool, tool_input)} Say allow or deny."


def _spoken_request(tool: str, tool_input: object) -> str:
	if tool in ("Bash", "PowerShell"):
		return f"run a command{_spoken_description(tool_input)} {_spoken_command(_field(tool_input, 'command'))}{_spoken_options(tool_input)}"
	if tool == "Write":
		count = len(_field(tool_input, "content").splitlines())
		target = _spoken_target(_field(tool_input, "file_path") or "a file", "path")
		return f"write {target} The new content, {count} {_plural(count, 'line')}, was not read."
	if tool == "Edit":
		return f"edit {_spoken_target(_field(tool_input, 'file_path') or 'a file', 'path')} The change itself was not read."
	for key, noun in (("file_path", "path"), ("notebook_path", "path"), ("url", "address"), ("path", "path")):
		value = _field(tool_input, key)
		if value:
			rest = " The rest of its input was not read." if len(tool_input) > 1 else ""
			return f"use {tool} on {_spoken_target(value, noun)}{rest}"
	return f"use {tool}. Its input was not read."


def _spoken_description(tool_input: object) -> str:
	description = " ".join(_field(tool_input, "description").split())
	if not description:
		return ". It gave no description."
	if len(description) > _SPOKEN_DESCRIPTION_CHARS:
		words = description[: _SPOKEN_DESCRIPTION_CHARS + 1].rsplit(" ", 1)[0]
		description = f"{words[:_SPOKEN_DESCRIPTION_CHARS]} and more"
	return f": {_sentence(description)}"


def _spoken_command(command: str) -> str:
	"""Whole lines up to _SPOKEN_CHARS in all. Only a first line too long on its
	own is cut inside the line."""
	lines = [line.strip() for line in command.splitlines() if line.strip()]
	if not lines:
		return "The command is empty."
	read, used = [], 0
	for line in lines:
		if used + len(line) > _SPOKEN_CHARS:
			break
		read.append(line)
		used += len(line)
	if read:
		text = f"The command is: {_sentence(chr(10).join(read))}"
	else:
		read = [lines[0]]
		text = f"The command is: {_sentence(lines[0][:_SPOKEN_CHARS])} The rest of the command was not read."
	unread = len(lines) - len(read)
	if unread == 1:
		text += " There is 1 more line that was not read."
	elif unread > 1:
		text += f" There are {unread} more lines that were not read."
	return text


def _spoken_options(tool_input: object) -> str:
	"""What a command asks for beside its text. Its timeout is not worth hearing."""
	options = dict(tool_input) if isinstance(tool_input, dict) else {}
	for known in ("command", "description", "timeout"):
		options.pop(known, None)
	said = ""
	if options.pop("dangerouslyDisableSandbox", False):
		said += " It asks to run outside the sandbox."
	if options.pop("run_in_background", False):
		said += " It keeps running in the background."
	return f"{said} The rest of its input was not read." if options else said


def _spoken_target(value: str, noun: str) -> str:
	value = " ".join(value.split())
	if len(value) <= _SPOKEN_CHARS:
		return _sentence(value)
	return f"{_sentence(value[:_SPOKEN_CHARS])} The rest of the {noun} was not read."


def _sentence(text: str) -> str:
	return text if text.endswith(".") else f"{text}."


def _field(tool_input: object, key: str) -> str:
	value = tool_input.get(key) if isinstance(tool_input, dict) else None
	return value if isinstance(value, str) else ""


def _summary(tool: str, tool_input: object) -> str:
	if tool == "Bash":
		lines = _field(tool_input, "command").strip().splitlines()
		line = lines[0] if lines else ""
		return line if len(line) <= _SUMMARY_CHARS else line[: _SUMMARY_CHARS - 3] + "..."
	for key in ("file_path", "notebook_path", "url", "path"):
		value = _field(tool_input, key)
		if value:
			return value
	return ""


def _path_line(tool_input: object) -> str:
	"""The file path as a Markdown code span, since the plain first line is
	mangled by a Markdown renderer (underscores, backslashes)."""
	path = _field(tool_input, "file_path")
	return f"Path: {_code_span(path)}\n\n" if path else ""


def _details(tool: str, tool_input: object) -> str:
	if tool == "Bash":
		block = _fence(_cut(_field(tool_input, "command")), "sh")
		description = _field(tool_input, "description").strip()
		return f"{block}\n\n{description}" if description else block
	if tool == "Write":
		lines = _field(tool_input, "content").splitlines()
		shown = _fence(_cut("\n".join(lines[:_WRITE_PREVIEW_LINES])))
		more = len(lines) - _WRITE_PREVIEW_LINES
		tail = f"\n\n({more} more {_plural(more, 'line')})" if more > 0 else ""
		return f"{_path_line(tool_input)}{len(lines)} {_plural(len(lines), 'line')}:\n\n{shown}{tail}"
	if tool == "Edit":
		old = _fence(_cut(_field(tool_input, "old_string")))
		new = _fence(_cut(_field(tool_input, "new_string")))
		return f"{_path_line(tool_input)}Replace:\n\n{old}\n\nWith:\n\n{new}"
	rendered = json.dumps(tool_input, indent=2, ensure_ascii=False, default=str)
	return _fence(_cut(rendered), "json")


def _plural(count: int, noun: str) -> str:
	return noun if count == 1 else f"{noun}s"


def _cut(text: str) -> str:
	if len(text) <= _CUT_CHARS:
		return text
	return f"{text[:_CUT_CHARS]}\n... ({len(text) - _CUT_CHARS} more characters)"


def _fence(body: str, lang: str = "") -> str:
	"""A code block whose fence outlasts any backtick run inside it."""
	longest = max((len(run) for run in re.findall(r"`+", body)), default=0)
	ticks = "`" * max(3, longest + 1)
	return f"{ticks}{lang}\n{body}\n{ticks}"


def _code_span(text: str) -> str:
	"""A Markdown code span whose delimiter outlasts any backtick run inside it."""
	longest = max((len(run) for run in re.findall(r"`+", text)), default=0)
	ticks = "`" * (longest + 1)
	pad = " " if text.startswith("`") or text.endswith("`") else ""
	return f"{ticks}{pad}{text}{pad}{ticks}"
