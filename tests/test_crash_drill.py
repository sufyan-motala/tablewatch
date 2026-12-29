"""SIGKILL the real server process around a booking, restart it, and check that the booking is neither
forgotten nor made again, and that the user hears about it. Everything is on 127.0.0.1: a fake webhook, and
this file in the extension's place (like the extension, it resends an event until the server answers 200)."""
import http.client
import json
import os
import re
import signal
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest

SLOT = "2099-01-05T19:00"
BOOKED = {"type": "booked", "target": "a", "slot": SLOT}
UNKNOWN = {"type": "failed", "unknown": True, "late": True, "target": "a", "slot": SLOT, "clicked_at": 1,
           "message": "no confirmation was seen"}
CHECK = {"type": "check", "target": "a", "date": SLOT[:10], "container_found": True, "shown": 1,
         "shown_times": [SLOT], "acceptable": [SLOT], "slot": SLOT}

# Runs the real CLI, and kills it at the point named in DIE_AT.
RUNNER = """
import os, pathlib, signal, sys
from tablewatch import __main__, store
die = lambda: os.kill(os.getpid(), signal.SIGKILL)
at, add, replace = os.environ["DIE_AT"], store.BookedStore.add, pathlib.Path.replace
def patched_add(self, *a):
    if at == "submitted": die()
    add(self, *a)
    if at == "recorded": die()
def patched_replace(self, target):
    if at == "half-written" and pathlib.Path(target).name == "booked.json": die()
    return replace(self, target)
store.BookedStore.add, pathlib.Path.replace = patched_add, patched_replace
__main__.main()
"""


class Sink:
    """The webhook. While `hang` is set, requests get no answer and don't count as delivered."""

    def __init__(self):
        self.texts, self.tried, self.hang = [], threading.Event(), False
        sink = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):  # noqa: N802
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                sink.tried.set()
                if sink.hang:
                    return  # connection closed without an answer: a retryable failure
                sink.texts.append(body["text"])
                self.send_response(200)
                self.end_headers()

            def log_message(self, *a):
                pass

        self.httpd = HTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}/hook"
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def count(self, text):
        return sum(text in t for t in self.texts)


class Server:
    def __init__(self, tmp_path, sink):
        self.data = tmp_path / "data"
        self.config = tmp_path / "config.yaml"
        self.config.write_text(json.dumps({  # JSON is YAML
            "settings": {"mode": "book", "timezone": "UTC", "webhook_url": sink.url, "data_dir": str(self.data)},
            "targets": [{"name": n, "url": f"https://www.opentable.com/r/{n}", "party_size": 2, "next_days": 1}
                        for n in ("a", "b")]}))
        self.proc = None

    def start(self, die_at=""):
        env = {k: v for k, v in os.environ.items()
               if not k.startswith(("TABLEWATCH_", "NTFY_", "WEBHOOK")) and k.lower() != "http_proxy"}
        self.proc = subprocess.Popen([sys.executable, "-c", RUNNER, "serve", "--config", str(self.config),
                                      "--port", "0"], env=env | {"DIE_AT": die_at, "LOG_LEVEL": "INFO"},
                                     stderr=subprocess.PIPE, text=True)
        for line in self.proc.stderr:
            if m := re.search(r"server on http://127.0.0.1:(\d+)", line):
                self.port = int(m[1])
                break
        else:
            raise AssertionError("the server didn't start")
        threading.Thread(target=self.proc.stderr.read, daemon=True).start()  # never let the pipe fill up

    def request(self, method, path, body=None):
        """(status, json), or None if the server died without answering."""
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        try:
            c.request(method, path, json.dumps(body) if body else None, {"X-Tablewatch": "1"})
            r = c.getresponse()
            return r.status, json.loads(r.read())
        except (OSError, http.client.HTTPException):
            return None
        finally:
            c.close()

    def event(self, ev):
        r = self.request("POST", "/event", ev)
        return r and r[0]

    def planned(self):
        return {c["target"] for c in self.request("GET", "/plan")[1]["checks"]}

    def kill(self):
        self.proc.send_signal(signal.SIGKILL)
        self.proc.wait(10)


def until(what, timeout=15):
    end = time.monotonic() + timeout
    while not what():
        assert time.monotonic() < end, "timed out"
        time.sleep(0.05)


@pytest.fixture
def sink():
    s = Sink()
    yield s
    s.httpd.shutdown()
    s.httpd.server_close()


@pytest.fixture
def server(tmp_path, sink):
    s = Server(tmp_path, sink)
    yield s
    if s.proc:
        s.kill()


def test_killed_after_slot_found(server, sink):
    server.start()
    assert server.event(CHECK) == 200
    server.kill()
    server.start()
    assert server.planned() == {"a", "b"}  # nothing booked: still watched
    assert server.event(BOOKED) == 200  # the browser went on without the server, and reports now
    assert server.planned() == {"b"}
    until(lambda: sink.count("Booked a!") == 1)


@pytest.mark.parametrize("die_at", ["submitted", "half-written", "recorded"])
def test_killed_while_recording(server, sink, die_at):
    server.start(die_at)
    assert server.event(BOOKED) is None  # died before answering: the extension keeps the event
    server.proc.wait(10)
    server.start()
    assert server.event(BOOKED) == 200
    assert server.planned() == {"b"}
    until(lambda: sink.count("Booked a!") >= 1)
    server.kill()
    server.start()
    assert server.planned() == {"b"}


@pytest.mark.parametrize("ev, title", [(BOOKED, "Booked a!"), (UNKNOWN, "Check your reservations: a")])
def test_killed_before_the_notification_is_sent(server, sink, ev, title):
    server.start()
    sink.hang = True
    assert server.event(ev) == 200  # answered: the extension won't send it again
    assert sink.tried.wait(10)
    server.kill()
    sink.hang = False
    server.start()
    until(lambda: sink.count(title) == 1)
    until(lambda: json.loads((server.data / "alerts.json").read_text()) == {})
    server.kill()
    server.start()  # sent once: not again on every restart
    server.event({"type": "hello"})
    time.sleep(1)
    assert sink.count(title) == 1


def test_full_disk_at_record_time(server, sink):
    server.start()
    tmp = server.data / "booked.tmp"
    tmp.symlink_to("/dev/full")  # every write to it: "No space left on device"
    # Not a 200: the extension keeps the event, and with it the target out of every plan.
    assert server.event(BOOKED) == 507
    assert server.planned() == {"b"}
    until(lambda: sink.count("Couldn't save it") == 1)
    assert server.event(BOOKED) == 507
    tmp.unlink()  # the user makes room
    assert server.event(BOOKED) == 200  # the next resend saves it
    server.kill()
    server.start()
    assert server.planned() == {"b"}
    assert sink.count("Booked a!") == 1
