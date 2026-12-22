"""A model or effort pick John makes on the phone for a running session.

Pure rules; the pick itself lives on the SessionRecord (control_* fields) and
reaches the session through its inbox poll. The session's mod applies it to each
request it sends, so nothing is saved and no dialog opens."""

from __future__ import annotations

from server.model_label import friendly_model_name
from server.session_registry import TERMINAL_STATES
from server.spawn_catalog import validate_spawn_choice


def refusal(sessions, catalog: dict, cli_session_id: str, model: str | None, effort: str | None) -> str | None:
	"""Why the pick cannot be applied, as a sentence for the phone; None when it can."""
	rec = sessions.get(cli_session_id)
	if rec is None or rec.state in TERMINAL_STATES:
		return "Cannot switch: that session is no longer running."
	if not rec.control_supported:
		return "Cannot switch: that session runs an older Switchboard mod. Restart it or run /reload-plugins in it."
	invalid = validate_spawn_choice(catalog, "claude", model, effort)
	if invalid is not None:
		return invalid.replace("Cannot spawn", "Cannot switch", 1)
	window = known_window(sessions, model)
	if window is not None and rec.context_tokens is not None and rec.context_tokens >= window:
		return (
			f"Cannot switch: the conversation holds {rec.context_tokens:,} tokens and "
			f"{friendly_model_name(model)} takes {window:,}. Compact it or pick another model."
		)
	return None


def known_window(sessions, model: str | None) -> int | None:
	"""The context window last reported by a session running this model line, or
	None when none has. A session on a phone pick is no evidence: its engine
	reports the window of the session's own model."""
	if model is None:
		return None
	for rec in sessions.snapshot():
		if rec.context_window and rec.control_model is None and (rec.model or "").startswith(f"claude-{model}-"):
			return rec.context_window
	return None
