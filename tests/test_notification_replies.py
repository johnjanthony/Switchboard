"""John's replies to notifications: which one agent each reaches, in what
words, and the receipt it leaves."""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone

import pytest

from server.approvals import ApprovalRegistry
from server.gateway.dispatch import dispatch_message_commands
from server.held_replies import HeldReplies
from server.registry import ConversationMember
from server.session_registry import SessionRegistry
from tests.conftest import make_active_conversation, make_registry_with_loopback
from tests.test_fakedb import fakedb
from tests.test_held_replies import FakeStore
from tests.test_hydration import make_logger

NOTE = "Dictated in the car. More may follow."


class _Backend(FakeStore):
	def __init__(self) -> None:
		super().__init__()
		self.rows: list[tuple] = []
		self.receipts: dict[str, str] = {}
		self.cancelled: list[str] = []
		self.removed: list[str] = []
		self.stored = {"conv-1"}
		self.receipt_failures = 0
		self.handler = None
		self.offers: dict[str, list[str]] = {}
		self.offer_reads = 0
		self.during_offer_read = lambda: None

	async def start_message_command_listener(self, handler):
		self.handler = handler

	async def write_conversation_message(self, conv_id, sender, kind=None, text=None, **kwargs):
		self.rows.append((conv_id, sender, kind, text, kwargs))
		return conv_id, f"m{len(self.rows)}"

	async def set_conversation_last_activity(self, *_args):
		pass

	async def get_conversation_meta(self, conv_id):
		return {"state": "ended"} if conv_id in self.stored else None

	async def mark_question_cancelled(self, _conv_id, request_id):
		self.cancelled.append(request_id)

	async def remove_pending_question_record(self, _conv_id, request_id):
		self.removed.append(request_id)

	async def add_pending_question_record(self, *_args, **_kwargs):
		pass

	async def delete_response_slot(self, _slot):
		pass

	async def reply_result_exists(self, command_id):
		return command_id in self.receipts

	async def get_message_suggestions(self, _conv_id, message_id):
		self.offer_reads += 1
		self.during_offer_read()
		return self.offers.get(message_id, [])

	async def write_reply_result(self, command_id, state):
		if self.receipt_failures:
			self.receipt_failures -= 1
			raise RuntimeError("firebase down")
		self.receipts[command_id] = state

	async def send_text(self, _text):
		pass

	def john_rows(self):
		return [(conv, text, kwargs) for conv, sender, _kind, text, kwargs in self.rows if sender == "John"]


class _Supervisor:
	def record_success(self): pass
	async def record_crash(self, exc): raise exc


class World:
	def __init__(self):
		self.registry = make_registry_with_loopback()
		self.sessions = SessionRegistry()
		self.registry.sessions = self.sessions
		self.backend = _Backend()
		self.logger = make_logger()
		self.held = HeldReplies(self.backend, self.logger)
		self.approvals = ApprovalRegistry(self.registry, self.sessions, self.backend, self.logger)
		self.conv = make_active_conversation("conv-1", "sid-1", "A")
		self.registry.conversations["conv-1"] = self.conv
		self._run("sid-1")

		self.silent: set[str] = set()

	def _run(self, sid):
		self.sessions.record_session_start(sid, cwd="C:/Work/X")
		self.registry.bind_session(sid, "conv-1")

	async def _polls(self):
		"""The 2 s inbox poll of every session that has not gone silent."""
		while True:
			for rec in list(self.sessions._records.values()):
				if rec.cli_session_id not in self.silent:
					self.sessions.note_poll(rec.cli_session_id)
			await asyncio.sleep(0.001)

	def join(self, sid, sender):
		self.conv.members_active[sid] = ConversationMember(
			cli_session_id=sid, sender=sender, cwd="C:/Work/X", surface="windows", joined_at=0.0,
		)
		self._run(sid)

	def end(self, sid, reason):
		self.sessions.record_session_end(sid, reason=reason, ended_at=datetime.now(timezone.utc).isoformat())
		self.silent.add(sid)

	def ask(self, sid="sid-1", sender="A", request_id="ab12"):
		return self.registry.add("conv-1", sid, sender, request_id, msg_id="q1", question="Which limit?")

	async def listen(self):
		await dispatch_message_commands(
			self.registry, self.backend, self.logger, _Supervisor(), session_registry=self.sessions,
			approvals=self.approvals, held=self.held,
		)

	async def send(self, *commands):
		"""Commands reach the handler as the listener spawns them: together, in key order."""
		if self.backend.handler is None:
			await self.listen()
		polls = asyncio.create_task(self._polls())
		await asyncio.gather(*(self.backend.handler(cmd, command_id=key) for key, cmd in commands))
		polls.cancel()
		for _ in range(10):
			await asyncio.sleep(0)


