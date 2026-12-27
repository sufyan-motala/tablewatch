import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest

from tablewatch import notify as notify_mod
from tablewatch.config import Settings
from tablewatch.notify import Alert


@pytest.mark.parametrize("setting", ["webhook_url", "ntfy_server"])
def test_alerts_do_not_use_the_default_urllib_user_agent(monkeypatch, setting):
    """Discord's front end answers 403 (error 1010) to "Python-urllib/x.y", so every alert was lost."""
    agents = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):  # noqa: N802
            self.rfile.read(int(self.headers["Content-Length"]))
            agents.append(self.headers.get("User-Agent", ""))
            self.send_response(204)
            self.end_headers()

        def log_message(self, *args):
            pass

    monkeypatch.setenv("no_proxy", "127.0.0.1")
    with HTTPServer(("127.0.0.1", 0), Handler) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        url = f"http://127.0.0.1:{server.server_address[1]}/hook"
        extra = {"ntfy_topic": "t"} if setting == "ntfy_server" else {}
        notify_mod.send(Settings(**{setting: url}, **extra), Alert("t", "m"))
        server.shutdown()

    assert len(agents) == 1
    assert agents[0].startswith("tablewatch")
