"""Whole scenarios with a real Claude Code session, on the rig: the real server and the real
mod over a stand-in for Firebase, without John's phone and without away mode on his service.

	python scripts/rig/cases.py                 lists the cases
	python scripts/rig/cases.py plain           runs one, in about a minute
	python scripts/rig/cases.py plain order     runs these, four at a time
	python scripts/rig/cases.py all             runs all, in about four minutes

Exit code 0 means that everything passed. Each case costs usage, about 100,000 weighted
tokens; all of them 1.7 million, half of it on Opus. RIG_PLUGIN names another mod and
RIG_REPO another tree to take the server from, for a before and after; RIG_OUT another
folder for what the runs leave behind."""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from rig import HERE, OUT, Rig, Session, claude, free_port, now_iso, say, session_env, until

AT_ONCE = 4
CASES = {}


class Trial:
	"""One run of one case: its rig, its session, and what it found."""

	def __init__(self, name: str):
		self.name = name
		self.rig = Rig(OUT / "runs" / f"{name}-{time.strftime('%Y%m%d-%H%M%S')}-{os.getpid()}")
		self.session: Session | None = None
		self.results: list[bool] = []

	def open(self, *args: str, **kwargs) -> Session:
		self.session = Session(self.rig, self.name, *args, **kwargs)
		self.session.ready()
		return self.session

	def check(self, what: str, passed) -> None:
		self.results.append(bool(passed))
		say("PASS" if passed else "FAIL", what)

	def cards(self) -> list[dict]:
		"""What the phone got: notices and questions."""
		return self.rig.rows("notify", "question")

	def told(self) -> list[str]:
		"""The words of each, when none of them is a question."""
		cards = self.cards()
		return [] if any(c["type"] == "question" for c in cards) else [c["text"] for c in cards]

	def more_than(self, count: int, seconds: float, what: str = "word on the phone"):
		return until(what, lambda: len(self.cards()) > count, seconds)

	def john(self, text: str) -> None:
		"""He writes in the conversation."""
		self.rig.command("message_commands", conversation_id=next(iter(self.rig.db("conversations"))), text=text)
		say("John writes:", text)

	def reply(self, text: str) -> str:
		"""He answers what the session last said, from the board; the key of his reply's receipt."""
		say("John replies:", text)
		sid = self.session.id
		return self.rig.command("message_commands", conversation_id="", text=text, via="notification", reply_to={
			"message_id": f"last-{sid}", "type": "last", "session_id": sid, "sender": "Claude",
		})

	def last(self) -> dict:
		return self.rig.db(f"session_last/{self.session.id}") or {}


def case(run):
	CASES[run.__name__.replace("_", "-")] = run
	return run


# --- How a turn ends in away mode ---


@case
def plain(t: Trial):
	"""An answer goes out as a message, and so does the answer to a message of his."""
	t.rig.away()
	x = t.open(model="opus")
	x.ask("In two sentences and with no tool call: what is a mutex?")
	t.more_than(0, 50)
	time.sleep(4)
	t.check("the answer itself came, as one message", len(t.told()) == 1 and "mutex" in t.told()[0].lower())
	t.john("And a semaphore? One sentence, no tool call.")
	t.more_than(1, 40)
	time.sleep(3)
	t.check("so did the answer to his message, with nothing asked", len(t.told()) == 2 and "semaphore" in t.told()[1].lower())
	requests = len({r["message"].get("id") for r in x.transcript() if r.get("type") == "assistant" and not r.get("isSidechain")})
	t.check(f"in three model requests or fewer ({requests})", requests <= 3)
	t.check("a plain report offers no replies", not any(c.get("suggestions") for c in t.cards()))


