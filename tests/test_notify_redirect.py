"""A redirected notification was never delivered: it must fail, not be followed. Loopback server only."""
import logging
import threading
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest

from tablewatch import notify as notify_mod
from tablewatch.config import Settings
from tablewatch.notify import Alert


@contextmanager
def _server(code, reason=None):
    """Answer POST /hook/... with `code` and a Location on the same server; anything else with 200."""
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def _answer(self):
            self.rfile.read(int(self.headers.get("Content-Length") or 0))
            requests.append((self.command, self.path))
            self.send_response(code if self.path.startswith("/hook") else 200, reason)
            self.send_header("Location", "/login/LOCATIONSECRET?next=NEXTSECRET")
            self.send_header("Content-Length", "0")
            self.end_headers()

        do_GET = do_POST = _answer  # noqa: N815

        def log_message(self, *args):
            pass

    with HTTPServer(("127.0.0.1", 0), Handler) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            yield f"http://127.0.0.1:{server.server_address[1]}", requests
        finally:
            server.shutdown()


@pytest.mark.parametrize("setting", ["webhook_url", "ntfy_server"])
@pytest.mark.parametrize("code", [301, 302, 303, 307, 308])
def test_redirect_is_a_failure_and_not_followed(monkeypatch, caplog, code, setting):
    monkeypatch.setenv("no_proxy", "127.0.0.1")
    extra = {"ntfy_topic": "t"} if setting == "ntfy_server" else {}
    with _server(code) as (base, requests), caplog.at_level(logging.WARNING, logger="tablewatch.notify"):
        notify_mod.send(Settings(**{setting: f"{base}/hook/URLSECRET?k=QUERYSECRET"}, **extra), Alert("t", "m"))
    assert requests == [("POST", "/hook/URLSECRET?k=QUERYSECRET")]  # not followed, not retried
    assert f"notification to {base}/… failed" in caplog.text
    assert str(code) in caplog.text and "redirect" in caplog.text
    for secret in ("LOCATIONSECRET", "NEXTSECRET", "URLSECRET", "QUERYSECRET", "/login", "/hook"):
        assert secret not in caplog.text


def test_server_reason_phrase_is_not_logged(monkeypatch, caplog):
    """The reason phrase is the server's own text, and may quote the path back."""
    monkeypatch.setenv("no_proxy", "127.0.0.1")
    with _server(404, "No hook URLSECRET") as (base, _), caplog.at_level(logging.WARNING, logger="tablewatch.notify"):
        notify_mod.send(Settings(webhook_url=f"{base}/hook/URLSECRET"), Alert("t", "m"))
    assert "404" in caplog.text
    assert "URLSECRET" not in caplog.text
