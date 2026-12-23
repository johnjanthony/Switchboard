"""Tests for _validate_path security boundary and send_document_human handler."""

from __future__ import annotations

import base64
import json
import os
from dataclasses import replace
from pathlib import Path

import pytest

from server.config import Config
from server.gateway import build_tool_handlers
from server.gateway.document import _validate_path
from server.logging_jsonl import JsonlLogger
from server.rate_limiter import RateLimiter
from server.registry import Registry
from tests.test_gateway_notify_human import RecordingBackend


# ── _validate_path ────────────────────────────────────────────────────────────


def test_validate_path_accepts_file_in_cwd(tmp_path):
	f = tmp_path / "report.txt"
	f.write_text("hello")
	resolved = _validate_path("report.txt", cwd=tmp_path)
	assert resolved == f.resolve()


def test_validate_path_accepts_file_in_subdirectory(tmp_path):
	sub = tmp_path / "sub"
	sub.mkdir()
	f = sub / "report.txt"
	f.write_text("hello")
	resolved = _validate_path("sub/report.txt", cwd=tmp_path)
	assert resolved == f.resolve()


def test_validate_path_accepts_absolute_path(tmp_path):
	f = tmp_path / "report.txt"
	f.write_text("hello")
	resolved = _validate_path(str(f), cwd=tmp_path)
	assert resolved == f.resolve()


def test_validate_path_rejects_absolute_path_outside_cwd(tmp_path):
	# An absolute path that resolves outside the project must be rejected. Before
	# the containment fix, absolute paths skipped the escape check entirely, so any
	# readable file on the machine could be exfiltrated via send_document_human.
	outside = tmp_path.parent / "outside.txt"
	outside.write_text("not yours")
	with pytest.raises(ValueError, match="Outside this session's repo"):
		_validate_path(str(outside), cwd=tmp_path)


def test_validate_path_rejects_absolute_path_denylist(tmp_path):
	f = tmp_path / ".env"
	f.write_text("SECRET=very_secret")
	with pytest.raises(ValueError, match="deny list"):
		_validate_path(str(f), cwd=tmp_path)


def test_validate_path_rejects_parent_traversal(tmp_path):
	sibling = tmp_path.parent / "secret.txt"
	sibling.write_text("top secret")
	with pytest.raises(ValueError, match="Outside this session's repo"):
		_validate_path("../secret.txt", cwd=tmp_path)


def _repo(tmp_path, git="dir"):
	repo = tmp_path / "repo"
	(repo / "tools" / "x").mkdir(parents=True)
	if git == "dir":
		(repo / ".git").mkdir()
	else:
		(repo / ".git").write_text("gitdir: elsewhere")
	(repo / "docs").mkdir()
	(repo / "docs" / "plan.md").write_text("plan")
	return repo


@pytest.mark.parametrize("git", ["dir", "worktree file"])
def test_validate_path_accepts_a_file_elsewhere_in_the_repo(tmp_path, git):
	repo = _repo(tmp_path, git)
	plan = repo / "docs" / "plan.md"
	assert _validate_path("../../docs/plan.md", cwd=repo / "tools" / "x") == plan.resolve()
	assert _validate_path(str(plan), cwd=repo / "tools" / "x") == plan.resolve()


def test_validate_path_stops_at_the_nearest_repo(tmp_path):
	outer = _repo(tmp_path)
	inner = outer / "tools" / "x"
	(inner / ".git").mkdir()
	with pytest.raises(ValueError, match="Outside this session's repo"):
		_validate_path("../../docs/plan.md", cwd=inner)


def test_validate_path_accepts_a_scratch_file(tmp_path):
	repo = _repo(tmp_path)
	scratch = tmp_path / "scratch"
	(scratch / "s" / "1").mkdir(parents=True)
	note = scratch / "s" / "1" / "note.md"
	note.write_text("note")
	assert _validate_path(str(note), cwd=repo, roots=(scratch,)) == note.resolve()
	with pytest.raises(ValueError, match="Copy the file into one of them"):
		_validate_path(str(note), cwd=repo)


