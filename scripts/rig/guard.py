"""Keeps a rig server to itself: after install() the process starts no other one and
reaches nothing but this machine, whatever its code tries. tests/test_rig_guard.py tries it."""
from __future__ import annotations

import os
import sys

_THIS_MACHINE = ("127.0.0.1", "::1", "localhost")
# Python's audit events, and where in their arguments the address is.
_STARTS = {
	"subprocess.Popen", "_winapi.CreateProcess", "os.system", "os.startfile", "os.startfile/2", "os.exec", "os.spawn", "os.posix_spawn",
	"os.fork", "os.forkpty",
}
_TALKS = {
	"socket.connect": 1, "socket.sendto": 1, "socket.sendmsg": 1, "socket.getaddrinfo": 0, "socket.gethostbyname": 0, "socket.gethostbyaddr": 0,
}


def install(refused) -> None:
	"""refused(what) is told of each attempt before it fails with a PermissionError."""
	def refuse(what: str):
		refused(what)
		raise PermissionError(f"the rig stays to itself: {what}")

	def check(address) -> None:
		host = address[0] if isinstance(address, tuple) else address
		host = host.decode() if isinstance(host, bytes) else host
		if host is not None and host not in _THIS_MACHINE:
			refuse(str(host))

	def audit(event: str, args: tuple) -> None:
		if event in _STARTS:
			refuse(f"{event} {args[1] if event == 'subprocess.Popen' else args[0] if args else ''}")
		if event in _TALKS:
			check(args[_TALKS[event]])

	# A proxy may listen on this machine, and it would carry a request out.
	os.environ["NO_PROXY"] = "*"
	sys.addaudithook(audit)
	if sys.platform == "win32":
		# asyncio connects past the socket module here, and no audit event tells of it.
		from asyncio.windows_events import IocpProactor
		connect, sendto = IocpProactor.connect, IocpProactor.sendto

		def checked_connect(self, conn, address):
			check(address)
			return connect(self, conn, address)

		def checked_sendto(self, conn, buf, flags=0, addr=None):
			check(addr)
			return sendto(self, conn, buf, flags, addr)
		IocpProactor.connect, IocpProactor.sendto = checked_connect, checked_sendto
