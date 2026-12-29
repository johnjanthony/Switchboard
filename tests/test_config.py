"""Tests for env-based config loading."""

import os
from pathlib import Path

import pytest

from server.config import Config, ConfigError, load_config


def _clear_env(monkeypatch):
	for key in [
		"SWITCHBOARD_HOST",
		"SWITCHBOARD_PORT",
		"SWITCHBOARD_TIMEOUT_SECONDS",
		"SWITCHBOARD_LOG_PATH",
		"SWITCHBOARD_SPAWN_ROOT",
		"SWITCHBOARD_WINDOWS_SPAWN_ROOT",
		"SWITCHBOARD_WSL_SPAWN_ROOT_SEGMENT",
		"SWITCHBOARD_RATE_LIMIT",
		"SWITCHBOARD_SESSION_LOST_AFTER_SECONDS",
		"SWITCHBOARD_SESSION_POLL_LOST_AFTER_SECONDS",
		"SWITCHBOARD_SESSION_RETENTION_HOURS",
		"SWITCHBOARD_TOKEN",
		"SWITCHBOARD_ROUTE_RATE_LIMIT",
		"SWITCHBOARD_ADMIN_NOTIFICATION_RETENTION_HOURS",
		"SWITCHBOARD_CONVERSATION_IDLE_END_DAYS",
	]:
		monkeypatch.delenv(key, raising=False)


def test_loads_minimum_required_fields(monkeypatch, tmp_path):
	_clear_env(monkeypatch)
	cfg = load_config(dotenv_path=tmp_path / "does-not-exist.env")
	assert isinstance(cfg, Config)
	assert cfg.host == "127.0.0.1"
	assert cfg.port == 9876
	assert cfg.timeout_seconds == 86400


def test_overrides_via_env(monkeypatch, tmp_path):
	_clear_env(monkeypatch)
	monkeypatch.setenv("SWITCHBOARD_PORT", "9000")
	monkeypatch.setenv("SWITCHBOARD_TIMEOUT_SECONDS", "60")
	cfg = load_config(dotenv_path=tmp_path / "does-not-exist.env")
	assert cfg.port == 9000
	assert cfg.timeout_seconds == 60


def test_dotenv_used_when_env_unset(monkeypatch, tmp_path):
	_clear_env(monkeypatch)
	env_file = tmp_path / ".env"
	env_file.write_text(
		"SWITCHBOARD_PORT=9999\n"
	)
	cfg = load_config(dotenv_path=env_file)
	assert cfg.port == 9999


def test_os_env_wins_over_dotenv(monkeypatch, tmp_path):
	_clear_env(monkeypatch)
	monkeypatch.setenv("SWITCHBOARD_PORT", "8888")
	env_file = tmp_path / ".env"
	env_file.write_text(
		"SWITCHBOARD_PORT=7777\n"
	)
	cfg = load_config(dotenv_path=env_file)
	assert cfg.port == 8888


def test_windows_spawn_root_defaults_to_none(monkeypatch, tmp_path):
	_clear_env(monkeypatch)
	cfg = load_config(dotenv_path=tmp_path / "no.env")
	assert cfg.windows_spawn_root is None


def test_windows_spawn_root_loaded_from_new_env_var(monkeypatch, tmp_path):
	_clear_env(monkeypatch)
	monkeypatch.setenv("SWITCHBOARD_WINDOWS_SPAWN_ROOT", str(tmp_path))
	cfg = load_config(dotenv_path=tmp_path / "no.env")
	assert cfg.windows_spawn_root == tmp_path


def test_windows_spawn_root_backcompat_legacy_env_var(monkeypatch, tmp_path):
	_clear_env(monkeypatch)
	monkeypatch.setenv("SWITCHBOARD_SPAWN_ROOT", str(tmp_path))
	cfg = load_config(dotenv_path=tmp_path / "no.env")
	assert cfg.windows_spawn_root == tmp_path


def test_windows_spawn_root_new_env_wins_over_legacy(monkeypatch, tmp_path):
	_clear_env(monkeypatch)
	new_path = tmp_path / "new"
	new_path.mkdir()
	old_path = tmp_path / "old"
	old_path.mkdir()
	monkeypatch.setenv("SWITCHBOARD_WINDOWS_SPAWN_ROOT", str(new_path))
	monkeypatch.setenv("SWITCHBOARD_SPAWN_ROOT", str(old_path))
	cfg = load_config(dotenv_path=tmp_path / "no.env")
	assert cfg.windows_spawn_root == new_path


def test_wsl_spawn_root_segment_default(monkeypatch, tmp_path):
	_clear_env(monkeypatch)
	cfg = load_config(dotenv_path=tmp_path / "no.env")
	assert cfg.wsl_spawn_root_segment == "work"