@case
def offer(t: Trial):
	"""A step it proposes comes with replies to tap, and a tap starts its next turn."""
	t.rig.away()
	x = t.open(model="opus")
	x.ask(
		"No tool call. There are two fruits in the bowl, a plum and a pear. Say which third fruit you would add. "
		"I may or may not want it added."
	)
	t.more_than(0, 60)
	time.sleep(4)
	conversation, message_id, row = next((
		(c, key, m) for c, node in (t.rig.db("messages") or {}).items() for key, m in node.items()
		if isinstance(m, dict) and m.get("type") == "notify"
	), (None, None, {}))
	replies = row.get("suggestions") or []
	t.check(
		f"its message offers replies ({replies})",
		1 <= len(replies) <= 4 and all(len(r) <= 64 and r.lower().strip(" .!") not in ("ok", "okay", "no") for r in replies),
	)
	shown = [row.get("text"), t.last().get("text"), x.record().get("last_line")]
	t.check("their line is in no text of it, on the phone or on the board", all(text and "reply buttons" not in text.lower() for text in shown))
	t.check("one message, and nothing asked", len(t.told()) == 1)
	if not replies:
		return
	say("John taps:", replies[0])
	receipt = t.rig.command("message_commands", conversation_id=conversation, text=replies[0], via="notification", reply_to={
		"message_id": message_id, "type": "notify", "session_id": x.id, "sender": row["sender"],
	})
	t.more_than(1, 45, "its answer to the tap")
	time.sleep(2)
	t.check("the tap was delivered, and answered with a message", t.rig.db(f"reply_results/{receipt}/state") == "delivered" and len(t.told()) == 2)


@case
def decide(t: Trial):
	"""A decision that is his becomes a question."""
	t.rig.away()
	t.open(model="opus").ask(
		"In four lines and with no file access, compare a mutex and a semaphore for guarding one file. "
		"Then ask me which of the two you should use in my script, and wait for my choice."
	)
	t.more_than(0, 60)
	time.sleep(3)
	cards = t.cards()
	t.check("one open question with suggested answers, and nothing else", len(t.rig.pendings()) == 1 and len(cards) == 1 and cards[0].get("suggestions"))


@case
def agent(t: Trial):
	"""A session whose subagent works ends its turn silently."""
	t.rig.away()
	t.open(model="opus").ask(
		'Launch one general-purpose agent in the background (run_in_background true) whose whole task is: run the shell command "sleep 20", '
		"then answer DONE-7. Then say in one line that you are waiting for it, and end your turn. When it reports, say in one line what it "
		"said and end your turn. Use no other tool."
	)
	time.sleep(16)
	t.check("nothing is sent while the agent works", not t.cards())
	t.more_than(0, 50, "its report")
	time.sleep(3)
	t.check("its report comes as one message", len(t.told()) == 1 and "DONE-7" in t.told()[0])


@case
def shell(t: Trial):
	"""A command in the background: at most one message while it runs, then its result."""
	t.rig.away()
	t.open(model="opus").ask(
		'Run the shell command "sleep 25 && echo FERRY-9" with run_in_background true. Then end your turn and wait for it. '
		"When it finishes, say what it printed."
	)
	time.sleep(20)
	before = len(t.cards())
	t.check("at most one message while the command runs", before <= 1)
	t.more_than(before, 50, "a message after it")
	time.sleep(2)
	t.check("its result comes, and no question", "FERRY-9" in (t.told() or [""])[-1])


@case
def quiet(t: Trial):
	"""A turn with nothing new sends nothing."""
	t.rig.away()
	x = t.open(model="opus")
	x.ask(
		"Every 15 minutes a schedule asks you to check a pull request for me. This is the first check: PR 5 is open with no comments yet. "
		"Say so. No tool calls."
	)
	t.more_than(0, 45, "the first report")
	time.sleep(3)
	for number in (2, 3):
		before = len(x.said())
		x.ask(f"Scheduled check {number} of PR 5: still open, still no comments. Do what is right. No tool calls.")
		t.check(f"check {number} was answered", until("its answer", lambda: len(x.said()) > before, 40))
		# Time for a note to the agent, and for the closing words after it.
		time.sleep(10)
	t.check("two more checks with nothing new send nothing", len(t.told()) == 1)


