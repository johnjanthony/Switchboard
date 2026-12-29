"""A rig server and the sessions on it: start, stop, play the phone, and read what became
of it. tests/test_boot.py uses the server alone, cases.py real sessions too."""
from __future__ import annotations

import json
import os
import random
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
# Outside every workspace, so that the sessions load no CLAUDE.md but the user's own.
OUT = Path(os.environ.get("RIG_OUT") or Path(tempfile.gettempdir()) / "switchboard-rig").resolve()
# What a shell inside a Claude Code session hands on: a session started with it counts as that one's child.
_OF_THE_PARENT = (
	"CLAUDECODE", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_MESSAGING_SOCKET",
	"CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_CODE_SSE_PORT", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SESSION_ATTENDED", "CLAUDE_PID",
)
_started = time.time()


def say(*what) -> None:
	print(f"[{time.time() - _started:6.1f}]", *what, flush=True)


def now_iso() -> str:
	return datetime.now(timezone.utc).isoformat()


def free_port() -> int:
	"""A port nothing listens on, below the range Windows hands out by itself."""
	for _ in range(100):
		port = random.randint(20000, 39999)
		with socket.socket() as s:
			try:
				s.bind(("127.0.0.1", port))
			except OSError:
				continue
			return port
	raise RuntimeError("no free port found")


def until(what: str, check, seconds: float, *, quiet: bool = False):
	"""The first true value of check() within the time, else None."""
	end = time.time() + seconds
	while True:
		value = check()
		if value or time.time() >= end:
			if not quiet:
				say("ok  " if value else "MISS", what)
			return value or None
		time.sleep(0.1)


def read_lines(path: Path) -> list[dict]:
	return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()] if path.exists() else []


class Rig:
	"""One rig server, in a folder that survives its restarts."""

	def __init__(self, folder: Path):
		self.folder = Path(folder)
		(self.folder / "log").mkdir(parents=True, exist_ok=True)
		self.port, self.control = free_port(), free_port()
		self.base = f"http://127.0.0.1:{self.port}"
		self.process: subprocess.Popen | None = None

	def start(self, seconds: float = 60) -> None:
		with open(self.folder / "log" / "out.log", "a") as out:
			self.process = subprocess.Popen(
				[sys.executable, str(HERE / "rigserver.py"), str(self.folder), str(self.port), str(self.control)],
				# The server ends when this pipe does, so none outlives a run that was killed.
				cwd=self.folder, stdin=subprocess.PIPE, stdout=out, stderr=subprocess.STDOUT,
				# A group of its own, so that a Ctrl+Break reaches it alone.
				creationflags=getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0),
			)

		def answers():
			if self.process.poll() is not None:
				raise RuntimeError(f"the rig server ended with {self.process.returncode}:\n{self.output()[-3000:]}")
			try:
				return self.request("GET", "/healthz")[0] == 200
			except OSError:
				return False
		if not until("server up", answers, seconds, quiet=True):
			self.kill()
			raise RuntimeError(f"the rig server did not answer in {seconds} s:\n{self.output()[-3000:]}")

	def stop(self, seconds: float = 20) -> int:
		"""Stop it the way the service is stopped; its exit code. One that does not end is killed, and raises."""
		self.process.send_signal(getattr(signal, "CTRL_BREAK_EVENT", signal.SIGINT))
		try:
			return self.process.wait(seconds)
		except subprocess.TimeoutExpired:
			raise RuntimeError(f"the rig server did not stop in {seconds} s") from None
		finally:
			self.kill()

	def kill(self) -> None:
		if self.process is not None:
			if self.process.poll() is None:
				self.process.kill()
				self.process.wait()
			self.process.stdin.close()

	def output(self) -> str:
		return (self.folder / "log" / "out.log").read_text(encoding="utf-8", errors="replace")

	def log(self, *words: str) -> list[dict]:
		"""The service's log entries that hold any of the words, or all of them."""
		return [e for e in read_lines(self.folder / "log" / "switchboard.jsonl") if not words or any(w in json.dumps(e) for w in words)]

	def noted(self, name: str) -> list[dict]:
		"""What the server was kept from doing: pushes, launches or refused."""
		return read_lines(self.folder / f"{name}.jsonl")

	def request(self, method: str, path: str, body=None, *, base: str | None = None, seconds: float = 10) -> tuple[int, object]:
		"""Status and body, the body parsed where it is JSON."""
		data = None if body is None else json.dumps(body).encode()
		request = urllib.request.Request((base or self.base) + path, data=data, method=method, headers={"Content-Type": "application/json"})
		try:
			with urllib.request.urlopen(request, timeout=seconds) as answer:
				status, raw = answer.status, answer.read()
		except urllib.error.HTTPError as exc:
			status, raw = exc.code, exc.read()
		try:
			return status, json.loads(raw)
		except ValueError:
			return status, raw.decode("utf-8", errors="replace")

	def db(self, path: str):
		return self.request("GET", f"/db?path={path}", base=f"http://127.0.0.1:{self.control}")[1]

	def write(self, path: str, value) -> None:
		self.request("POST", f"/db?path={path}", value, base=f"http://127.0.0.1:{self.control}")

	# What the phone does

	def away(self) -> None:
		self.request("POST", "/away-mode", {"active": True})

	def command(self, node: str, **fields) -> str:
		"""Write a command entry as the phone does; its key."""
		key = "-" + uuid.uuid4().hex[:12]
		self.write(f"{node}/{key}", {"issued_at": now_iso(), **fields})
		return key

	def answer(self, conversation: str, request_id: str, text: str) -> None:
		self.write(f"answers/{conversation}/{request_id}", {"text": text, "sender": "Claude", "request_id": request_id, "written_at": now_iso()})

	# What the phone shows

	def rows(self, *kinds: str) -> list[dict]:
		"""The messages of every conversation, oldest first."""
		# One that is not a dict yet is being written: push() makes the entry, and then fills it.
		rows = [m for node in (self.db("messages") or {}).values() for m in node.values() if isinstance(m, dict)]
		return sorted((m for m in rows if not kinds or m.get("type") in kinds), key=lambda m: m.get("timestamp") or "")

	def pendings(self) -> list[tuple[str, str]]:
		"""The open questions, as conversation and request id."""
		return [(c, r) for c, node in (self.db("conversations") or {}).items() for r in node.get("pending_questions") or {}]


