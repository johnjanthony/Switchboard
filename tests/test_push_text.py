"""What a push carries: enough of the message for the phone to build its
notification without a database read, inside FCM's payload limit."""

from __future__ import annotations

import json

from server.push_text import MAX_DATA_BYTES, push_data

BASE = {"conv_id": "conv-1", "sb_message_type": "question", "message_id": "-O1", "request_id": "ab12"}
HAN = chr(0x6F22)


def size(data):
	return sum(len(k.encode()) + len(v.encode()) for k, v in data.items())


def test_short_message_is_whole_and_not_marked_cut():
	data = push_data(BASE, title="Question from A", body="Deploy?", sender="A", session_id="sid-1", suggestions=["Yes", "No"])
	assert data["body"] == "Deploy?" and "cut" not in data
	assert data["sender"] == "A" and data["session_id"] == "sid-1" and data["suggestions"] == '["Yes", "No"]'
	assert data["title"] == "Question from A" and data["format"] == "plain"
	assert data["conv_id"] == "conv-1" and data["request_id"] == "ab12"


def test_long_message_is_cut_at_1000_characters_and_says_so():
	data = push_data(BASE, title="t", body="x" * 1001, sender="A")
	assert len(data["body"]) == 1000 and data["cut"] == "1"


def test_message_of_exactly_1000_characters_is_whole():
	data = push_data(BASE, title="t", body="x" * 1000, sender="A")
	assert len(data["body"]) == 1000 and "cut" not in data


def test_multibyte_text_with_suggestions_fits():
	data = push_data(BASE, title="t", body=HAN * 1000, sender="A", suggestions=[HAN * 80] * 5, spoken=HAN * 600)
	assert size(data) <= MAX_DATA_BYTES and data["cut"] == "1"
	assert data["body"] and set(data["body"]) == {HAN}  # no broken character
	assert data["spoken"] == HAN * 600  # it ends with what was not read


def test_suggestions_give_way_before_the_message_does():
	data = push_data(BASE, title="t", body="x" * 1000, sender="A", suggestions=["y" * 1500, "z" * 1500])
	assert "suggestions" not in data and len(data["body"]) == 1000 and "cut" not in data


def test_suggestions_are_sent_as_they_are_written():
	data = push_data(BASE, title="t", body="b", sender="A", suggestions=[HAN])
	assert json.loads(data["suggestions"]) == [HAN] and HAN in data["suggestions"]


def test_a_very_long_conversation_title_does_not_crowd_out_the_message():
	data = push_data(BASE, title="t", body="x" * 900, sender="A", conversation_title="T" * 5000)
	assert len(data["body"]) == 900 and len(data["conversation_title"]) == 120


def test_a_conversation_not_named_yet_is_called_by_its_folder():
	"""The car reads the title aloud, and a new conversation's is "sender · path"."""
	def title(conversation_title, sender="Claude Win"):
		return push_data(BASE, title="t", body="b", sender=sender, conversation_title=conversation_title).get("conversation_title")
	assert title("Claude Win · C:\\Work\\Switchboard") == "Switchboard"
	assert title("Claude WSL · /home/x/work/cerebro/", sender="Claude WSL") == "cerebro"
	assert title("Claude Win · ") is None
	assert title("Fix undo · part 2") == "Fix undo · part 2"


def test_a_lone_surrogate_does_not_stop_the_push():
	data = push_data(BASE, title="t", body="a" + chr(0xD83D) + "b", sender="A")
	assert data["body"] == "a?b"


def test_absent_fields_are_left_out():
	data = push_data(BASE, title="t", body="b", sender="A")
	assert not {"conversation_title", "session_id", "suggestions", "filename", "spoken"} & set(data)