def reply(text, *, type="notify", request_id=None, session_id="sid-1", sender="A", note=None, ago=0, conversation_id="conv-1"):
	to = {"message_id": "-O1", "type": type, "sender": sender}
	if request_id:
		to["request_id"] = request_id
	if session_id:
		to["session_id"] = session_id
	cmd = {
		"conversation_id": conversation_id, "text": text, "via": "notification", "reply_to": to,
		"issued_at": (datetime.now(timezone.utc) - timedelta(seconds=ago)).isoformat(),
	}
	if note:
		cmd["note"] = note
	return cmd


@pytest.fixture
def w(monkeypatch):
	import server.notification_replies as module
	monkeypatch.setattr(module, "LIFE_WAIT_SECONDS", 0.05, raising=False)
	monkeypatch.setattr(module, "LIFE_LOOK_SECONDS", 0.001, raising=False)
	return World()


# -- a question ---------------------------------------------------------------

@pytest.mark.asyncio
async def test_a_reply_to_an_open_question_answers_it(w):
	future = w.ask()
	await w.send(("-R1", reply("The weekly one", type="question", request_id="ab12", note=NOTE)))
	assert future.result() == f"[{NOTE}] The weekly one"
	assert w.backend.receipts == {"-R1": "delivered"}
	[(conv, text, kwargs)] = w.backend.john_rows()
	assert (conv, text, kwargs["attached_to_msg_id"]) == ("conv-1", "The weekly one", "q1")


@pytest.mark.asyncio
async def test_two_parts_of_one_answer_in_one_snapshot(w):
	future = w.ask()
	await w.send(
		("-R1", reply("The weekly one first.", type="question", request_id="ab12", note=NOTE)),
		("-R2", reply("And explain the switches.", type="question", request_id="ab12", note=NOTE)),
	)
	assert future.result() == f"[{NOTE}] The weekly one first."
	assert w.sessions.pop_notices("sid-1") == [f"John (from phone): [{NOTE}] And explain the switches."]
	assert w.backend.receipts == {"-R1": "delivered", "-R2": "delivered"}
	assert [text for _, text, _ in w.backend.john_rows()] == ["The weekly one first.", "And explain the switches."]


@pytest.mark.asyncio
async def test_a_session_that_never_polls_but_waits_on_its_question_gets_the_answer(w):
	future = w.ask()
	w.silent.add("sid-1")
	w.sessions.get("sid-1").state = "lost"
	await w.send(("-R1", reply("yes", type="question", request_id="ab12")))
	assert future.result() == "yes" and w.backend.receipts["-R1"] == "delivered"


@pytest.mark.asyncio
async def test_an_answer_for_a_session_that_is_gone_is_held_and_closes_the_question(w):
	w.registry.add_parked("conv-1", "sid-1", sender="A", request_id="ab12", msg_id="q1", question="Which limit?", started_at=datetime.now(timezone.utc))
	w.end("sid-1", "exit")
	await w.send(("-R1", reply("The weekly one", type="question", request_id="ab12", note=NOTE)))
	assert w.backend.receipts["-R1"] == "held"
	assert w.registry.find_by_request_id("conv-1", "ab12") is None and w.backend.removed == ["ab12"]
	[text] = await w.held.take("sid-1")
	assert text.endswith(f": John answered your earlier question 'Which limit?': [{NOTE}] The weekly one")
	assert w.backend.john_rows()[0][2]["attached_to_msg_id"] == "q1"


@pytest.mark.asyncio
async def test_an_answer_reaches_the_agent_relaunched_under_its_name(w):
	w.registry.add_parked("conv-1", "sid-1", sender="A", request_id="ab12", msg_id="q1", question="Which limit?", started_at=datetime.now(timezone.utc))
	w.end("sid-1", "exit")
	w.conv.members_active["sid-1"].alive = False
	await asyncio.sleep(0.02)
	w.join("sid-2", "A 2")  # a join counts dormant members, so the name gains a number
	await w.send(("-R1", reply("The weekly one", type="question", request_id="ab12")))
	assert w.backend.receipts["-R1"] == "delivered"
	assert w.sessions.pop_notices("sid-2") == ["John answered your earlier question 'Which limit?': The weekly one"]
	assert w.registry.find_by_request_id("conv-1", "ab12") is None