def test_validate_path_holds_scratch_files_to_the_name_checks(tmp_path):
	scratch = tmp_path / "scratch"
	scratch.mkdir()
	(scratch / "my-token.md").write_text("x")
	with pytest.raises(ValueError, match="restricted pattern"):
		_validate_path(str(scratch / "my-token.md"), cwd=_repo(tmp_path), roots=(scratch,))


def test_validate_path_rejects_a_sibling_whose_name_starts_like_a_root(tmp_path):
	scratch = tmp_path / "scratch"
	scratch.mkdir()
	other = tmp_path / "scratch2"
	other.mkdir()
	(other / "note.md").write_text("x")
	with pytest.raises(ValueError, match="Outside this session's repo"):
		_validate_path(str(other / "note.md"), cwd=_repo(tmp_path), roots=(scratch,))


def test_validate_path_rejects_a_link_that_leads_out_of_a_scratch_folder(tmp_path):
	scratch = tmp_path / "scratch"
	scratch.mkdir()
	private = tmp_path / "private"
	private.mkdir()
	(private / "note.md").write_text("x")
	link = scratch / "link"
	if os.name == "nt":
		import _winapi
		_winapi.CreateJunction(str(private), str(link))
	else:
		link.symlink_to(private, target_is_directory=True)
	with pytest.raises(ValueError, match="Outside this session's repo"):
		_validate_path(str(link / "note.md"), cwd=_repo(tmp_path), roots=(scratch,))


@pytest.mark.skipif(os.name != "nt", reason="8.3 names are a Windows form")
def test_validate_path_accepts_the_short_windows_form(tmp_path):
	import ctypes
	scratch = tmp_path / "a long scratch folder"
	scratch.mkdir()
	(scratch / "note.md").write_text("x")
	buf = ctypes.create_unicode_buffer(1024)
	ctypes.windll.kernel32.GetShortPathNameW(str(scratch), buf, 1024)
	if "~" not in buf.value:
		pytest.skip("this volume makes no short names")
	assert _validate_path(buf.value + r"\note.md", cwd=_repo(tmp_path), roots=(scratch,)) == (scratch / "note.md").resolve()


def test_validate_path_rejects_nonexistent_file(tmp_path):
	with pytest.raises(ValueError, match="not found"):
		_validate_path("missing.txt", cwd=tmp_path)


def test_validate_path_rejects_directory(tmp_path):
	sub = tmp_path / "subdir"
	sub.mkdir()
	with pytest.raises(ValueError, match="Not a file"):
		_validate_path("subdir", cwd=tmp_path)


def test_validate_path_rejects_oversized_file(tmp_path):
	f = tmp_path / "big.bin"
	f.write_bytes(b"x" * (5 * 1024 * 1024 + 1))
	with pytest.raises(ValueError, match="too large"):
		_validate_path("big.bin", cwd=tmp_path)


@pytest.mark.parametrize("name", [".env", "service-account.json"])
def test_validate_path_rejects_denylist_exact(tmp_path, name):
	f = tmp_path / name
	f.write_text("secret")
	with pytest.raises(ValueError, match="deny list"):
		_validate_path(name, cwd=tmp_path)


@pytest.mark.parametrize("name", [
	"api_token.json",
	"my.secret",
	"cert.pem",
	"private.key",
	".env.local",
	".env.production",
	".envrc",
	"prod.env",
	"staging.env",
])
def test_validate_path_rejects_denylist_glob(tmp_path, name):
	f = tmp_path / name
	f.write_text("secret")
	with pytest.raises(ValueError, match="restricted pattern"):
		_validate_path(name, cwd=tmp_path)


