"""The real Switchboard server over a stand-in for Firebase:

	python rigserver.py <folder> <port> <control port>

It keeps everything in the folder: db.json (the database), log/ (the service's logs),
pushes.jsonl, launches.jsonl (terminal tabs it was asked to open) and refused.jsonl.
The control port reads and writes the database: GET /db?path=..., POST /db?path=...
with a JSON value, null to delete. That is how a test plays the phone.

RIG_REPO names another source tree to take the server from."""
from __future__ import annotations

import json
import os
import signal
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

HERE = Path(__file__).resolve().parent
FOLDER, PORT, CONTROL = Path(sys.argv[1]).resolve(), int(sys.argv[2]), int(sys.argv[3])

for name in [n for n in os.environ if n.startswith(("SWITCHBOARD_", "FIREBASE_", "GOOGLE_"))]:
	del os.environ[name]
os.environ.update({
	"SWITCHBOARD_HOST": "127.0.0.1",
	"SWITCHBOARD_PORT": str(PORT),
	"SWITCHBOARD_LOG_PATH": str(FOLDER / "log" / "switchboard.jsonl"),
	"SWITCHBOARD_WINDOWS_SPAWN_ROOT": str(FOLDER / "projects"),
	"SWITCHBOARD_WSL_HOME": "/home/rig",
	"FIREBASE_SERVICE_ACCOUNT_JSON": "none",
	"FIREBASE_DATABASE_URL": "https://rig.invalid",
	"RIG_DB": str(FOLDER / "db.json"),
})
(FOLDER / "log").mkdir(parents=True, exist_ok=True)
# Where no .env lies, which the server would read.
os.chdir(FOLDER)
sys.path[:0] = [os.environ.get("RIG_REPO") or str(HERE.parent.parent), str(HERE)]


def note(name: str, **row) -> None:
	with open(FOLDER / name, "a", encoding="utf-8") as f:
		f.write(json.dumps({"t": time.strftime("%H:%M:%S"), **row}) + "\n")


def guard(event: str, args: tuple) -> None:
	"""Nothing leaves this machine and nothing starts on it, whatever the server is asked."""
	if event == "subprocess.Popen":
		note("refused.jsonl", process=str(args[1]))
		raise PermissionError(f"the rig starts no process: {args[1]}")
	if event in ("socket.connect", "socket.getaddrinfo"):
		address = args[1] if event == "socket.connect" else args[0]
		host = address[0] if isinstance(address, tuple) else address
		if host not in ("127.0.0.1", "::1", "localhost", None):
			note("refused.jsonl", host=str(host))
			raise PermissionError(f"the rig stays on this machine: {host}")


sys.addaudithook(guard)

import fakedb
import firebase_admin
from firebase_admin import messaging

firebase_admin.db = sys.modules["firebase_admin.db"] = fakedb
firebase_admin.get_app = lambda *args, **kwargs: object()


def send(message, *args, **kwargs) -> str:
	note("pushes.jsonl", topic=message.topic, token=message.token, data=dict(message.data or {}))
	return "ok"


messaging.send = send

import server.spawn
from server.firebase import FirebaseBackend


async def launch(logger) -> None:
	note("launches.jsonl", launched=True)


async def logged_in() -> bool:
	return True


async def rules(self) -> str:
	return json.dumps({"rules": {".read": "auth.uid === 'rig'", ".write": "auth.uid === 'rig'"}})


server.spawn.invoke_spawn_launcher = launch
server.spawn.user_has_interactive_session = logged_in
FirebaseBackend.fetch_database_rules = rules


class Control(BaseHTTPRequestHandler):
	def _reference(self):
		return fakedb.reference(parse_qs(urlparse(self.path).query)["path"][0])

	def _answer(self, value) -> None:
		body = json.dumps(value).encode()
		self.send_response(200)
		self.send_header("Content-Length", str(len(body)))
		self.end_headers()
		self.wfile.write(body)

	def do_GET(self) -> None:
		self._answer(self._reference().get())

	def do_POST(self) -> None:
		value = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
		self._reference().delete() if value is None else self._reference().set(value)
		self._answer("ok")

	def log_message(self, *args) -> None:
		pass


threading.Thread(target=ThreadingHTTPServer(("127.0.0.1", CONTROL), Control).serve_forever, daemon=True).start()

if hasattr(signal, "SIGBREAK"):
	# A test can send Ctrl+Break to this process alone, and not the Ctrl+C that stops the
	# service. uvicorn takes either one, and then raises it again for the program: from here
	# on it is a Ctrl+C, so that what the server does on its way out is done here too.
	signal.signal(signal.SIGBREAK, lambda number, frame: signal.raise_signal(signal.SIGINT))

from server.main import run

run()