def _held_questions(w, tmp_path):
	"""HeldQuestions over the real ask_human, for a question of the session sid-1."""
	from server.config import Config
	from server.gateway import build_tool_handlers
	from server.held_questions import HeldQuestions, held_request_id
	from server.logging_jsonl import JsonlLogger
	config = Config(host="127.0.0.1", port=9876, timeout_seconds=60, log_path=str(tmp_path / "log.jsonl"))
	w.logger = JsonlLogger(config.log_path)
	handlers = build_tool_handlers(config, w.registry, w.backend, w.logger, session_registry=w.sessions)
	questions = HeldQuestions(handlers.ask_human, w.registry, w.sessions, w.backend, w.logger)
	w.registry.held_questions = questions

	def ask():
		return questions.wait_for("sid-1", "toolu_1-0", question="Which limit?", suggestions=None, cwd="C:/Work/X")

	return ask, held_request_id("sid-1", "toolu_1-0")


async def _soon(condition):
	for _ in range(400):
		if condition():
			return
		await asyncio.sleep(0.005)
	raise AssertionError("condition never came true")


def _cards(w):
	return [row for row in w.backend.rows if row[2] == "question"]


@pytest.mark.asyncio
@pytest.mark.parametrize("relaunched", [False, True])
async def test_the_next_request_of_a_parked_question_gets_the_answer_given_while_its_agent_was_gone(w, tmp_path, relaunched):
	ask, request_id = _held_questions(w, tmp_path)
	w.registry.add_parked("conv-1", "sid-1", sender="A", request_id=request_id, msg_id="q1", question="Which limit?", started_at=datetime.now(timezone.utc))
	w.silent.add("sid-1")
	if relaunched:
		w.join("sid-2", "A")
	await w.send(("-R1", reply("The weekly one", type="question", request_id=request_id, note=NOTE)))
	assert w.backend.receipts == {"-R1": "delivered" if relaunched else "held"}
	assert await asyncio.wait_for(ask(), 3) == f"[{NOTE}] The weekly one"
	assert _cards(w) == []
	assert w.sessions.pop_notices("sid-1") == []


@pytest.mark.asyncio
@pytest.mark.parametrize("relaunched", [False, True])
async def test_an_answer_held_for_an_absent_agent_is_not_queued_as_a_notice_as_well(w, tmp_path, relaunched):
	ask, request_id = _held_questions(w, tmp_path)
	w.sessions.note_poll("sid-1")
	outcome = ask()
	await _soon(lambda: _cards(w) and w.registry.live_blocking_pending("conv-1", "sid-1") is not None)
	w.silent.add("sid-1")
	if relaunched:
		w.join("sid-2", "A")
	await w.send(("-R1", reply("The weekly one", type="question", request_id=request_id)))
	assert await asyncio.wait_for(outcome, 3) == "The weekly one"
	told = "John answered your earlier question 'Which limit?': The weekly one"
	assert w.sessions.get("sid-1").pending_notices == []
	if relaunched:
		assert w.sessions.pop_notices("sid-2") == [told]
	else:
		[held] = await w.held.take("sid-1")
		assert held.endswith(told)
	assert await ask() == "The weekly one"
	assert len(_cards(w)) == 1


@pytest.mark.asyncio
async def test_a_question_adopted_while_its_answer_is_being_held_is_still_answered(w, tmp_path):
	"""The request comes back during the Firebase write of the held reply."""
	ask, request_id = _held_questions(w, tmp_path)
	w.registry.add_parked("conv-1", "sid-1", sender="A", request_id=request_id, msg_id="q1", question="Which limit?", started_at=datetime.now(timezone.utc))
	w.silent.add("sid-1")
	outcomes, write = [], w.backend.write_held_reply

	async def adopted_meanwhile(*args):
		outcomes.append(ask())
		await _soon(lambda: w.registry.live_blocking_pending("conv-1", "sid-1") is not None)
		await write(*args)

	w.backend.write_held_reply = adopted_meanwhile
	await w.send(("-R1", reply("The weekly one", type="question", request_id=request_id)))
	assert await asyncio.wait_for(outcomes[0], 3) == "The weekly one"
	assert _cards(w) == []
	assert w.sessions.pop_notices("sid-1") == []