@pytest.mark.parametrize("name", [
	"id_rsa",            # extensionless private key (REV-004 gap)
	"id_ed25519",
	"backup.p12",
	"cert.pfx",
	"key.ppk",
	"store.jks",
	"app.keystore",
	"vault.kdbx",
	"main.py",           # source is not shareable
	"archive.zip",
])
def test_validate_path_rejects_non_allowlisted_types(tmp_path, name):
	f = tmp_path / name
	f.write_text("content")
	with pytest.raises(ValueError, match="allowlist"):
		_validate_path(name, cwd=tmp_path)


def test_validate_path_rejects_credentials_json(tmp_path):
	f = tmp_path / "credentials.json"
	f.write_text("{}")
	with pytest.raises(ValueError, match="deny list"):
		_validate_path("credentials.json", cwd=tmp_path)


@pytest.mark.parametrize("name", [
	"report.md", "notes.txt", "run.log", "data.csv", "fix.diff", "shot.png",
])
def test_validate_path_accepts_allowlisted_types(tmp_path, name):
	f = tmp_path / name
	f.write_text("content")
	assert _validate_path(name, cwd=tmp_path) == f.resolve()


# ── send_document_human handler ───────────────────────────────────────────────


@pytest.fixture
def cfg(tmp_path):
	return Config(
		host="127.0.0.1",
		port=9876,
		timeout_seconds=60,
		log_path=str(tmp_path / "log.jsonl"),
	)


@pytest.fixture
def logger(cfg):
	return JsonlLogger(cfg.log_path)


@pytest.mark.asyncio
async def test_send_document_human_success(cfg, logger, tmp_path):
	backend = RecordingBackend()
	registry = Registry()
	handlers = build_tool_handlers(cfg, registry, backend, logger)

	f = tmp_path / "report.txt"
	f.write_text("hello world")

	result = await handlers.send_document_human(
		"report.txt",
		"Claude",
		caption="Here's the report",
		cli_session_id="s-doc-success-001",
		cwd=str(tmp_path),
		_cwd_path=tmp_path,
	)

	assert result == "ok"
	assert len(backend.sent_documents) == 1
	channel_id, sent_content, sent_url = backend.sent_documents[0]
	# channel_id is the auto-created conversation_id
	assert channel_id.startswith("conv-")
	assert Path(sent_url) == f.resolve()
	assert sent_content == "Here's the report"

	log_text = (tmp_path / "log.jsonl").read_text()
	events = [json.loads(line) for line in log_text.splitlines() if line]
	doc_events = [ev for ev in events if ev.get("event") == "document_sent"]
	assert len(doc_events) == 1
	ev = doc_events[0]
	assert ev["size_bytes"] == len(b"hello world")
	assert len(ev["sha256"]) == 64
	assert ev["caption_preview"] == "Here's the report"


@pytest.mark.asyncio
async def test_send_document_human_no_caption(cfg, logger, tmp_path):
	backend = RecordingBackend()
	registry = Registry()
	handlers = build_tool_handlers(cfg, registry, backend, logger)
	f = tmp_path / "report.txt"
	f.write_text("hello")
	result = await handlers.send_document_human(
		"report.txt",
		"Claude",
		cli_session_id="s-doc-nocap-001",
		cwd=str(tmp_path),
		_cwd_path=tmp_path,
	)
	assert result == "ok"
	assert backend.sent_documents[0][1] == "report.txt"  # filename used as content


@pytest.mark.asyncio
async def test_send_document_human_path_error_returns_error_string(cfg, logger, tmp_path):
	backend = RecordingBackend()
	registry = Registry()
	handlers = build_tool_handlers(cfg, registry, backend, logger)
	result = await handlers.send_document_human(
		"nonexistent.txt",
		"Claude",
		cli_session_id="s-doc-patherr-001",
		cwd=str(tmp_path),
		_cwd_path=tmp_path,
	)
	assert result.startswith("ERROR:")
	assert backend.sent_documents == []


