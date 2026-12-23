"""The data a message's push carries, as the backend sends it to FCM."""

from __future__ import annotations

import asyncio

import pytest

from tests.test_firebase_document_upload import _make_backend


@pytest.fixture
def sent(monkeypatch):
	from server import firebase as fb_module
	messages = []
	monkeypatch.setattr(fb_module.messaging, "send", lambda msg: messages.append(msg))
	return messages


def _backend(monkeypatch, title="Usage page"):
	be = _make_backend(monkeypatch, asyncio.get_running_loop())
	be._title_provider = lambda conv_id: title
	from server import firebase as fb_module
	fb_module.db.reference.return_value.push.return_value.key = "-O1"
	return be


@pytest.mark.asyncio
async def test_question_push_names_session_title_and_format(monkeypatch, sent):
	be = _backend(monkeypatch)
	await be.write_conversation_message(
		"conv-1", "A", "question", "**Deploy?**", request_id="ab12", format="markdown",
		suggestions=["Yes", "No"], session_id="sid-1",
	)
	[msg] = sent
	assert msg.topic == "questions"
	assert msg.data == {
		"conv_id": "conv-1", "sb_message_type": "question", "message_id": "-O1", "request_id": "ab12",
		"title": "Question from A", "body": "**Deploy?**", "sender": "A", "conversation_title": "Usage page",
		"session_id": "sid-1", "format": "markdown", "suggestions": '["Yes", "No"]',
	}


@pytest.mark.asyncio
async def test_document_push_names_its_file(monkeypatch, sent):
	be = _backend(monkeypatch)
	await be.write_conversation_message(
		"conv-1", "A", "document", "The design", url="https://example.com/x", filename="design.md", session_id="sid-1",
	)
	assert sent[0].data["filename"] == "design.md" and sent[0].data["title"] == "Update from A"


@pytest.mark.asyncio
async def test_spoken_text_is_pushed(monkeypatch, sent):
	be = _backend(monkeypatch)
	await be.write_conversation_message("conv-1", "A", "question", "b", request_id="apr-1", spoken="Wants to run a command.")
	assert sent[0].data["spoken"] == "Wants to run a command."


@pytest.mark.asyncio
async def test_message_row_does_not_store_push_only_fields(monkeypatch, sent):
	from server import firebase as fb_module
	be = _backend(monkeypatch)
	await be.write_conversation_message("conv-1", "A", "question", "b", request_id="r", session_id="sid-1", spoken="s")
	payload = fb_module.db.reference.return_value.push.return_value.set.call_args[0][0]
	assert "session_id" not in payload and "spoken" not in payload


@pytest.mark.asyncio
async def test_a_backend_without_a_title_provider_still_pushes(monkeypatch, sent):
	be = _backend(monkeypatch)
	del be._title_provider
	await be.write_conversation_message("conv-1", "A", "notify", "b")
	assert "conversation_title" not in sent[0].data