@pytest.mark.asyncio
async def test_a_question_stays_open_when_the_answer_cannot_be_held(w):
	w.registry.add_parked("conv-1", "sid-1", sender="A", request_id="ab12", msg_id="q1", question="Q", started_at=datetime.now(timezone.utc))
	w.end("sid-1", "exit")
	w.backend.down = True
	await w.send(("-R1", reply("x", type="question", request_id="ab12")))
	assert w.backend.receipts["-R1"] == "failed"
	assert w.registry.find_by_request_id("conv-1", "ab12") is not None


# -- a message ----------------------------------------------------------------

@pytest.mark.asyncio
async def test_reply_goes_to_one_agent_and_leaves_the_others_questions_open(w):
	w.join("sid-b", "B")
	w.ask("sid-b", "B", "b-ask")
	await w.send(("-R1", reply("Nice", note=NOTE)))
	assert w.sessions.pop_notices("sid-1") == [f"John (from phone): [{NOTE}] Nice"]
	assert w.sessions.pop_notices("sid-b") == []
	assert w.registry.live_blocking_pending("conv-1", "sid-b") is not None
	assert w.conv.messages == []  # what is in here is handed to every agent
	[(_, text, kwargs)] = w.backend.john_rows()
	assert text == "Nice" and kwargs["command_id"] == "-R1" and kwargs["suppress_push"] is True


@pytest.mark.asyncio
async def test_a_reply_to_an_agent_waiting_on_a_question_reaches_it_at_once(w):
	future = w.ask()
	await w.send(("-R1", reply("About the design: shorter", type="document")))
	assert future.result() == (
		"[John sent this instead of answering your open question, which is now closed. "
		"Ask it again if you still need the answer.] About the design: shorter"
	)
	assert w.backend.cancelled == ["ab12"] and w.backend.receipts["-R1"] == "delivered"


@pytest.mark.asyncio
async def test_a_reply_to_an_agent_with_a_parked_question_of_the_bridge_says_that_it_closed(w):
	w.registry.add_parked("conv-1", "sid-1", "A", "q-0123456789ab", msg_id="m1", question="Ship it?")
	await w.send(("-R1", reply("About the design: shorter", type="document")))
	assert w.sessions.pop_notices("sid-1") == [
		"[John sent this instead of answering your open question, which is now closed. "
		"Ask it again if you still need the answer.] About the design: shorter"
	]
	assert w.backend.cancelled == ["q-0123456789ab"] and w.backend.receipts["-R1"] == "delivered"


@pytest.mark.asyncio
@pytest.mark.parametrize("words", ["Merge it", "merge it.", "  Merge   it ", "yes push and pull", "\U0001f44d"])
async def test_an_offer_that_a_question_has_overtaken_is_not_delivered(w, words):
	w.backend.offers["-O1"] = ["Merge it", "Yes, push and pull", "\U0001f44d"]
	future = w.ask()
	await w.send(("-R1", reply(words)))
	assert not future.done() and w.backend.cancelled == []
	assert w.backend.receipts == {"-R1": "overtaken"} and w.backend.john_rows() == []
	assert w.sessions.pop_notices("sid-1") == []


@pytest.mark.asyncio
async def test_nor_when_the_question_is_parked(w):
	w.backend.offers["-O1"] = ["Merge it"]
	w.registry.add_parked("conv-1", "sid-1", "A", "q-0123456789ab", msg_id="m1", question="Ship it?")
	await w.send(("-R1", reply("Merge it")))
	assert w.backend.cancelled == [] and w.backend.receipts == {"-R1": "overtaken"}


@pytest.mark.asyncio
@pytest.mark.parametrize("words, kind, offers", [
	("Not yet, first the tests", "notify", ["Merge it"]),
	("Merge it", "notify", []),
	("Merge it", "document", ["Merge it"]),
	("?", "notify", ["\U0001f44d"]),
])
async def test_any_other_reply_still_closes_the_question(w, words, kind, offers):
	w.backend.offers["-O1"] = offers
	future = w.ask()
	await w.send(("-R1", reply(words, type=kind)))
	assert future.result().startswith("[John sent this instead") and w.backend.receipts == {"-R1": "delivered"}