@pytest.mark.asyncio
async def test_send_document_human_denylist_returns_error_string(cfg, logger, tmp_path):
	backend = RecordingBackend()
	registry = Registry()
	handlers = build_tool_handlers(cfg, registry, backend, logger)
	f = tmp_path / ".env"
	f.write_text("SECRET=very_secret")
	result = await handlers.send_document_human(
		".env",
		"Claude",
		cli_session_id="s-doc-deny-001",
		cwd=str(tmp_path),
		_cwd_path=tmp_path,
	)
	assert result.startswith("ERROR:")
	assert backend.sent_documents == []


@pytest.mark.asyncio
async def test_send_document_human_backend_error_returns_error_string(cfg, logger, tmp_path):
	class BrokenDocBackend(RecordingBackend):
		async def write_conversation_message(self, conv_id, sender_or_message, message_type=None, text=None, **kwargs):
			mt = message_type if not isinstance(sender_or_message, dict) else sender_or_message.get("type", "")
			if mt == "document":
				raise RuntimeError("telegram boom")
			return await super().write_conversation_message(conv_id, sender_or_message, message_type, text, **kwargs)

	backend = BrokenDocBackend()
	registry = Registry()
	handlers = build_tool_handlers(cfg, registry, backend, logger)
	f = tmp_path / "report.txt"
	f.write_text("hello")
	result = await handlers.send_document_human(
		"report.txt",
		"Claude",
		cli_session_id="s-doc-bknerr-001",
		cwd=str(tmp_path),
		_cwd_path=tmp_path,
	)
	assert result.startswith("ERROR:")
	assert "telegram boom" in result


@pytest.mark.asyncio
async def test_send_document_human_returns_error_when_rate_limited(cfg, logger, tmp_path):
	backend = RecordingBackend()
	registry = Registry()
	f = tmp_path / "report.txt"
	f.write_text("hello")
	limiter = RateLimiter(rate_per_minute=1)
	handlers = build_tool_handlers(cfg, registry, backend, logger, limiter)

	first = await handlers.send_document_human(
		"report.txt",
		"Claude",
		cli_session_id="s-doc-rl-001",
		cwd=str(tmp_path),
		_cwd_path=tmp_path,
	)
	result = await handlers.send_document_human(
		"report.txt",
		"Claude",
		cli_session_id="s-doc-rl-001",
		cwd=str(tmp_path),
		_cwd_path=tmp_path,
	)  # over limit — same session → same conversation bucket

	assert first == "ok"
	assert result.startswith("ERROR: rate limit exceeded")
	assert "1 messages/min" in result
	assert "60 seconds" in result  # ceil(60/1) = 60
	assert len(backend.sent_documents) == 1  # second call did not reach backend


@pytest.mark.asyncio
async def test_send_document_human_path_error_bypasses_rate_limit(cfg, logger, tmp_path):
	"""Path validation errors are always returned — rate limit is checked after validation."""
	backend = RecordingBackend()
	registry = Registry()
	f = tmp_path / "report.txt"
	f.write_text("hello")
	limiter = RateLimiter(rate_per_minute=1)
	handlers = build_tool_handlers(cfg, registry, backend, logger, limiter)
	await handlers.send_document_human(
		"report.txt",
		"Claude",
		cli_session_id="s-doc-rl-002",
		cwd=str(tmp_path),
		_cwd_path=tmp_path,
	)  # exhausts the bucket
	# Conversation is now rate-limited, but path error should still surface before the limit check.
	result = await handlers.send_document_human(
		"nonexistent.txt",
		"Claude",
		cli_session_id="s-doc-rl-002",
		cwd=str(tmp_path),
		_cwd_path=tmp_path,
	)
	assert result.startswith("ERROR:")
	assert "not found" in result



