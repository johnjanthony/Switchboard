"""Who a push goes to: every device that registered, and the public topic only
while none of them is a real phone."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from firebase_admin import messaging

from server.gateway.bg_tasks import drain_bg_tasks
from server.push_tokens import PushTokens
from tests.test_firebase_document_upload import _make_backend
from tests.test_push_tokens import EMULATOR, PHONE

DATA = {"title": "t", "body": "b"}
TO_PHONE, TO_EMULATOR, TO_TOPIC = ("token", "tok-phone"), ("token", "tok-emu"), ("topic", "questions")


class Rig:
	"""The backend, what it sent as (kind, target), and the update functions it ran on token records."""

	def __init__(self, monkeypatch):
		from server import firebase as fb_module
		self.be = _make_backend(monkeypatch, asyncio.get_running_loop())
		self.be._logger = SimpleNamespace(info=AsyncMock(), surface_error=AsyncMock())
		self.db = fb_module.db
		self.messages: list = []
		self.failing: dict[str, Exception] = {}
		self.transactions: list = []
		self.stored: dict[str, object] = {}
		monkeypatch.setattr(fb_module.messaging, "send", self._send)
		self.db.reference.side_effect = self._reference

	def _send(self, msg):
		self.messages.append(msg)
		error = self.failing.get(msg.token or msg.topic)
		if error is not None:
			raise error

	def _reference(self, path):
		ref = MagicMock()
		ref.get.side_effect = lambda: self.stored.get(path)

		def transaction(update):
			self.transactions.append((path, update))
			self.stored[path] = update(self.stored.get(path))
		ref.transaction.side_effect = transaction
		return ref

	def register(self, **records):
		self.be._push_tokens.replace(records)
		self.stored["push_tokens"] = records
		self.stored.update({f"push_tokens/{device_id}/token": record["token"] for device_id, record in records.items()})

	@property
	def sent(self):
		return [("token", m.token) if m.token else ("topic", m.topic) for m in self.messages]


@pytest.fixture
async def rig(monkeypatch):
	return Rig(monkeypatch)


@pytest.mark.asyncio
async def test_a_registered_phone_gets_it_and_the_topic_does_not(rig):
	rig.register(a=PHONE)
	await rig.be._push(DATA, topic="questions")
	assert rig.sent == [TO_PHONE] and rig.messages[0].data == DATA


@pytest.mark.asyncio
async def test_every_registered_device_gets_it(rig):
	rig.register(a=PHONE, b=EMULATOR)
	await rig.be._push(DATA, topic="questions")
	assert sorted(rig.sent) == [TO_EMULATOR, TO_PHONE]


@pytest.mark.asyncio
async def test_an_emulator_alone_does_not_silence_a_phone_that_still_listens_to_the_topic(rig):
	rig.register(b=EMULATOR)
	await rig.be._push(DATA, topic="questions")
	assert rig.sent == [TO_EMULATOR, TO_TOPIC]


@pytest.mark.asyncio
async def test_with_nobody_registered_it_goes_to_the_topic(rig):
	await rig.be._push(DATA, topic="questions")
	assert rig.sent == [TO_TOPIC]


@pytest.mark.asyncio
@pytest.mark.parametrize("error", [messaging.UnregisteredError("gone"), messaging.SenderIdMismatchError("other project")])
async def test_a_dead_token_is_dropped_and_the_same_message_goes_to_the_topic(rig, error):
	rig.register(a=PHONE)
	rig.failing["tok-phone"] = error
	await rig.be._push(DATA, topic="questions")
	assert rig.sent == [TO_PHONE, TO_TOPIC] and rig.messages[1].data == DATA
	assert rig.stored["push_tokens/a/token"] == "" and rig.be._push_tokens.targets() == []
	line = rig.be._logger.info.await_args.args[0]
	assert "push_token_dropped" in line and "tok-phone" not in line


@pytest.mark.asyncio
@pytest.mark.parametrize("now_stored", ["tok-new", None])
async def test_a_token_that_changed_meanwhile_is_left_alone(rig, now_stored):
	rig.register(a=PHONE)
	rig.stored["push_tokens/a/token"] = now_stored
	rig.failing["tok-phone"] = messaging.UnregisteredError("gone")
	await rig.be._push(DATA, topic="questions")
	assert len(rig.transactions) == 1 and rig.stored["push_tokens/a/token"] == now_stored
	assert rig.sent == [TO_PHONE, TO_TOPIC]
	rig.be._logger.surface_error.assert_not_awaited()


@pytest.mark.asyncio
async def test_a_dead_token_that_cannot_be_dropped_still_sends_to_the_topic(rig):
	rig.register(a=PHONE)
	rig.failing["tok-phone"] = messaging.UnregisteredError("gone")
	rig.db.reference.side_effect = RuntimeError("database away")
	await rig.be._push(DATA, topic="questions")
	assert rig.sent == [TO_PHONE, TO_TOPIC]
	assert "database away" in rig.be._logger.surface_error.await_args.args[0]


@pytest.mark.asyncio
async def test_any_other_failure_is_raised_and_noted_and_drops_nothing(rig):
	rig.register(a=PHONE)
	rig.failing["tok-phone"] = RuntimeError("down")
	with pytest.raises(RuntimeError, match="down"):
		await rig.be._push(DATA, topic="questions")
	assert rig.sent == [TO_PHONE] and rig.transactions == []
	health = rig.be.push_health()
	assert health["phones"] == 1 and "down" in health["last_error"]["text"]


@pytest.mark.asyncio
async def test_one_device_that_fails_does_not_keep_it_from_the_other(rig):
	rig.register(a=PHONE, b=EMULATOR)
	rig.failing["tok-phone"] = RuntimeError("down")
	with pytest.raises(RuntimeError, match="down"):
		await rig.be._push(DATA, topic="questions")
	assert sorted(rig.sent) == [TO_EMULATOR, TO_PHONE]


@pytest.mark.asyncio
async def test_a_topic_that_fails_is_noted_too(rig):
	rig.failing["questions"] = RuntimeError("down")
	with pytest.raises(RuntimeError, match="down"):
		await rig.be._push(DATA, topic="questions")
	assert "down" in rig.be.push_health()["last_error"]["text"]


@pytest.mark.asyncio
async def test_the_records_are_read_before_the_first_push(rig):
	rig.register(a=PHONE)
	rig.be._push_tokens = PushTokens()
	await rig.be._push(DATA, topic="questions")
	assert rig.sent == [TO_PHONE]


@pytest.mark.asyncio
async def test_an_event_on_the_node_reads_it_again(rig, monkeypatch):
	made = []
	monkeypatch.setattr("server.firebase_supervisor.SupervisedListener", lambda **kw: made.append(kw) or MagicMock())
	await rig.be.start_push_token_listener()
	assert (made[0]["name"], made[0]["path"]) == ("push_tokens", "push_tokens")
	rig.stored["push_tokens"] = {"a": PHONE}
	made[0]["callback"](SimpleNamespace(path="/a", data=PHONE))
	await asyncio.sleep(0)
	await drain_bg_tasks()
	assert rig.be._push_tokens.targets() == [("a", "tok-phone")]


@pytest.mark.asyncio
async def test_a_read_that_fails_is_logged_and_keeps_what_was_known(rig, monkeypatch):
	made = []
	monkeypatch.setattr("server.firebase_supervisor.SupervisedListener", lambda **kw: made.append(kw) or MagicMock())
	await rig.be.start_push_token_listener()
	rig.register(a=PHONE)
	rig.db.reference.side_effect = RuntimeError("database away")
	made[0]["callback"](SimpleNamespace(path="/", data=None))
	await asyncio.sleep(0)
	await drain_bg_tasks()
	assert rig.be._push_tokens.targets() == [("a", "tok-phone")]
	assert "database away" in rig.be._logger.surface_error.await_args.args[0]


@pytest.mark.asyncio
async def test_each_kind_of_push_goes_to_the_phone(rig):
	rig.register(a=PHONE)
	rig.be.write_admin_notification = AsyncMock()
	await rig.be._send_fcm("conv-1", "question", "A", "Deploy?", {"conv_id": "conv-1"})
	await rig.be._send_question_dismissal("conv-1", "-O1")
	await rig.be.send_text("Cannot resume.")
	await rig.be.send_pr_push("rpdmx #8", "a1")
	assert rig.sent == [TO_PHONE] * 4
	assert [m.android.priority for m in rig.messages] == ["high", "normal", "high", "high"]
	assert [m.data["sb_message_type"] for m in rig.messages[1:]] == ["dismiss", "notify", "pr"]
