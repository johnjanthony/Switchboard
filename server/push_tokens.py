"""The devices that registered themselves for pushes, as the phone app writes them
to RTDB push_tokens/<installation id>. A token lets its holder be written to, so it
never leaves this class but as a target to send to."""

from __future__ import annotations

import time
from typing import Callable

_MAX_ERROR_CHARS = 200


class PushTokens:
	def __init__(self, clock: Callable[[], float] = time.time) -> None:
		self._clock = clock
		self._records: dict[str, dict] | None = None
		self._is_stale = True
		self._last_error: tuple[str, float] | None = None

	@property
	def is_loaded(self) -> bool:
		return self._records is not None

	@property
	def is_stale(self) -> bool:
		"""Whether the node may hold something else by now: it was never read, or the last read failed."""
		return self._is_stale

	def mark_stale(self) -> None:
		self._is_stale = True

	def replace(self, node: object) -> None:
		"""Take the whole node as it is now. A record whose token was dropped is passed over."""
		records = node if isinstance(node, dict) else {}
		self._records = {
			device_id: record for device_id, record in sorted(records.items())
			if isinstance(record, dict) and isinstance(record.get("token"), str) and record["token"]
		}
		self._is_stale = False

	def targets(self) -> list[tuple[str, str, bool]]:
		"""Device id, token, and whether it is a real phone."""
		return [(device_id, record["token"], not _is_emulator(record)) for device_id, record in (self._records or {}).items()]

	def has_phone(self) -> bool:
		"""Whether John's phone is among them. An emulator must not count: a test on it would silence his phone."""
		return any(not _is_emulator(record) for record in (self._records or {}).values())

	def forget(self, device_id: str, token: str) -> None:
		"""Drop a token FCM called dead, unless the app has replaced it meanwhile."""
		if (self._records or {}).get(device_id, {}).get("token") == token:
			del self._records[device_id]

	def note_error(self, text: str) -> None:
		for _, token, _ in self.targets():
			text = text.replace(token, "<token>")
		self._last_error = (text[:_MAX_ERROR_CHARS], self._clock())

	def health(self) -> dict:
		"""For /healthz, which anyone on this machine can read."""
		now = self._clock()
		records = list((self._records or {}).values())
		emulators = sum(_is_emulator(record) for record in records)
		return {
			"phones": len(records) - emulators if self.is_loaded else None,
			"emulators": emulators if self.is_loaded else None,
			"topics_in_use": not self.has_phone(),
			"devices": [
				{
					"build": record.get("build"),
					"is_emulator": _is_emulator(record),
					"notifications_allowed": record.get("notifications_allowed"),
					"updated_seconds_ago": _age(record.get("updated_at"), now),
				}
				for record in records
			],
			"last_error": {"text": self._last_error[0], "seconds_ago": now - self._last_error[1]} if self._last_error else None,
		}


def _is_emulator(record: dict) -> bool:
	return record.get("is_emulator") is True


def _age(at: object, now: float) -> float | None:
	return max(0.0, now - at) if isinstance(at, (int, float)) and not isinstance(at, bool) else None
