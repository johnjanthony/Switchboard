"""The devices that registered for pushes, as the server holds them."""

from __future__ import annotations

import json

from server.push_tokens import PushTokens

PHONE = {"token": "tok-phone", "updated_at": 100.0, "build": "1.0-abc1234", "notifications_allowed": True, "is_emulator": False}
EMULATOR = {**PHONE, "token": "tok-emu", "is_emulator": True}


def test_nothing_is_known_before_the_first_read():
	tokens = PushTokens()
	assert not tokens.is_loaded and tokens.health()["phones"] is None
	tokens.replace(None)
	assert tokens.is_loaded and tokens.targets() == [] and not tokens.has_phone()
	assert tokens.health()["phones"] == 0


def test_an_emulator_is_a_target_but_no_phone():
	tokens = PushTokens()
	tokens.replace({"b": EMULATOR})
	assert tokens.targets() == [("b", "tok-emu", False)] and not tokens.has_phone()
	tokens.replace({"b": EMULATOR, "a": PHONE})
	assert tokens.targets() == [("a", "tok-phone", True), ("b", "tok-emu", False)] and tokens.has_phone()


def test_a_record_without_a_token_is_passed_over():
	tokens = PushTokens()
	tokens.replace({"a": {"updated_at": 1}, "b": "x", "c": {"token": ""}, "d": {"token": 5}})
	assert tokens.targets() == [] and tokens.health()["devices"] == []


def test_a_replaced_token_is_not_forgotten():
	tokens = PushTokens()
	tokens.replace({"a": {**PHONE, "token": "new"}})
	tokens.forget("a", "old")
	assert tokens.targets() == [("a", "new", True)]
	tokens.forget("a", "new")
	tokens.forget("gone", "new")
	assert tokens.targets() == []


def test_health_names_devices_and_the_last_error_but_no_token():
	now = 1000.0
	tokens = PushTokens(clock=lambda: now)
	tokens.replace({"a": PHONE, "b": EMULATOR})
	assert tokens.health()["last_error"] is None
	tokens.note_error("send to tok-phone failed: " + "x" * 500)
	health = tokens.health()
	assert (health["phones"], health["emulators"], health["topics_in_use"]) == (1, 1, False)
	assert health["devices"][0] == {
		"build": "1.0-abc1234", "is_emulator": False, "notifications_allowed": True, "updated_seconds_ago": 900.0,
	}
	assert health["last_error"]["text"].startswith("send to <token> failed: ")
	assert health["last_error"]["seconds_ago"] == 0.0 and len(health["last_error"]["text"]) <= 200
	assert "tok-" not in json.dumps(health)


def test_a_record_with_no_usable_time_has_no_age():
	tokens = PushTokens()
	tokens.replace({"a": {**PHONE, "updated_at": "yesterday"}, "b": {"token": "t"}})
	assert [d["updated_seconds_ago"] for d in tokens.health()["devices"]] == [None, None]
	# A record that does not say what it is counts as a phone: better a needless push than none.
	assert tokens.has_phone()


def test_topics_are_in_use_while_only_an_emulator_is_registered():
	tokens = PushTokens()
	tokens.replace({"b": EMULATOR})
	assert tokens.health()["topics_in_use"] is True


def test_a_read_that_failed_makes_them_stale_until_the_next_one():
	tokens = PushTokens()
	assert tokens.is_stale
	tokens.replace({"a": PHONE})
	assert not tokens.is_stale
	tokens.mark_stale()
	assert tokens.is_stale and tokens.is_loaded and tokens.has_phone()
	tokens.replace({"a": PHONE})
	assert not tokens.is_stale