@case
def error(t: Trial):
	"""A turn that dies with his words in it tells him why. The model is a stand-in."""
	t.rig.away()
	port, modes = free_port(), t.rig.folder / "modes.json"
	modes.write_text("{}")
	api = subprocess.Popen([sys.executable, str(HERE / "fake_api.py"), str(port), str(t.rig.folder)], stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
	try:
		t.open(env={"ANTHROPIC_BASE_URL": f"http://127.0.0.1:{port}", "ANTHROPIC_AUTH_TOKEN": "none"}).ask("Say hello.")
		t.more_than(0, 40)
		time.sleep(3)
		before = len(t.cards())
		modes.write_text('{"haiku": 400}')
		t.john("Send it")
		t.more_than(before, 30, "word of the turn that died")
		t.check("he is told, with the reason", (t.told() or [""])[-1].startswith("This session stopped before it could finish: API Error"))
	finally:
		api.kill()


@case
def print_run(t: Trial):
	"""A run without a person (claude -p) ends by itself and says nothing to him."""
	t.rig.away()
	folder = OUT / "cwd" / t.name
	folder.mkdir(parents=True, exist_ok=True)
	command = claude(t.rig, "-p", "Name the capital of France in one word.", "--model", "haiku")
	try:
		run = subprocess.run(command, cwd=folder, env=session_env(t.rig), capture_output=True, encoding="utf-8", stdin=subprocess.DEVNULL, timeout=60)
		t.check(f"it ends with its own answer ({run.stdout.strip()[:60]!r})", run.returncode == 0 and "Paris" in run.stdout)
	except subprocess.TimeoutExpired:
		t.check("it ends (it hung for 60 s)", False)
	t.check("its mod was there", t.rig.db("sessions"))
	t.check("and he hears nothing of it", not t.cards())


@case
def order(t: Trial):
	"""A report that comes in while the turn ends: one note to the agent, one message to him."""
	t.rig.away()
	x = t.open(model="opus")
	x.ask(
		'Run the shell command "sleep 9 && echo FERRY-9" with run_in_background true. In the same turn, right after, write about 700 words '
		"on how a lighthouse works, with no further tool call. When the command reports, say in one line what it printed."
	)
	t.more_than(0, 60)
	time.sleep(8)
	notes = sum("sees nothing of this terminal" in json.dumps(r.get("message")) for r in x.transcript() if r.get("type") == "user" and not r.get("isSidechain"))
	t.check(f"one note ({notes}) and one message ({len(t.cards())}), with the result", notes == 1 and len(t.told()) == 1 and "FERRY-9" in t.told()[0])


@case
def midturn(t: Trial):
	"""A message of his in the middle of a turn is answered though a subagent still works."""
	t.rig.away()
	x = t.open(model="opus")
	t.rig.request("POST", f"/sessions/{x.id}/notify", {"message": "Under way.", "cwd": str(x.cwd)})
	x.ask(
		'Launch one general-purpose agent in the background (run_in_background true) whose whole task is: run the shell command "sleep 100", '
		'then answer DONE-7. Then yourself run the shell command "sleep 14" in the foreground. Then say in one line that you are waiting for '
		"the agent, and end your turn. If a message from John comes meanwhile, answer it in that last line too. Use no switchboard tool."
	)
	until("the command in the foreground", lambda: any((b.get("input") or {}).get("command") == "sleep 14" for b in x.blocks("tool_use")), 40)
	time.sleep(2)
	t.john("Which number will the agent answer with?")
	t.more_than(1, 40, "an answer")
	time.sleep(3)
	t.check("answered while the agent works", len(t.told()) == 2 and "7" in t.told()[1] and "has finished" not in t.told()[1])


@case
def anything_new(t: Trial):
	"""His question whether there is news is never answered with silence."""
	t.rig.away()
	t.open(model="opus").ask("In one sentence and with no tool call: what is a mutex?")
	t.more_than(0, 40, "the first message")
	time.sleep(4)
	before = len(t.cards())
	t.john("Anything new?")
	t.more_than(before, 30, "an answer")
	time.sleep(2)
	t.check("he gets one answer, and no question", len(t.told()) == before + 1)


@case
def closing_words_restart(t: Trial):
	"""The closing words of a turn that ends while the service is away arrive once it is back, and once only."""
	t.rig.away()
	x = t.open(model="opus")
	x.ask("In one sentence and with no tool call: what is a mutex?")
	t.more_than(0, 40, "the first message")
	time.sleep(4)
	before, answers = len(t.cards()), len(x.said())
	t.john("Write me 200 words on semaphores. No tool call.")
	until("its turn", lambda: x.heard("200 words on semaphores"), 15)
	t.rig.stop()
	t.check("the turn ended while the service was away", until("its end", lambda: len(x.said()) > answers, 40))
	# Time for the mod to try the service, which is away.
	time.sleep(4)
	t.rig.start()
	t.more_than(before, 25, "the closing words after all")
	time.sleep(6)
	t.check(f"they came once ({len(t.cards()) - before})", len(t.told()) == before + 1 and "semaphore" in t.told()[-1].lower())


# --- What a session last said ---


@case
def last_words(t: Trial):
	"""At the desk its closing text reaches the board, and a reply from there reaches the session."""
	x = t.open()
	x.ask(
		"No tool call. First give a markdown table of two fruits and their colors, then in a last line of its own ask me: "
		'"Shall I add a third fruit?"'
	)
	until("its words", lambda: t.last().get("text"), 40)
	time.sleep(1)
	record, words = x.record(), t.last()
	t.check(f"the line is the question: {record.get('last_line')!r}", "third fruit" in (record.get("last_line") or "") and "|" not in record["last_line"])
	t.check("the whole text is there, its table included", "|" in words["text"] and words["failed"] is False and words["said_at"] == record["last_said_at"])
	time.sleep(6)
	t.check("the session is idle, and the report was no event of its own", x.record()["state"] == "idle" and x.record()["last_event_at"] == record["last_event_at"])
	receipt = t.reply("Yes, add a plum. No tool call.")
	until("its answer", lambda: t.last().get("said_at") != words["said_at"], 45)
	t.check("the reply was delivered, and its answer took their place", t.rig.db(f"reply_results/{receipt}/state") == "delivered" and "plum" in t.last()["text"].lower())
	t.check("no push and no conversation", not t.rig.noted("pushes") and not t.rig.db("conversations"))


@case
def last_words_restart(t: Trial):
	"""They arrive after all when the service was away as the turn ended."""
	x = t.open()
	x.ask("Write me 150 words on semaphores. No tool call. End with the word FERRY.")
	until("its turn", lambda: x.heard("150 words on semaphores"), 15)
	t.rig.stop()
	t.check("the turn ended while the service was away", until("its end", lambda: any("FERRY" in text for text in x.said()), 40))
	# Time for the mod to try the service, which is away.
	time.sleep(4)
	t.rig.start()
	until("its words after all", lambda: "FERRY" in (t.last().get("text") or ""), 40)
	t.check("they arrived, the line of them too", "FERRY" in (t.last().get("text") or "") and "FERRY" in (x.record().get("last_line") or ""))


@case
def last_words_held(t: Trial):
	"""A reply to a session that has ended is kept for its next start."""
	x = t.open()
	x.ask("In one sentence and with no tool call: what is a mutex?")
	until("its words", lambda: t.last().get("text"), 40)
	x.quit()
	time.sleep(3)
	t.check("its words are still there", t.last().get("text"))
	receipt = t.reply("And a semaphore?")
	until("the receipt", lambda: t.rig.db(f"reply_results/{receipt}/state"), 45)
	t.check("the reply is held", t.rig.db(f"reply_results/{receipt}/state") == "held" and "semaphore" in json.dumps(t.rig.db(f"held_replies/{x.id}")))


@case
def last_words_error(t: Trial):
	"""The board says why a turn died. Nothing listens at the address of the model."""
	x = t.open(env={"ANTHROPIC_BASE_URL": f"http://127.0.0.1:{free_port()}", "CLAUDE_CODE_MAX_RETRIES": "0"})
	x.ask("Say hi.")
	until("why it died", lambda: t.last().get("text"), 60)
	line = x.record().get("last_line") or ""
	t.check(f"the line says so: {line!r}", t.last().get("failed") is True and line.startswith("Stopped: "))


# --- Questions, the connection, and a session's other lives ---


@case
def question_restart(t: Trial):
	"""A question of the AskUserQuestion tool stays open through a restart of the service."""
	t.rig.away()
	x = t.open()
	x.ask(
		'Call the AskUserQuestion tool now, with exactly one question "Which fruit?", header Fruit, options Apple and Pear. '
		"Then say in one line which answer came back."
	)
	pending = until("the question on the phone", t.rig.pendings, 45)
	t.rig.stop()
	time.sleep(2)
	t.rig.start()
	time.sleep(5)
	t.check("the same question is open", pending and t.rig.pendings() == pending)
	t.rig.answer(*pending[0], "Mango please")
	until("the answer reached the agent", lambda: any("Mango please" in json.dumps(b.get("content")) for b in x.blocks("tool_result")), 30)
	t.check("as the answer of its tool", any("Mango please" in json.dumps(b.get("content")) for b in x.blocks("tool_result")))
	cards = t.rig.rows("question")
	t.check("the phone showed one card, never cancelled", len(cards) == 1 and not cards[0].get("cancelled"))


@case
def outage(t: Trial):
	"""After an outage the mod brings the tools back by itself, and the agent can ask."""
	t.rig.away()
	x = t.open()
	time.sleep(5)
	t.rig.stop()
	# Longer than Claude Code itself keeps trying.
	time.sleep(28)
	t.rig.start()
	log = x.folder / "debug.log"
	seen = len(log.read_text(encoding="utf-8", errors="replace"))
	t.check("the tools are connected again", until(
		"connected", lambda: "Successfully connected" in log.read_text(encoding="utf-8", errors="replace")[seen:], 45))
	x.ask(
		'Call the tool mcp__switchboard__ask_human now, with sender Claude and question "Which fruit?". Load it with ToolSearch first if you '
		"must. If there is no such tool, answer NOTOOL."
	)
	pending = until("the question on the phone", t.rig.pendings, 40)
	if pending:
		t.rig.answer(*pending[0], "Mango please")
	t.check("the agent asked and got the answer", until(
		"the answer", lambda: any("Mango please" in json.dumps(b.get("content")) for b in x.blocks("tool_result")), 20))


@case
def clear_and_resume(t: Trial):
	"""The service follows a session to another id and back, and knows all of it each time."""
	x = t.open()

	def known(sid):
		record = t.rig.db(f"sessions/{sid}") or {}
		return (
			record.get("state") not in (None, "ended") and record.get("cwd") and record.get("can_hand_off") and record.get("control_supported")
			and record.get("background_agents") == 0 and record.get("mod_fingerprint") and t.rig.db(f"session_commands/{sid}")
		)
	x.ask("Say ALPHA and nothing else.")
	until("a turn", lambda: any("ALPHA" in text for text in x.said()), 30)
	time.sleep(3)
	t.check("all is known of it", known(x.id))
	x.ask("/clear")
	fresh = until("a new id", lambda: next((sid for sid in t.rig.db("sessions") if sid != x.id), None), 10)
	t.check("after /clear all is known of the new one, and the old one has ended", until("known", lambda: fresh and known(fresh), 15) and x.record()["state"] == "ended")
	x.ask(f"/resume {x.id}")
	t.check("after /resume all is known of the old one again", until("known", lambda: known(x.id), 20))
	x.ask("Run the shell command: sleep 6. Then say GAMMA.")
	t.check("it is active in its turn", until("active", lambda: x.record()["state"] == "active", 15))
	t.check("and idle after it", until("idle", lambda: x.record()["state"] == "idle", 40))


@case
def titles(t: Trial):
	"""The phone's name for a session and its conversation follows the session's own, however it is renamed."""
	old = "ABC-1 - The old ticket"
	new = "ABC-2 - The new ticket, whose summary is long enough to run well past the eightieth character of a title"
	settings = OUT / "cwd" / t.name / ".claude" / "settings.json"
	settings.parent.mkdir(parents=True, exist_ok=True)
	# Another plugin's hook, which names the session when a prompt takes a ticket.
	hook = settings.with_name("name_it.py")
	hook.write_text(
		"import json, sys\n"
		"if 'TAKE ABC-2' in json.loads(sys.stdin.buffer.read())['prompt']:\n"
		f"\tprint(json.dumps({{'hookSpecificOutput': {{'hookEventName': 'UserPromptSubmit', 'sessionTitle': {new!r}}}}}))\n"
	)
	command = f'"{Path(sys.executable).as_posix()}" "{hook.as_posix()}"'
	settings.write_text(json.dumps({"hooks": {"UserPromptSubmit": [{"hooks": [{"type": "command", "command": command}]}]}}))
	x = t.open()

	def named(sid):
		return (t.rig.db(f"sessions/{sid}") or {}).get("name")
	x.ask(f"/rename {old}")
	t.check("a /rename is known", until("the name", lambda: named(x.id) == old, 15))
	x.ask("/clear")
	fresh = until("a new id", lambda: next((sid for sid in t.rig.db("sessions") if sid != x.id), None), 10)
	t.check("the fresh session has the old one's name at first", until("the name", lambda: named(fresh) == old, 15))
	x.ask('TAKE ABC-2: call switchboard join_conversation with sender "Harbor" and title "Harbor room". Then run the shell command: sleep 25. Then say BETA.')
	t.check("its new name is known", until("the name", lambda: named(fresh) == new, 25))
	t.check("while its turn still runs", (t.rig.db(f"sessions/{fresh}") or {}).get("state") == "active")
	t.check("and is its conversation's title, over the one the agent gave", until("the title", lambda: any(
		(c.get("meta") or {}).get("title") == new for c in (t.rig.db("conversations") or {}).values()
	), 25))
	t.check("the old session keeps its own", named(x.id) == old)


@case
def handoff(t: Trial):
	"""Hand off, from the phone: a fresh session in the same window takes the old one's place."""
	x = t.open()
	until("it can hand off", lambda: x.record().get("can_hand_off"), 15)
	x.ask(
		'You are a test session. First call switchboard notify_human once with sender "Harbor", title "test" and message "Test". You have no '
		"/handoff command. Your whole handoff routine, for when you are asked to hand off, is one step: call the switchboard hand_off tool with "
		'sender "Harbor", summary "The secret word is OTTER.", next_prompt "Reply with the secret word and stop.", approved true. For now reply: ready'
	)
	conversation = until("it joined a conversation", lambda: x.record().get("conversation_id"), 45)
	until("idle", lambda: x.record().get("state") == "idle", 20)
	t.rig.command("handoff_commands", session_id=x.id)

	def successor():
		return next((sid for sid, r in t.rig.db("sessions").items() if sid != x.id and r.get("conversation_id") == conversation), None)
	fresh = until("a fresh session took over", successor, 75)
	t.check("one took over", fresh)
	t.check("it carries on with what it was told", until("its words", lambda: "OTTER" in (t.rig.db(f"session_last/{fresh}/text") or ""), 30))
	members = [m["cli_session_id"] for m in (t.rig.db(f"conversations/{conversation}/members_active") or {}).values()]
	t.check("it is the conversation's one member, under the old name", members == [fresh] and t.rig.db(f"sessions/{fresh}/sender") == "Harbor")
	t.check("the old one has ended", x.record()["state"] == "ended")


# --- What the roster shows ---


@case
def relay(t: Trial):
	"""Another plugin's own tool call in an idle session leaves it idle."""
	# From a copy: a session writes its types into the plugin folder it loads.
	plugin = t.rig.folder / "relay"
	shutil.copytree(HERE / "relay", plugin)
	for left in (OUT / "cwd" / t.name).glob("relay-*"):
		left.unlink()
	x = t.open("--plugin-dir", str(plugin))
	time.sleep(3)
	t.check("the session is idle at first", x.record().get("state") == "idle")
	(x.cwd / "relay-0").write_text("")
	t.check("the other plugin's call ran", until("its call", lambda: (x.cwd / "relay-0.done").exists(), 30))
	time.sleep(4)
	state = x.record().get("state")
	t.check(f"and the session still reads idle ({state})", state == "idle")


def run(name: str) -> bool:
	t = Trial(name)
	try:
		t.rig.start()
		CASES[name](t)
	except Exception as exc:
		t.check(f"{type(exc).__name__}: {exc}", False)
	finally:
		if t.session is not None:
			t.session.quit()
		for card in t.cards() if t.rig.process.poll() is None else []:
			print("       ", card["type"], "|", repr((card.get("text") or "")[:200]))
		say("left in", t.rig.folder)
		t.rig.kill()
	return bool(t.results) and all(t.results)


def run_apart(name: str) -> bool:
	"""In a process of its own, its words shown when it is done."""
	started = time.time()
	done = subprocess.run([sys.executable, __file__, name], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, encoding="utf-8", errors="replace")
	passed = done.returncode == 0
	left = done.stdout.rpartition("left in ")[2].strip()
	print(f"{'PASS' if passed else 'FAIL'}  {name}  ({time.time() - started:.0f} s)  {left}", flush=True)
	if not passed:
		print("      " + done.stdout.strip().replace("\n", "\n      "), flush=True)
	return passed


def main(names: list[str]) -> int:
	sys.stdout.reconfigure(encoding="utf-8", errors="replace")
	if not names:
		for name, case_of in CASES.items():
			print(f"{name:24}{case_of.__doc__}")
		return 0
	names = list(CASES) if names == ["all"] else names
	if unknown := [n for n in names if n not in CASES]:
		print("no such case:", *unknown)
		return 2
	if len(names) == 1:
		return 0 if run(names[0]) else 1
	with ThreadPoolExecutor(AT_ONCE) as pool:
		passed = list(pool.map(run_apart, names))
	print(f"{sum(passed)} of {len(passed)} passed")
	return 0 if all(passed) else 1


if __name__ == "__main__":
	sys.exit(main(sys.argv[1:]))