@pytest.mark.asyncio
@pytest.mark.parametrize("words", ["Merge it", "Not yet"])
async def test_a_question_that_ends_while_the_offer_is_looked_up_holds_nothing_up(w, words):
	w.backend.offers["-O1"] = ["Merge it"]
	w.ask()
	w.backend.during_offer_read = lambda: w.registry.resolve("conv-1", "ab12", "The weekly one")
	await w.send(("-R1", reply(words)))
	assert w.sessions.pop_notices("sid-1") == [f"John (from phone): {words}"]
	assert w.backend.receipts == {"-R1": "delivered"} and w.backend.cancelled == []


@pytest.mark.asyncio
@pytest.mark.parametrize("words", ["Merge it", "Not yet"])
@pytest.mark.parametrize("names_session", [True, False])
@pytest.mark.parametrize("question_ends_too", [True, False])
async def test_a_session_that_ends_while_the_offer_is_looked_up_is_one_that_is_gone(w, words, names_session, question_ends_too):
	w.backend.offers["-O1"] = ["Merge it"]
	w.ask()

	def ends():
		if question_ends_too:
			w.registry.resolve("conv-1", "ab12", "x")
			w.registry.unbind_session("sid-1")
		w.end("sid-1", "exit")
	w.backend.during_offer_read = ends
	await w.send(("-R1", reply(words, session_id="sid-1" if names_session else None)))
	assert w.backend.offer_reads == 1 and w.sessions.pop_notices("sid-1") == []
	assert w.backend.receipts == {"-R1": "held" if names_session else "failed"}
	held = await w.held.take("sid-1")
	assert len(held) == names_session and all(words in notice for notice in held)


@pytest.mark.asyncio
@pytest.mark.parametrize("asks_in_background", [False, True])
async def test_an_offer_reaches_an_agent_that_waits_on_nothing_and_costs_no_read(w, asks_in_background):
	w.backend.offers["-O1"] = ["Merge it"]
	if asks_in_background:
		w.registry.add_background("conv-1", "sid-1", "A", "bg-1", msg_id="q2", question="Later?")
	await w.send(("-R1", reply("Merge it")))
	assert w.sessions.pop_notices("sid-1") == ["John (from phone): Merge it"]
	assert w.backend.receipts == {"-R1": "delivered"} and w.backend.offer_reads == 0
	assert (w.registry.find_by_request_id("conv-1", "bg-1") is not None) == asks_in_background


@pytest.mark.asyncio
@pytest.mark.parametrize("message_id, row, found", [
	("-O1", {"type": "notify", "suggestions": ["Merge it", "Leave it"]}, ["Merge it", "Leave it"]),
	("-O1", None, []),
	("-O1", {"type": "notify"}, []),
	("-O1", {"suggestions": "Merge it"}, []),
	("-O1", {"suggestions": ["Merge it", 5]}, ["Merge it"]),
	("no.such.key", None, []),
])
async def test_the_offers_of_a_message_as_the_database_has_them(monkeypatch, message_id, row, found):
	from server import firebase
	fakedb.load(None)
	monkeypatch.setattr(firebase, "db", fakedb)
	if row is not None:
		fakedb.reference(f"messages/conv-1/{message_id}").set(row)
	backend = firebase.FirebaseBackend.__new__(firebase.FirebaseBackend)
	assert await backend.get_message_suggestions("conv-1", message_id) == found


@pytest.mark.asyncio
async def test_reply_after_a_handoff_reaches_the_successor(w):
	w.end("sid-1", "clear")
	del w.conv.members_active["sid-1"]
	w.join("sid-new", "A")
	await w.send(("-R1", reply("Go on")))
	assert w.sessions.pop_notices("sid-new") == ["John (from phone): Go on"]
	assert w.backend.receipts["-R1"] == "delivered" and w.backend.node == {}


@pytest.mark.asyncio
async def test_a_reply_to_a_session_that_is_gone_is_held(w):
	w.end("sid-1", "exit")
	w.join("sid-b", "B")
	await w.send(("-R1", reply("Later then", ago=600)))
	assert w.backend.receipts["-R1"] == "held"
	assert w.sessions.pop_notices("sid-b") == []
	[text] = await w.held.take("sid-1")
	assert text.startswith("John (said ") and text.endswith("held until you ran again): Later then")
	assert w.backend.john_rows()[0][1] == "Later then"


@pytest.mark.asyncio
async def test_a_reply_without_a_session_that_finds_nobody_fails(w):
	w.end("sid-1", "exit")
	await w.send(("-R1", reply("x", session_id=None)))
	assert w.backend.receipts["-R1"] == "failed" and w.backend.john_rows() == []


