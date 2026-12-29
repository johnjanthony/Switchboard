"""Runs a program in a Windows pseudo console: driver.py <folder> <program> [args...]

It keeps the live screen in <folder>/screen.txt and every changed one in history.txt, and
types what is appended to input.txt: a line as it stands, or one of <ENTER> <ESC> <UP>
<DOWN> <CTRLC> <TAB>, <SLEEP n> to wait n seconds, <QUIT> to end the program, which ends
too when the driver's standard input does."""
from __future__ import annotations

import os
import sys
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

import pyte
from winpty import PtyProcess

ROWS, COLS = 50, 160
KEYS = {"<ENTER>": "\r", "<ESC>": "\x1b", "<UP>": "\x1b[A", "<DOWN>": "\x1b[B", "<CTRLC>": "\x03", "<TAB>": "\t"}

folder = Path(sys.argv[1])
screen = pyte.Screen(COLS, ROWS)
stream = pyte.Stream(screen)
lock = threading.Lock()
done = threading.Event()
program = PtyProcess.spawn(sys.argv[2:], dimensions=(ROWS, COLS), cwd=os.getcwd())


def now() -> str:
	return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def read() -> None:
	while not done.is_set():
		try:
			data = program.read(4096)
		except Exception:
			break
		with lock:
			stream.feed(data)
	done.set()


def record() -> None:
	last = None
	with open(folder / "history.txt", "a", encoding="utf-8") as history:
		while not done.is_set():
			with lock:
				text = "\n".join(line.rstrip() for line in screen.display).rstrip()
			if text != last:
				# Replaced in one step, so that nobody reads half a screen.
				(folder / "screen.tmp").write_text(text, encoding="utf-8")
				try:
					os.replace(folder / "screen.tmp", folder / "screen.txt")
				except PermissionError:
					# Someone is reading the old one; the next round tries again.
					time.sleep(0.05)
					continue
				history.write(f"\n===== {now()} =====\n{text}\n")
				history.flush()
				last = text
			time.sleep(0.25)


def type_lines() -> None:
	path, seen = folder / "input.txt", 0
	path.touch()
	while not done.is_set():
		lines = path.read_text(encoding="utf-8").splitlines(keepends=True)
		for line in lines[seen:]:
			if not line.endswith("\n"):
				break  # still being written
			seen += 1
			line = line.rstrip("\n")
			if line == "<QUIT>":
				done.set()
				program.terminate(force=True)
				return
			if line in KEYS:
				program.write(KEYS[line])
			elif line.startswith("<SLEEP "):
				time.sleep(float(line[7:-1]))
			else:
				for char in line:
					program.write(char)
					time.sleep(0.01)
			time.sleep(0.3)
		time.sleep(0.2)


def end_with_the_starter() -> None:
	while os.read(0, 1024):
		pass
	done.set()
	program.terminate(force=True)


for work in (read, record, type_lines, end_with_the_starter):
	threading.Thread(target=work, daemon=True).start()
while not done.is_set() and program.isalive():
	time.sleep(0.25)
done.set()
time.sleep(1)
print("the program ended" if not program.isalive() else "the program is still running")