def test_wsl_spawn_root_segment_from_env(monkeypatch, tmp_path):
	_clear_env(monkeypatch)
	monkeypatch.setenv("SWITCHBOARD_WSL_SPAWN_ROOT_SEGMENT", "code")
	cfg = load_config(dotenv_path=tmp_path / "no.env")
	assert cfg.wsl_spawn_root_segment == "code"


def test_wsl_home_resolved_defaults_to_none(monkeypatch, tmp_path):
	_clear_env(monkeypatch)
	cfg = load_config(dotenv_path=tmp_path / "no.env")
	assert cfg.wsl_home_resolved is None


def test_rate_limit_defaults_to_30(monkeypatch, tmp_path):
	_clear_env(monkeypatch)
	monkeypatch.delenv("SWITCHBOARD_RATE_LIMIT", raising=False)
	cfg = load_config(dotenv_path=tmp_path / "no.env")
	assert cfg.rate_limit == 30


def test_rate_limit_zero_disables_limiting(monkeypatch, tmp_path):
	_clear_env(monkeypatch)
	monkeypatch.setenv("SWITCHBOARD_RATE_LIMIT", "0")
	cfg = load_config(dotenv_path=tmp_path / "no.env")
	assert cfg.rate_limit == 0


def test_rate_limit_configurable_via_env(monkeypatch, tmp_path):
	_clear_env(monkeypatch)
	monkeypatch.setenv("SWITCHBOARD_RATE_LIMIT", "60")
	cfg = load_config(dotenv_path=tmp_path / "no.env")
	assert cfg.rate_limit == 60


def test_session_lost_after_seconds_defaults_to_900(monkeypatch, tmp_path):
	_clear_env(monkeypatch)
	cfg = load_config(dotenv_path=tmp_path / "no.env")
	assert cfg.session_lost_after_seconds == 900


def test_session_lost_after_seconds_configurable_via_env(monkeypatch, tmp_path):
	_clear_env(monkeypatch)
	monkeypatch.setenv("SWITCHBOARD_SESSION_LOST_AFTER_SECONDS", "120")
	cfg = load_config(dotenv_path=tmp_path / "no.env")
	assert cfg.session_lost_after_seconds == 120


def test_session_poll_lost_after_seconds_defaults_to_90(monkeypatch, tmp_path):
	_clear_env(monkeypatch)
	cfg = load_config(dotenv_path=tmp_path / "no.env")
	assert cfg.session_poll_lost_after_seconds == 90


def test_session_poll_lost_after_seconds_configurable_via_env(monkeypatch, tmp_path):
	_clear_env(monkeypatch)
	monkeypatch.setenv("SWITCHBOARD_SESSION_POLL_LOST_AFTER_SECONDS", "45")
	cfg = load_config(dotenv_path=tmp_path / "no.env")
	assert cfg.session_poll_lost_after_seconds == 45


def test_session_retention_hours_defaults_to_72(monkeypatch, tmp_path):
	_clear_env(monkeypatch)
	cfg = load_config(dotenv_path=tmp_path / "no.env")
	assert cfg.session_retention_hours == 72


def test_session_retention_hours_configurable_via_env(monkeypatch, tmp_path):
	_clear_env(monkeypatch)
	monkeypatch.setenv("SWITCHBOARD_SESSION_RETENTION_HOURS", "24")
	cfg = load_config(dotenv_path=tmp_path / "no.env")
	assert cfg.session_retention_hours == 24


def test_admin_notification_retention_hours_defaults_to_168(monkeypatch, tmp_path):
	_clear_env(monkeypatch)
	cfg = load_config(dotenv_path=tmp_path / "no.env")
	assert cfg.admin_notification_retention_hours == 168


def test_admin_notification_retention_hours_configurable_via_env(monkeypatch, tmp_path):
	_clear_env(monkeypatch)
	monkeypatch.setenv("SWITCHBOARD_ADMIN_NOTIFICATION_RETENTION_HOURS", "48")
	cfg = load_config(dotenv_path=tmp_path / "no.env")
	assert cfg.admin_notification_retention_hours == 48


def test_console_log_retention_days_defaults_to_30(monkeypatch, tmp_path):
	_clear_env(monkeypatch)
	cfg = load_config(dotenv_path=tmp_path / "no.env")
	assert cfg.console_log_retention_days == 30


def test_console_log_retention_days_configurable_via_env(monkeypatch, tmp_path):
	_clear_env(monkeypatch)
	monkeypatch.setenv("SWITCHBOARD_CONSOLE_LOG_RETENTION_DAYS", "7")
	cfg = load_config(dotenv_path=tmp_path / "no.env")
	assert cfg.console_log_retention_days == 7


def test_auth_token_default_none(monkeypatch, tmp_path):
	_clear_env(monkeypatch)
	cfg = load_config(dotenv_path=tmp_path / "does-not-exist.env")
	assert cfg.auth_token is None


