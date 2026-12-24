"""Pure: the data of a message's push. The phone builds its notification, and
what the car reads aloud, from this alone, without a database read."""

from __future__ import annotations

import json
import re

MAX_BODY_CHARS = 1000
# FCM refuses a payload over 4096 bytes. The rest is left for what FCM adds.
MAX_DATA_BYTES = 3800
_MAX_CONVERSATION_TITLE_CHARS = 120


def push_data(
	base: dict,
	*,
	title: str,
	body: str,
	sender: str,
	format: str = "plain",
	conversation_title: str | None = None,
	session_id: str | None = None,
	suggestions: list[str] | None = None,
	filename: str | None = None,
	spoken: str | None = None,
) -> dict[str, str]:
	"""base plus the message, within MAX_DATA_BYTES. `cut` marks a body that is
	not the whole text. Over budget, the suggestions give way first, then the
	body. `spoken` is never shortened: it ends by saying what was not read."""
	data = {**base, "title": title, "sender": sender, "format": format, "body": body[:MAX_BODY_CHARS]}
	optional = {
		"conversation_title": _said_title(conversation_title, sender),
		"session_id": session_id,
		"suggestions": json.dumps(list(suggestions), ensure_ascii=False) if suggestions else None,
		"filename": filename,
		"spoken": spoken,
	}
	data.update({key: value for key, value in optional.items() if value})
	# A lone surrogate cannot be encoded for the wire, so it is replaced here.
	data = {key: value.encode("utf-8", "replace").decode("utf-8") for key, value in data.items()}
	if len(body) > MAX_BODY_CHARS:
		data["cut"] = "1"

	if _size(data) > MAX_DATA_BYTES:
		data.pop("suggestions", None)
	if _size(data) > MAX_DATA_BYTES:
		data["cut"] = "1"
		whole = data["body"].encode("utf-8")
		keep = max(0, len(whole) - (_size(data) - MAX_DATA_BYTES))
		data["body"] = whole[:keep].decode("utf-8", "ignore")
	return data


def _said_title(title: str | None, sender: str) -> str | None:
	"""The car reads the title aloud. A conversation that has no name yet is
	called "<sender> · <folder path>", of which only the folder is worth hearing."""
	placeholder = f"{sender} · "
	if title and title.startswith(placeholder):
		title = re.split(r"[\\/]", title[len(placeholder):].rstrip("\\/"))[-1]
	return title[:_MAX_CONVERSATION_TITLE_CHARS] if title else None


def _size(data: dict[str, str]) -> int:
	return sum(len(key.encode("utf-8")) + len(value.encode("utf-8")) for key, value in data.items())