@pytest.mark.asyncio
async def test_an_ended_conversation_still_shows_the_words(w):
	w.end("sid-1", "exit")
	del w.registry.conversations["conv-1"]   # ended, and the service restarted since
	await w.send(("-R1", reply("x")), ("-R2", reply("y", conversation_id="conv-pruned")))
	assert [conv for conv, _, _ in w.backend.john_rows()] == ["conv-1"]
	assert w.backend.receipts == {"-R1": "held", "-R2": "held"}


@pytest.mark.asyncio
async def test_a_failed_history_row_does_not_undo_the_delivery(w):
	async def refuse(*_args, **_kwargs):
		raise RuntimeError("firebase down")
	w.backend.write_conversation_message = refuse
	await w.send(("-R1", reply("x")))
	assert w.backend.receipts["-R1"] == "delivered"


@pytest.mark.asyncio
@pytest.mark.parametrize("ago, said", [(60, False), (300, True)])
async def test_a_late_reply_says_when_it_was_spoken(w, ago, said):
	cmd = reply("x", note="Dictated in the car.", ago=ago)
	await w.send(("-R1", cmd))
	at = datetime.fromisoformat(cmd["issued_at"]).strftime("%H:%M")
	note = f"Dictated in the car. Said at {at} UTC." if said else "Dictated in the car."
	assert w.sessions.pop_notices("sid-1") == [f"John (from phone): [{note}] x"]


# -- a permission request -----------------------------------------------------

async def _approval(w):
	approval = await w.approvals.open(cli_session_id="sid-1", agent_id=None, tool="Bash", tool_input={"command": "ls"}, cwd="C:/Work/X")
	w.backend.rows.clear()
	return approval, approval.card_id


@pytest.mark.asyncio
async def test_a_permission_reply_carries_no_note(w):
	approval, card = await _approval(w)
	await w.send(("-R1", reply("Allow", type="question", request_id=card, note=NOTE, ago=600)))
	assert approval.future.result().decision == {"behavior": "allow"}
	assert w.backend.receipts["-R1"] == "delivered"


@pytest.mark.asyncio
async def test_a_late_yes_never_becomes_a_message(w):
	from server.approvals import Outcome
	approval, card = await _approval(w)
	await w.approvals.close(approval, Outcome("released", reason="terminal"))
	other, _ = await _approval(w)
	await w.send(("-R1", reply("Allow", type="question", request_id=card)), ("-R2", reply("Allow", type="question", request_id="apr-unknown")))
	assert w.backend.receipts == {"-R1": "ended", "-R2": "ended"}
	assert w.sessions.pop_notices("sid-1") == [] and w.backend.node == {} and w.backend.john_rows() == []
	assert not other.future.done()


@pytest.mark.asyncio
@pytest.mark.parametrize("word", ["Okay", "OK", "ok.", "O.K."])
async def test_an_okay_does_not_allow_and_leaves_the_request_open(w, word):
	"""Android Auto puts an "Okay" button of its own under a request it reads out."""
	approval, card = await _approval(w)
	await w.send(("-R1", reply(word, type="question", request_id=card)))
	assert w.backend.receipts["-R1"] == "unclear" and not approval.future.done()
	assert w.backend.john_rows() == []
	await w.send(("-R2", reply("Allow", type="question", request_id=card)), ("-R3", reply(word, type="question", request_id=card)))
	assert approval.future.result().decision == {"behavior": "allow"}
	assert (w.backend.receipts["-R2"], w.backend.receipts["-R3"]) == ("delivered", "answered")


@pytest.mark.asyncio
async def test_an_okay_to_a_request_that_is_over_says_it_is_over(w):
	await w.send(("-R1", reply("Okay", type="question", request_id="apr-unknown")))
	assert w.backend.receipts["-R1"] == "ended"


# -- receipts -----------------------------------------------------------------

@pytest.mark.asyncio
async def test_a_rewritten_command_is_not_delivered_twice(w):
	w.backend.receipts["-R1"] = "held"
	await w.send(("-R1", reply("x")))
	assert w.sessions.pop_notices("sid-1") == [] and w.backend.receipts == {"-R1": "held"}


@pytest.mark.asyncio
async def test_a_failure_writes_a_failed_receipt_and_does_not_raise(w):
	w.end("sid-1", "exit")
	w.backend.down = True
	await w.send(("-R1", reply("x")))
	assert w.backend.receipts["-R1"] == "failed"
	assert "firebase down" in w.logger.surface_error.await_args_list[0].args[0]


