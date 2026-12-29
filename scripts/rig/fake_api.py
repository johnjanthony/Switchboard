"""A stand-in for the Messages API: fake_api.py <port> <folder>

It answers every request with one short line. <folder>/modes.json makes a model fail: it
maps a part of the model's name to an HTTP status, {"haiku": 400}, and is read each time."""
from __future__ import annotations

import json
import sys
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

MODES = Path(sys.argv[2]) / "modes.json"
KINDS = {400: "invalid_request_error", 404: "not_found_error", 529: "overloaded_error"}


class Api(BaseHTTPRequestHandler):
	protocol_version = "HTTP/1.1"

	def log_message(self, *args) -> None:
		pass

	def _json(self, status: int, body: dict) -> None:
		raw = json.dumps(body).encode()
		self.send_response(status)
		self.send_header("content-type", "application/json")
		self.send_header("content-length", str(len(raw)))
		self.end_headers()
		self.wfile.write(raw)

	def _error(self, status: int) -> None:
		self._json(status, {"type": "error", "error": {"type": KINDS.get(status, "api_error"), "message": f"stand-in {status}"}})

	def do_GET(self) -> None:
		self._error(404)

	def do_POST(self) -> None:
		body = json.loads(self.rfile.read(int(self.headers.get("content-length") or 0)) or b"{}")
		if "count_tokens" in self.path:
			return self._json(200, {"input_tokens": 10})
		if "/v1/messages" not in self.path:
			return self._error(404)
		model = body.get("model", "")
		status = next((s for part, s in json.loads(MODES.read_text()).items() if part in model), 200)
		if status != 200:
			return self._error(status)
		# A request for a session's title wants an object.
		text = '{"title": "Stand-in"}' if (body.get("output_config") or {}).get("format") else "Hello."
		usage = {"input_tokens": 10, "output_tokens": 5, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0}
		message = {
			"id": f"msg_{uuid.uuid4().hex[:20]}", "type": "message", "role": "assistant", "model": model, "content": [],
			"stop_reason": None, "stop_sequence": None, "usage": usage,
		}
		if not body.get("stream"):
			return self._json(200, {**message, "content": [{"type": "text", "text": text}], "stop_reason": "end_turn"})
		self.send_response(200)
		self.send_header("content-type", "text/event-stream")
		self.send_header("connection", "close")
		self.end_headers()
		for event in (
			{"type": "message_start", "message": message},
			{"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
			{"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": text}},
			{"type": "content_block_stop", "index": 0},
			{"type": "message_delta", "delta": {"stop_reason": "end_turn", "stop_sequence": None}, "usage": usage},
			{"type": "message_stop"},
		):
			self.wfile.write(f"event: {event['type']}\ndata: {json.dumps(event)}\n\n".encode())
		self.close_connection = True


ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1])), Api).serve_forever()
