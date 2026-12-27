"""`notify-test` must not claim "sent" when a send failed. Loopback server only, no real webhooks."""
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from tablewatch import __main__ as cli
from tablewatch import notify as notify_mod


@pytest.fixture
def server():
    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            self.rfile.read(int(self.headers["Content-Length"]))
            self.send_response(404 if self.path.startswith("/bad") else 200)
            self.end_headers()

        def log_message(self, *args):
            pass

    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{srv.server_port}"
    srv.shutdown()
    srv.server_close()


def notify_test(tmp_path, monkeypatch, webhook):
    for name in ("NTFY_TOPIC", "NTFY_SERVER", "NTFY_TOKEN", "WEBHOOK_URL", "TABLEWATCH_MODE"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(notify_mod, "RETRY_DELAYS", (0, 0))
    path = tmp_path / "config.yaml"
    path.write_text(f"""settings:
  webhook_url: "{webhook}"
  data_dir: "{tmp_path}"
targets:
  - name: x
    url: https://www.opentable.com/r/x
    party_size: 2
    dates: [2099-01-01]
    earliest: "18:00"
    latest: "20:00"
""")
    monkeypatch.setattr(sys, "argv", ["tablewatch", "notify-test", "--config", str(path)])
    cli.main()


def test_refused_send_is_reported(server, tmp_path, monkeypatch, capsys):
    with pytest.raises(SystemExit) as e:
        notify_test(tmp_path, monkeypatch, f"{server}/bad/secret-token")
    assert "failed" in str(e.value)
    assert "secret-token" not in str(e.value)
    assert "sent - check your phone" not in capsys.readouterr().out


def test_accepted_send_still_succeeds_after_an_earlier_failure(server, tmp_path, monkeypatch, capsys):
    with pytest.raises(SystemExit):
        notify_test(tmp_path, monkeypatch, f"{server}/bad")
    capsys.readouterr()
    notify_test(tmp_path, monkeypatch, f"{server}/ok")
    assert "sent - check your phone" in capsys.readouterr().out