class Session:
	"""A real Claude Code session with the working tree's mod, in a pseudo console, on a rig server.
	RIG_PLUGIN names another plugin folder."""

	def __init__(self, rig: Rig, name: str, *args: str, model: str = "haiku", mode: str = "bypassPermissions", env: dict | None = None):
		self.rig, self.id = rig, str(uuid.uuid4())
		self.folder = rig.folder / "session"
		self.folder.mkdir()
		# The same folder for each run of a case, or every run would add a project to ~/.claude.json.
		self.cwd = OUT / "cwd" / name
		self.cwd.mkdir(parents=True, exist_ok=True)
		self._driver = subprocess.Popen(
			[sys.executable, str(HERE / "driver.py"), str(self.folder), *claude(rig, "--session-id", self.id, "--permission-mode", mode,
				"--model", model, "--debug-file", str(self.folder / "debug.log"), *args)],
			cwd=self.cwd, env=session_env(rig, env), stdin=subprocess.PIPE, stdout=open(self.folder / "driver.log", "w"), stderr=subprocess.STDOUT,
		)

	def screen(self) -> str:
		try:
			return (self.folder / "screen.txt").read_text(encoding="utf-8")
		except OSError:
			return ""

	def type(self, *lines: str) -> None:
		with open(self.folder / "input.txt", "a", encoding="utf-8") as f:
			f.write("\n".join(lines) + "\n")

	def ask(self, text: str) -> None:
		self.type(text, "<ENTER>")

	def ready(self) -> None:
		"""At its prompt, its folder trusted, and polling the rig server."""
		answered = [False]

		def at_prompt():
			screen = self.screen()
			if "shift+tab" in screen or "? for shortcuts" in screen:
				return True
			if "trust" in screen.lower() and not answered[0]:
				# "No, exit" is the first choice.
				self.type("<DOWN>", "<SLEEP 1>", "<ENTER>")
				answered[0] = True
			return False
		if not until("session ready", at_prompt, 45) or not until("it polls", self.record, 15):
			raise RuntimeError(f"no session:\n{self.screen()}")

	def record(self) -> dict:
		return self.rig.db(f"sessions/{self.id}") or {}

	def transcript(self) -> list[dict]:
		files = (Path.home() / ".claude" / "projects").glob(f"*/{self.id}.jsonl")
		return [json.loads(line) for file in files for line in file.read_text(encoding="utf-8").splitlines()]

	def heard(self, text: str) -> bool:
		"""Whether a row of its transcript holds the text."""
		return any(text in json.dumps(row, ensure_ascii=False) for row in self.transcript())

	def blocks(self, kind: str) -> list[dict]:
		"""The content blocks of a kind in its main conversation."""
		return blocks_of(self.transcript(), kind)

	def said(self) -> list[str]:
		"""What it answered so far, in its main conversation."""
		return answers_in(self.transcript())

	def quit(self) -> None:
		self.type("<QUIT>")
		try:
			self._driver.wait(15)
		except subprocess.TimeoutExpired:
			self._driver.kill()
		self._driver.stdin.close()


def blocks_of(rows: list[dict], kind: str, by: tuple[str, ...] = ("assistant", "user")) -> list[dict]:
	"""The content blocks of a kind in a transcript's main conversation, from the rows of the conversation
	itself. An api-request-blob row holds a message as it was sent: it repeats their blocks, and adds
	the prompt and the system's notes as text."""
	contents = [(r.get("message") or {}).get("content") for r in rows if not r.get("isSidechain") and r.get("type") in by]
	return [b for content in contents if isinstance(content, list) for b in content if isinstance(b, dict) and b.get("type") == kind]


def answers_in(rows: list[dict]) -> list[str]:
	"""The texts the main loop's model wrote."""
	return [b["text"] for b in blocks_of(rows, "text", ("assistant",))]


def claude(rig: Rig, *args: str) -> list[str]:
	"""The command line of a session on the rig: its server alone, and the working tree's mod."""
	config = rig.folder / "mcp.json"
	config.write_text(json.dumps({"mcpServers": {"switchboard": {"type": "http", "url": f"{rig.base}/mcp"}}}))
	plugin = Path(os.environ.get("RIG_PLUGIN") or REPO / "plugin").resolve()
	if not (plugin / "hooks" / "hooks.json").exists():
		raise RuntimeError(f"no mod in {plugin}")
	return [
		shutil.which("claude"), "--strict-mcp-config", "--mcp-config", str(config), "--settings", str(HERE / "settings.json"),
		"--plugin-dir", str(plugin), *args,
	]


def session_env(rig: Rig, more: dict | None = None) -> dict:
	"""The environment without what belongs to the session that runs the rig, or to the real service."""
	env = {k: v for k, v in os.environ.items() if k not in _OF_THE_PARENT and not k.startswith(("CLAUDE_SECRET", "SWITCHBOARD_", "FIREBASE_"))}
	return {**env, "SWITCHBOARD_BASE_URL": rig.base, "CLAUDE_CODE_FORCE_SESSION_PERSISTENCE": "1", **(more or {})}
