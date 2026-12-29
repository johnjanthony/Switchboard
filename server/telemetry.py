"""Validation of the telemetry reports the Claude Code mod posts to
POST /sessions/{sid}/telemetry. Each field is checked on its own: one that
fails is dropped and the rest of the report still applies, because a report
is a partial update and the next measurement brings fresh figures anyway."""

from __future__ import annotations

import re
from datetime import datetime

EFFORT_LEVELS = ("low", "medium", "high", "xhigh", "max")
TITLE_SOURCES = ("custom-title", "ai-title")
QUOTA_KINDS = ("five_hour", "seven_day")
_FINGERPRINT = re.compile(r"[0-9a-f]{64}")
_MAX_CWD = 4096


def _is_int(value) -> bool:
	return isinstance(value, int) and not isinstance(value, bool)


def _is_number(value) -> bool:
	return isinstance(value, (int, float)) and not isinstance(value, bool)


def _iso_or_none(value):
	if not isinstance(value, str):
		return None
	try:
		datetime.fromisoformat(value)
	except ValueError:
		return None
	return value


def _context(raw):
	if not isinstance(raw, dict) or not _is_int(raw.get("window")) or raw["window"] <= 0:
		return None
	tokens = raw.get("tokens")
	return {"tokens": tokens if _is_int(tokens) and tokens >= 0 else None, "window": raw["window"]}


def _rate_limits(raw) -> list[dict]:
	if not isinstance(raw, list):
		return []
	out = []
	for item in raw:
		if not isinstance(item, dict) or item.get("kind") not in QUOTA_KINDS:
			continue
		used = item.get("percent_used")
		if not _is_number(used) or not 0 <= used <= 100:
			continue
		out.append({"kind": item["kind"], "percent_used": used, "resets_at": _iso_or_none(item.get("resets_at"))})
	return out


def _title(raw):
	if not isinstance(raw, dict) or raw.get("source") not in TITLE_SOURCES:
		return None
	name = raw.get("name")
	if not isinstance(name, str) or not name.strip():
		return None
	return {"name": name.strip(), "source": raw["source"]}


def _control(raw):
	"""The mod's report of the phone pick it applies (server/session_control.py):
	id names the request it answers, null for a report of its own."""
	if not isinstance(raw, dict):
		return None
	request_id, model, effort = raw.get("id"), raw.get("model"), raw.get("effort")
	if any(value is not None and not isinstance(value, str) for value in (request_id, model)):
		return None
	if effort is not None and effort not in EFFORT_LEVELS:
		return None
	return {"id": request_id, "model": model, "effort": effort}


def _cache_ping(raw):
	"""One keep-alive of the session's prompt cache: the nth of its idle spell, the
	conversation's size, what the ping read and wrote, and how it went."""
	if not isinstance(raw, dict):
		return None
	counts = {key: raw.get(key) for key in ("nth", "tokens", "read", "written")}
	if any(not _is_int(value) or value < 0 for value in counts.values()):
		return None
	outcome = raw.get("outcome")
	if not isinstance(outcome, str) or not 1 <= len(outcome) <= 60:
		return None
	return {**counts, "outcome": outcome}


def parse_telemetry(body) -> dict:
	"""The valid part of a telemetry body, normalized; {} for a non-object."""
	if not isinstance(body, dict):
		return {}
	report: dict = {}
	context = _context(body.get("context"))
	if context is not None:
		report["context"] = context
	rate_limits = _rate_limits(body.get("rate_limits"))
	if rate_limits:
		report["rate_limits"] = rate_limits
	model = body.get("model")
	if isinstance(model, str) and model.strip():
		report["model"] = model.strip()
	if "effort" in body and (body["effort"] is None or body["effort"] in EFFORT_LEVELS):
		report["effort"] = body["effort"]
	cwd = body.get("cwd")
	if isinstance(cwd, str) and cwd.strip() and len(cwd) <= _MAX_CWD:
		report["cwd"] = cwd
	title = _title(body.get("title"))
	if title is not None:
		report["title"] = title
	control = _control(body.get("control"))
	if control is not None:
		report["control"] = control
	agents = body.get("background_agents")
	if _is_int(agents) and agents >= 0:
		report["background_agents"] = agents
	if "waiting_for" in body:
		# Any short word is kept: the engine may add some.
		waiting = body["waiting_for"]
		if waiting is None or (isinstance(waiting, str) and 1 <= len(waiting) <= 60):
			report["waiting_for"] = waiting
	if isinstance(body.get("can_hand_off"), bool):
		report["can_hand_off"] = body["can_hand_off"]
	if body.get("handoff_cancelled") is True:
		report["handoff_cancelled"] = True
	ping = _cache_ping(body.get("cache_ping"))
	if ping is not None:
		report["cache_ping"] = ping
	fingerprint = body.get("mod_fingerprint")
	if isinstance(fingerprint, str) and _FINGERPRINT.fullmatch(fingerprint):
		report["mod_fingerprint"] = fingerprint
	return report