@pytest.mark.asyncio
async def test_send_document_human_title_passthrough(cfg, logger, tmp_path):
	"""title kwarg is forwarded to backend.write_conversation_message."""
	backend = RecordingBackend()
	registry = Registry()
	handlers = build_tool_handlers(cfg, registry, backend, logger)
	f = tmp_path / "report.txt"
	f.write_text("hello")
	result = await handlers.send_document_human(
		"report.txt",
		"Claude",
		title="My Session",
		cli_session_id="s-doc-title-001",
		cwd=str(tmp_path),
		_cwd_path=tmp_path,
	)
	assert result == "ok"
	# channel_messages[0] is the write_conversation_meta call's channel message;
	# channel_messages[-1] is the document write — find it by message_type.
	doc_msg = next(m for m in backend.channel_messages if m["message_type"] == "document")
	assert doc_msg["title"] == "My Session"


# ── send_document_human: content the mod read (WSL sessions) ──────────────────
# The LocalSystem service cannot see a WSL session's files, so the mod resolves
# and reads the file inside the session and passes its bytes; the server reads
# nothing from disk for such a call.

WSL_CWD = "/home/janthony/work/rpdm"


def _b64(data: bytes) -> str:
	return base64.b64encode(data).decode("ascii")


@pytest.mark.asyncio
async def test_send_document_human_uploads_content_the_mod_read(cfg, logger, tmp_path):
	backend = RecordingBackend()
	handlers = build_tool_handlers(cfg, Registry(), backend, logger)
	result = await handlers.send_document_human(
		"notes/report.md",
		"Claude",
		caption="from WSL",
		cli_session_id="s-doc-wsl-001",
		cwd=WSL_CWD,
		content_base64=_b64(b"# hello from wsl\n"),
		content_path=f"{WSL_CWD}/notes/report.md",
	)
	assert result == "ok"
	doc_msg = next(m for m in backend.channel_messages if m["message_type"] == "document")
	assert doc_msg["filename"] == "report.md"
	assert doc_msg["content_bytes"] == b"# hello from wsl\n"
	assert doc_msg["url"] is None
	assert doc_msg["content"] == "from WSL"
	events = [json.loads(line) for line in (tmp_path / "log.jsonl").read_text().splitlines() if line]
	sent = [ev for ev in events if ev.get("event") == "document_sent"]
	assert len(sent) == 1
	assert sent[0]["path"] == f"{WSL_CWD}/notes/report.md"
	assert sent[0]["size_bytes"] == len(b"# hello from wsl\n")


@pytest.mark.asyncio
@pytest.mark.parametrize("name, fragment", [
	(".env", "deny list"),
	("api-token.md", "restricted pattern"),
	("deploy.sh", "not on the shareable allowlist"),
	("README", "not on the shareable allowlist"),
])
async def test_send_document_human_content_runs_the_name_checks(cfg, logger, name, fragment):
	backend = RecordingBackend()
	handlers = build_tool_handlers(cfg, Registry(), backend, logger)
	result = await handlers.send_document_human(
		name,
		"Claude",
		cli_session_id="s-doc-wsl-names",
		cwd=WSL_CWD,
		content_base64=_b64(b"x"),
		content_path=f"{WSL_CWD}/{name}",
	)
	assert result.startswith("ERROR:")
	assert fragment in result
	assert backend.sent_documents == []


@pytest.mark.asyncio
@pytest.mark.parametrize("over", [1, 4])  # 1 encodes to the cap's own length; 4 is refused before decoding
async def test_send_document_human_content_over_the_size_cap_is_refused(cfg, logger, over):
	from server.gateway.document import _MAX_DOCUMENT_BYTES
	backend = RecordingBackend()
	handlers = build_tool_handlers(cfg, Registry(), backend, logger)
	result = await handlers.send_document_human(
		"big.log",
		"Claude",
		cli_session_id="s-doc-wsl-big",
		cwd=WSL_CWD,
		content_base64=_b64(b"x" * (_MAX_DOCUMENT_BYTES + over)),
		content_path=f"{WSL_CWD}/big.log",
	)
	assert result.startswith("ERROR: File too large")
	assert backend.sent_documents == []