@pytest.mark.asyncio
@pytest.mark.parametrize("broken", [{"text": "  "}, {"text": None}, {"conversation_id": 5}, {"reply_to": "x"}])
async def test_a_malformed_reply_fails_rather_than_leaving_the_phone_waiting(w, broken):
	await w.send(("-R1", {**reply("x"), **broken}))
	assert w.backend.receipts["-R1"] == "failed"


@pytest.mark.asyncio
async def test_a_receipt_firebase_refuses_is_written_again_and_not_the_reply(w, monkeypatch):
	import server.notification_replies as module
	monkeypatch.setattr(module, "RETRY_SECONDS", (0, 0, 0))
	w.backend.receipt_failures = 2
	await w.send(("-R1", reply("x")))
	assert w.backend.receipts["-R1"] == "delivered"
	assert w.sessions.pop_notices("sid-1") == ["John (from phone): x"]


@pytest.mark.asyncio
async def test_a_message_typed_in_the_app_still_goes_to_the_room(w):
	w.join("sid-b", "B")
	cmd = reply("hello")
	del cmd["via"]
	await w.send(("-M1", cmd))
	assert w.sessions.pop_notices("sid-1") == w.sessions.pop_notices("sid-b") == ["John (from phone): hello"]
	assert w.backend.receipts == {}


@pytest.mark.asyncio
async def test_the_sweep_drops_receipts_after_48_hours():
	from server.gateway.dispatch import _prune_reply_results_once
	now = datetime(2026, 12, 23, 12, 0, tzinfo=timezone.utc)
	entries = {
		"old": {"state": "held", "at": (now - timedelta(hours=49)).isoformat()},
		"new": {"state": "held", "at": (now - timedelta(hours=47)).isoformat()},
		"odd": "x",
	}

	class _Results:
		async def list_reply_results(self): return entries
		async def delete_reply_results(self, ids): self.deleted = ids
	backend = _Results()
	await _prune_reply_results_once(backend, now_ts=now.timestamp())
	assert backend.deleted == ["old", "odd"]


# -- is the agent there? ------------------------------------------------------

@pytest.mark.asyncio
async def test_a_session_that_died_without_a_word_is_not_there(w):
	"""A crash or a reboot leaves the roster saying "idle" for a while."""
	w.silent.add("sid-1")
	assert w.sessions.get("sid-1").state != "lost"
	await w.send(("-R1", reply("Later then")))
	assert w.backend.receipts["-R1"] == "held" and w.sessions.pop_notices("sid-1") == []
	assert len(await w.held.take("sid-1")) == 1


@pytest.mark.asyncio
async def test_a_poll_from_before_the_reply_does_not_count(w):
	w.sessions.note_poll("sid-1")
	w.silent.add("sid-1")
	await w.send(("-R1", reply("Later then")))
	assert w.backend.receipts["-R1"] == "held"


@pytest.mark.asyncio
async def test_a_question_whose_session_stopped_polling_is_not_answered_into_the_void(w):
	w.sessions.note_poll("sid-1")
	w.ask()
	w.silent.add("sid-1")
	await w.send(("-R1", reply("yes", type="question", request_id="ab12")))
	assert w.backend.receipts["-R1"] == "held"
	[text] = await w.held.take("sid-1")
	assert text.endswith("John answered your earlier question 'Which limit?': yes")


@pytest.mark.asyncio
async def test_a_message_reaches_the_agent_relaunched_after_its_sender_died(w):
	w.sessions.note_poll("sid-1")
	w.silent.add("sid-1")
	w.conv.members_active["sid-1"].alive = False
	await asyncio.sleep(0.02)
	w.join("sid-2", "A 2")
	await w.send(("-R1", reply("Go on")))
	assert w.sessions.pop_notices("sid-2") == ["John (from phone): Go on"]
	assert w.backend.receipts["-R1"] == "delivered"


@pytest.mark.asyncio
async def test_a_second_agent_of_the_same_name_from_before_is_not_mistaken_for_it(w):
	w.join("sid-2", "A 2")
	await asyncio.sleep(0.02)
	w.sessions.note_poll("sid-1")
	w.silent.add("sid-1")
	w.conv.members_active["sid-1"].alive = False
	await w.send(("-R1", reply("Go on")))
	assert w.sessions.pop_notices("sid-2") == [] and w.backend.receipts["-R1"] == "held"


