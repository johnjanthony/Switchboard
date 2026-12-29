"""scripts/rig/guard.py: what a rig server must never do, tried in a process of its own.
127.0.0.2 is this machine too, so that nothing leaves it should the guard let one through."""
import json
import subprocess
import sys
from pathlib import Path

RIG = Path(__file__).resolve().parent.parent / "scripts" / "rig"

PROGRAM = r'''
import asyncio, json, os, socket, subprocess, sys, urllib.request
os.environ["HTTPS_PROXY"] = "http://127.0.0.1:9"
sys.path.insert(0, sys.argv[1])
import guard

told = []
guard.install(told.append)
AWAY = ("127.0.0.2", 9)

async def with_asyncio(what):
	loop = asyncio.get_running_loop()
	if what == "stream":
		await asyncio.open_connection(*AWAY)
	elif what == "datagram":
		await loop.create_datagram_endpoint(asyncio.DatagramProtocol, remote_addr=AWAY)
	elif what == "process":
		await asyncio.create_subprocess_exec(sys.executable, "-c", "")
	else:
		with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
			s.setblocking(False)
			await loop.sock_sendto(s, b"x", AWAY)

def send():
	with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
		s.sendto(b"x", AWAY)

TRIES = {
	"subprocess": lambda: subprocess.run([sys.executable, "-c", ""]),
	"os.system": lambda: os.system("exit 0"),
	"asyncio process": lambda: asyncio.run(with_asyncio("process")),
	"connect": lambda: socket.create_connection(AWAY, timeout=2),
	"send": send,
	"a name": lambda: socket.getaddrinfo("status.claude.com", 443),
	"a page, a proxy on this machine": lambda: urllib.request.urlopen("https://status.claude.com", timeout=2),
	"asyncio stream": lambda: asyncio.run(with_asyncio("stream")),
	"asyncio datagram": lambda: asyncio.run(with_asyncio("datagram")),
	"asyncio send": lambda: asyncio.run(with_asyncio("send")),
}
got = {}
for name, attempt in TRIES.items():
	before = len(told)
	try:
		attempt()
		got[name] = "went through"
	except Exception as exc:
		got[name] = "refused" if len(told) > before else repr(exc)

# And what a server needs: to listen on this machine, and to be reached.
async def at_home():
	server = await asyncio.start_server(lambda r, w: w.close(), "127.0.0.1", 0)
	reader, writer = await asyncio.open_connection("127.0.0.1", server.sockets[0].getsockname()[1])
	assert await reader.read() == b""
	writer.close()
	server.close()
asyncio.run(at_home())
print(json.dumps(got))
'''


def test_nothing_leaves_and_nothing_starts():
	run = subprocess.run([sys.executable, "-c", PROGRAM, str(RIG)], capture_output=True, text=True, stdin=subprocess.DEVNULL, timeout=60)
	assert run.returncode == 0, run.stderr
	got = json.loads(run.stdout)
	assert got and got == dict.fromkeys(got, "refused")