def test_auth_token_via_env(monkeypatch, tmp_path):
	_clear_env(monkeypatch)
	monkeypatch.setenv("SWITCHBOARD_TOKEN", "sekrit-abc")
	cfg = load_config(dotenv_path=tmp_path / "does-not-exist.env")
	assert cfg.auth_token == "sekrit-abc"


def test_route_rate_limit_default(monkeypatch, tmp_path):
	_clear_env(monkeypatch)
	cfg = load_config(dotenv_path=tmp_path / "does-not-exist.env")
	assert cfg.route_rate_limit == 600


def test_route_rate_limit_via_env(monkeypatch, tmp_path):
	_clear_env(monkeypatch)
	monkeypatch.setenv("SWITCHBOARD_ROUTE_RATE_LIMIT", "0")
	cfg = load_config(dotenv_path=tmp_path / "does-not-exist.env")
	assert cfg.route_rate_limit == 0


def test_nonloopback_host_without_token_raises(monkeypatch, tmp_path):
	# REV-003: a non-loopback bind exposes /mcp and the HTTP routes to the
	# network - the shared-secret gate is a hard prerequisite there.
	from server.config import ConfigError
	_clear_env(monkeypatch)
	monkeypatch.setenv("SWITCHBOARD_HOST", "0.0.0.0")
	with pytest.raises(ConfigError, match="SWITCHBOARD_TOKEN"):
		load_config(dotenv_path=tmp_path / "does-not-exist.env")


def test_nonloopback_host_with_token_ok(monkeypatch, tmp_path):
	_clear_env(monkeypatch)
	monkeypatch.setenv("SWITCHBOARD_HOST", "0.0.0.0")
	monkeypatch.setenv("SWITCHBOARD_TOKEN", "sekrit-abc")
	cfg = load_config(dotenv_path=tmp_path / "does-not-exist.env")
	assert cfg.host == "0.0.0.0"
	assert cfg.auth_token == "sekrit-abc"


@pytest.mark.parametrize("host", ["127.0.0.1", "localhost", "::1"])
def test_loopback_hosts_do_not_require_token(monkeypatch, tmp_path, host):
	_clear_env(monkeypatch)
	monkeypatch.setenv("SWITCHBOARD_HOST", host)
	cfg = load_config(dotenv_path=tmp_path / "does-not-exist.env")
	assert cfg.auth_token is None


def test_conversation_idle_end_days_defaults_to_14_and_zero_disables(monkeypatch, tmp_path):
	_clear_env(monkeypatch)
	assert load_config(dotenv_path=tmp_path / "no.env").conversation_idle_end_days == 14
	monkeypatch.setenv("SWITCHBOARD_CONVERSATION_IDLE_END_DAYS", "0")
	assert load_config(dotenv_path=tmp_path / "no.env").conversation_idle_end_days == 0


def test_document_roots_default_to_none(monkeypatch, tmp_path):
	_clear_env(monkeypatch)
	monkeypatch.delenv("SWITCHBOARD_DOCUMENT_ROOTS", raising=False)
	assert load_config(dotenv_path=tmp_path / "nope.env").document_roots == ()


def test_document_roots_split_on_semicolons(monkeypatch, tmp_path):
	_clear_env(monkeypatch)
	a, b = tmp_path / "a", tmp_path / "b"
	monkeypatch.setenv("SWITCHBOARD_DOCUMENT_ROOTS", f"{a}; {b};")
	assert load_config(dotenv_path=tmp_path / "nope.env").document_roots == (a, b)


def test_document_roots_refuse_a_relative_path(monkeypatch, tmp_path):
	_clear_env(monkeypatch)
	monkeypatch.setenv("SWITCHBOARD_DOCUMENT_ROOTS", "scratch")
	with pytest.raises(ConfigError, match="SWITCHBOARD_DOCUMENT_ROOTS"):
		load_config(dotenv_path=tmp_path / "nope.env")


def test_caches_are_kept_warm_unless_switched_off(monkeypatch, tmp_path):
	_clear_env(monkeypatch)
	monkeypatch.delenv("SWITCHBOARD_KEEP_CACHES_WARM", raising=False)
	assert load_config(dotenv_path=tmp_path / "no.env").keep_caches_warm is True
	monkeypatch.setenv("SWITCHBOARD_KEEP_CACHES_WARM", "0")
	assert load_config(dotenv_path=tmp_path / "no.env").keep_caches_warm is False
	monkeypatch.setenv("SWITCHBOARD_KEEP_CACHES_WARM", "1")
	assert load_config(dotenv_path=tmp_path / "no.env").keep_caches_warm is True


def test_a_keep_warm_switch_that_is_neither_0_nor_1_is_refused(monkeypatch, tmp_path):
	_clear_env(monkeypatch)
	monkeypatch.setenv("SWITCHBOARD_KEEP_CACHES_WARM", "off")
	with pytest.raises(ConfigError, match="SWITCHBOARD_KEEP_CACHES_WARM"):
		load_config(dotenv_path=tmp_path / "no.env")
