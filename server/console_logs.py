"""NSSM's console logs: what stays out of them, and how long the rotated files live.

NSSM rotates nssm-stdout.log and nssm-stderr.log at 5 MB and on every service
start, and never deletes a rotated file."""

from __future__ import annotations

import logging
import re
from pathlib import Path
from typing import NamedTuple

# The rotated files only: the live logs carry no timestamp.
_ROTATED = re.compile(r"nssm-std(out|err)-\d{8}T\d{6}\.\d{3}\.log")

# Polled every few seconds by each session's mod, Watchtower and the PR bridge. Only a poll
# that worked: a failed one is the server-side sign of a wrong token.
_POLL = re.compile(r'"GET (/sessions/[^/ ]+/inbox|/stats|/widget-status|/pr/commands)(\?\S*)? HTTP/[\d.]+" [23]\d\d')


class DropPolledAccessLines(logging.Filter):
	"""Keeps the steady polls' successful requests out of uvicorn's access log,
	where they were most of the volume."""

	def filter(self, record: logging.LogRecord) -> bool:
		return _POLL.search(record.getMessage()) is None


class Pruned(NamedTuple):
	files: int
	size: int
	in_use: int


def prune_rotated_logs(folder: Path, *, days: int, now_ts: float) -> Pruned:
	"""Delete rotated console logs last written more than `days` days ago; 0
	disables. Windows refuses to delete a file somebody has open: such a file is
	counted and left for the next pass."""
	if days <= 0:
		return Pruned(0, 0, 0)
	horizon = now_ts - days * 86400
	files = size = in_use = 0
	for path in folder.iterdir():
		if _ROTATED.fullmatch(path.name) is None or not path.is_file():
			continue
		stat = path.stat()
		if stat.st_mtime >= horizon:
			continue
		try:
			path.unlink()
		except PermissionError:
			in_use += 1
			continue
		files += 1
		size += stat.st_size
	return Pruned(files, size, in_use)