@pytest.mark.asyncio
@pytest.mark.parametrize("content_base64, content_path, expected", [
	# Without strict decoding the junk would be dropped and "hello" sent.
	("aGVsbG8=!!", f"{WSL_CWD}/x.md", "ERROR: content_base64 is not valid base64"),
	(_b64(b"hello"), None, "ERROR: content_base64 needs content_path"),
	(_b64(b"hello"), "", "ERROR: content_base64 needs content_path"),
])
async def test_send_document_human_malformed_content_is_refused(cfg, logger, content_base64, content_path, expected):
	backend = RecordingBackend()
	handlers = build_tool_handlers(cfg, Registry(), backend, logger)
	result = await handlers.send_document_human(
		"x.md",
		"Claude",
		cli_session_id="s-doc-wsl-malformed",
		cwd=WSL_CWD,
		content_base64=content_base64,
		content_path=content_path,
	)
	assert result == expected
	assert backend.sent_documents == []


# ── content-type + blob-path helpers ──────────────────────────────────────────

from server.gateway.document import guess_content_type, _blob_path_from_url


def test_guess_content_type_markdown():
	assert guess_content_type("report.md") == "text/markdown"
	assert guess_content_type("a.markdown") == "text/markdown"


def test_guess_content_type_known_and_unknown():
	assert guess_content_type("data.json") == "application/json"
	assert guess_content_type("pic.png") == "image/png"
	assert guess_content_type("doc.pdf") == "application/pdf"
	assert guess_content_type("mystery.xyzzy") == "application/octet-stream"
	assert guess_content_type("server.log") == "text/plain"


def test_blob_path_from_signed_url():
	url = "https://storage.googleapis.com/my-bucket/documents/abc123/report.md?X-Goog-Signature=deadbeef"
	assert _blob_path_from_url(url) == "documents/abc123/report.md"


def test_blob_path_from_url_handles_encoded_and_missing():
	assert _blob_path_from_url("https://storage.googleapis.com/b/documents/x/a%20b.md?sig=1") == "documents/x/a b.md"
	assert _blob_path_from_url(None) is None
	assert _blob_path_from_url("https://example.com/not-a-doc/file.md") is None


def test_mod_size_cap_matches_the_server():
	"""The mod refuses a too-large WSL file before reading it, by its own copy of
	the cap (plugin/hooks/document.ts); the two must agree."""
	import re
	from server.gateway.document import _MAX_DOCUMENT_BYTES
	source = (Path(__file__).resolve().parent.parent / "plugin" / "hooks" / "document.ts").read_text(encoding="utf-8")
	match = re.search(r"export const MAX_DOCUMENT_BYTES = ([0-9* ]+)\n", source)
	assert match, "MAX_DOCUMENT_BYTES not found in plugin/hooks/document.ts"
	value = 1
	for factor in match.group(1).split("*"):
		value *= int(factor)
	assert value == _MAX_DOCUMENT_BYTES


@pytest.mark.asyncio
async def test_send_document_human_accepts_a_configured_scratch_folder(cfg, logger, tmp_path):
	scratch = tmp_path / "scratch"
	scratch.mkdir()
	(scratch / "note.md").write_text("x")
	cwd = tmp_path / "project"
	cwd.mkdir()
	backend = RecordingBackend()
	handlers = build_tool_handlers(replace(cfg, document_roots=(scratch,)), Registry(), backend, logger)
	result = await handlers.send_document_human(
		str(scratch / "note.md"), "Claude", cli_session_id="s-doc-scratch-001", cwd=str(cwd),
	)
	assert result == "ok"
	assert Path(backend.sent_documents[0][2]) == (scratch / "note.md").resolve()
