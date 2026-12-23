"""Pruning of NSSM's rotated console logs, and the access-log lines never written to them."""
import logging
import os

import pytest

from server.console_logs import DropPolledAccessLines, prune_rotated_logs

DAY = 86400
NOW = 1_800_000_000.0


def _file(folder, name, age_days, size=10):
	path = folder / name
	path.write_bytes(b"x" * size)
	os.utime(path, (NOW - age_days * DAY, NOW - age_days * DAY))
	return path


def test_prunes_rotated_console_logs_past_the_horizon(tmp_path):
	old_out = _file(tmp_path, "nssm-stdout-20260422T175212.519.log", 31, size=7)
	old_err = _file(tmp_path, "nssm-stderr-20260422T190604.346.log", 31, size=5)
	recent = _file(tmp_path, "nssm-stdout-20261222T052745.659.log", 29)
	assert prune_rotated_logs(tmp_path, days=30, now_ts=NOW) == (2, 12, 0)
	assert not old_out.exists() and not old_err.exists()
	assert recent.exists()


@pytest.mark.parametrize("name", [
	"nssm-stdout.log", "nssm-stderr.log", "switchboard.jsonl", "spawn-launcher.log",
	"nssm-stdout-notes.log", "nssm-stdout-20260422T175212.519.log.bak",
])
def test_never_touches_any_other_file(tmp_path, name):
	kept = _file(tmp_path, name, 400)
	assert prune_rotated_logs(tmp_path, days=30, now_ts=NOW) == (0, 0, 0)
	assert kept.exists()


def test_leaves_a_matching_folder_alone(tmp_path):
	folder = tmp_path / "nssm-stdout-20260422T175212.519.log"
	folder.mkdir()
	os.utime(folder, (NOW - 400 * DAY, NOW - 400 * DAY))
	assert prune_rotated_logs(tmp_path, days=30, now_ts=NOW) == (0, 0, 0)
	assert folder.exists()


def test_a_file_somebody_has_open_is_counted_and_the_rest_still_go(tmp_path, monkeypatch):
	from pathlib import Path
	held = _file(tmp_path, "nssm-stderr-20260422T190604.346.log", 31)
	gone = _file(tmp_path, "nssm-stdout-20260422T175212.519.log", 31)
	unlink = Path.unlink

	def refuse_held(self, *args, **kwargs):
		if self == held:
			raise PermissionError(13, "in use")
		unlink(self, *args, **kwargs)

	monkeypatch.setattr(Path, "unlink", refuse_held)
	assert prune_rotated_logs(tmp_path, days=30, now_ts=NOW) == (1, 10, 1)
	assert held.exists() and not gone.exists()


def test_zero_days_disables_pruning(tmp_path):
	kept = _file(tmp_path, "nssm-stdout-20260422T175212.519.log", 400)
	assert prune_rotated_logs(tmp_path, days=0, now_ts=NOW) == (0, 0, 0)
	assert kept.exists()


def _access(method, path, status):
	return logging.LogRecord(
		"uvicorn.access", logging.INFO, __file__, 1, '%s - "%s %s HTTP/%s" %d',
		("127.0.0.1:50000", method, path, "1.1", status), None,
	)


@pytest.mark.parametrize("method, path, status, kept", [
	("GET", "/sessions/s1/inbox", 200, False),
	("GET", "/stats", 200, False),
	("GET", "/widget-status", 200, False),
	("GET", "/widget-status?x=1", 200, False),
	("GET", "/pr/commands", 200, False),
	("GET", "/pr/commands", 403, True),
	("POST", "/pr/snapshot", 200, True),
	# A bad WSL token shows on the server only as these.
	("GET", "/sessions/s1/inbox", 401, True),
	("GET", "/stats", 500, True),
	("POST", "/widget-status", 200, True),
	("POST", "/agent_status", 200, True),
	("GET", "/statsx", 200, True),
])
def test_the_access_log_drops_successful_polls_only(method, path, status, kept):
	assert DropPolledAccessLines().filter(_access(method, path, status)) is kept