@pytest.mark.asyncio
async def test_two_relaunched_agents_are_one_too_many_to_guess(w):
	w.sessions.note_poll("sid-1")
	w.silent.add("sid-1")
	w.conv.members_active["sid-1"].alive = False
	await asyncio.sleep(0.02)
	w.join("sid-2", "A 2")
	w.join("sid-3", "A 3")
	await w.send(("-R1", reply("Go on")))
	assert w.backend.receipts["-R1"] == "held"


@pytest.mark.asyncio
async def test_what_he_adds_to_his_own_permission_answer_is_told_apart(w):
	approval, card = await _approval(w)
	await w.send(
		("-R1", reply("Allow", type="question", request_id=card)), ("-R2", reply("but only this once", type="question", request_id=card)),
	)
	assert approval.future.result().decision == {"behavior": "allow"}
	assert w.backend.receipts == {"-R1": "delivered", "-R2": "answered"}
	assert w.sessions.pop_notices("sid-1") == []


@pytest.mark.asyncio
async def test_a_receipt_is_tried_for_as_long_as_it_takes(w, monkeypatch):
	import server.notification_replies as module
	monkeypatch.setattr(module, "RETRY_SECONDS", (0, 0))
	w.backend.receipt_failures = 9
	await w.send(("-R1", reply("x")))
	assert w.backend.receipts["-R1"] == "delivered"
	assert w.sessions.pop_notices("sid-1") == ["John (from phone): x"]


# -- a session that has no conversation ------------------------------------------

@pytest.fixture
def lone(w):
	"""A session at the desk that no conversation knows."""
	w.sessions.record_session_start("sid-9", cwd="C:/Work/Y")
	return w


@pytest.mark.asyncio
@pytest.mark.parametrize("conversation_id", ["", None])
async def test_a_reply_reaches_a_session_without_a_conversation(lone, conversation_id):
	await lone.send(("-R1", reply("Yes, push both", type="last", session_id="sid-9", conversation_id=conversation_id)))
	assert lone.sessions.pop_notices("sid-9") == ["John (from phone): Yes, push both"]
	assert lone.sessions.pop_notices("sid-1") == []
	assert lone.backend.receipts == {"-R1": "delivered"} and lone.backend.john_rows() == []


@pytest.mark.asyncio
async def test_a_reply_waits_for_a_session_without_a_conversation_that_is_not_running(lone):
	lone.end("sid-9", "logout")
	await lone.send(("-R1", reply("Yes, push both", type="last", session_id="sid-9", conversation_id="")))
	assert lone.backend.receipts == {"-R1": "held"} and lone.backend.john_rows() == []
	assert "Yes, push both" in str(await lone.held.take("sid-9"))


@pytest.mark.asyncio
async def test_replies_to_a_session_without_a_conversation_keep_their_order(lone):
	order = []
	real = lone.sessions.queue_notice

	def queue(sid, text):
		order.append((sid, text.removeprefix("John (from phone): ")))
		return real(sid, text)
	lone.sessions.queue_notice = queue
	lone.sessions.record_session_start("sid-8", cwd="C:/Work/Z")
	lone.silent.add("sid-8")
	await lone.send(
		("-R1", reply("one", type="last", session_id="sid-9", conversation_id="")),
		("-R2", reply("two", type="last", session_id="sid-9", conversation_id="")),
	)
	assert order == [("sid-9", "one"), ("sid-9", "two")]


@pytest.mark.asyncio
async def test_a_silent_session_does_not_hold_up_a_reply_to_another(lone):
	"""Whether it is there takes up to 35 s to tell, and the two share no conversation."""
	import server.notification_replies as module
	module.LIFE_WAIT_SECONDS = 0.5
	lone.sessions.record_session_start("sid-8", cwd="C:/Work/Z")
	lone.silent.add("sid-8")
	done = []
	real = lone.backend.write_reply_result

	async def note(command_id, state):
		done.append((command_id, state))
		await real(command_id, state)
	lone.backend.write_reply_result = note
	await lone.send(
		("-R1", reply("one", type="last", session_id="sid-8", conversation_id="")),
		("-R2", reply("two", type="last", session_id="sid-9", conversation_id="")),
	)
	assert done == [("-R2", "delivered"), ("-R1", "held")]


@pytest.mark.asyncio
async def test_a_reply_that_names_neither_conversation_nor_session_fails(lone):
	await lone.send(("-R1", reply("x", type="last", session_id=None, conversation_id="")))
	assert lone.backend.receipts == {"-R1": "failed"}
