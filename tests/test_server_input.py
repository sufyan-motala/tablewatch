"""Malformed / hostile input to the HTTP server and EventHandler: never crash, never hang."""
import http.client
import json
import threading

import pytest

from tablewatch import server as server_mod
from tablewatch.config import Config, Settings, _parse_target
from tablewatch.server import EventHandler, clean_event
from tablewatch.store import BookedStore


@pytest.fixture
def cfg(tmp_path):
    t = _parse_target({"name": "a", "url": "https://www.opentable.com/r/x", "party_size": 2, "next_days": 1})
    return Config(Settings(data_dir=tmp_path), [t])


@pytest.fixture
def sent(monkeypatch):
    calls = []
    monkeypatch.setattr(server_mod, "notify", lambda s, alert: calls.append(alert.title))
    return calls


@pytest.fixture
def srv(cfg, sent):
    httpd, events = server_mod.make_server(cfg, "127.0.0.1", 0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    yield httpd.server_address[1], events
    httpd.shutdown()
    httpd.server_close()


def _post(port, body: bytes, headers=None, method="POST", path="/event"):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        conn.putrequest(method, path, skip_accept_encoding=True)
        for k, v in {"X-Tablewatch": "1", "Content-Length": str(len(body)), **(headers or {})}.items():
            conn.putheader(k, v)
        conn.endheaders(body)
        r = conn.getresponse()
        return r.status, json.loads(r.read() or b"null")
    finally:
        conn.close()


def test_bind_default_is_localhost():
    import inspect
    assert inspect.signature(server_mod.make_server).parameters["host"].default == "127.0.0.1"
    assert inspect.signature(server_mod.serve).parameters["host"].default == "127.0.0.1"


@pytest.mark.parametrize("body", [b"[1, 2]", b'"hi"', b"null", b"3", b"\xff\xfe{", b"{bad"])
def test_non_object_or_undecodable_body_is_400(srv, body):
    port, events = srv
    status, resp = _post(port, body)
    assert status == 400 and "error" in resp
    assert events.last_seen is None  # a rejected body is not browser activity


@pytest.mark.parametrize("length", ["abc", "-1", ""])
def test_bad_content_length_is_400(srv, length):
    port, _ = srv
    status, _ = _post(port, b"{}", headers={"Content-Length": length})
    assert status == 400


def test_oversized_body_is_413_without_reading_it(srv):
    port, events = srv
    # Claims a huge body but sends nothing: the server must answer at once, not wait for it.
    status, _ = _post(port, b"", headers={"Content-Length": str(server_mod.MAX_BODY + 1)})
    assert status == 413 and events.last_seen is None


def test_body_at_limit_is_accepted(srv):
    port, _ = srv
    pad = "x" * (server_mod.MAX_BODY - 100)
    body = json.dumps({"type": "log", "message": pad}).encode()
    assert len(body) <= server_mod.MAX_BODY
    status, resp = _post(port, body)
    assert status == 200 and resp["ok"]


def test_web_origin_rejected_extension_origin_allowed(srv):
    port, _ = srv
    body = json.dumps({"type": "hello"}).encode()
    assert _post(port, body, headers={"Origin": "https://evil.example"})[0] == 403
    assert _post(port, body, headers={"Origin": "null"})[0] == 403
    assert _post(port, body, headers={"Origin": "chrome-extension://abcdefghijklmnop"})[0] == 200
    assert _post(port, body, headers={"Origin": "http://127.0.0.1:8765"})[0] == 200
    assert _post(port, body)[0] == 200  # no Origin (curl, tests)


def test_unknown_path_and_method(srv):
    port, _ = srv
    assert _post(port, b"{}", path="/event/../plan")[0] == 404
    assert _post(port, b"{}", path="/plan")[0] == 404  # POST only on /event
    assert _post(port, b"", method="GET", path="/../../etc/passwd")[0] == 404


def test_unknown_event_type_is_rejected_not_crashing(srv):
    port, _ = srv
    for ev in ({"type": "nope"}, {"type": ["x"]}, {}):
        status, resp = _post(port, json.dumps(ev).encode())
        assert status == 200 and resp["ok"] is False


def test_clean_event_coerces_types():
    ev = clean_event({"type": "check", "target": ["a"], "slot": 123, "attempt": "x", "backoff_minutes": "7",
                      "acceptable": "19:00", "agreed": ["bad", {"label": "ok", "checked": True}],
                      "message": "m" * 100_000, "extra": {"kept": 1}})
    assert ev["target"] == "['a']" and ev["slot"] == "123"
    assert ev["attempt"] == 0 and ev["backoff_minutes"] == 7
    assert ev["acceptable"] == [] and ev["agreed"] == [{"label": "ok", "checked": True}]
    assert len(ev["message"]) <= server_mod.MAX_STR + 20
    assert ev["extra"] == {"kept": 1}
    assert clean_event({"type": "x", "slot": None})["slot"] is None


@pytest.mark.parametrize("ev", [
    {"type": "check", "target": "a", "slot": 5, "container_found": True, "boxes": 3, "shown": "many",
     "acceptable": "no", "shown_times": 7},
    {"type": "reset", "target": "a", "attempt": "x", "backoff_minutes": None},
    {"type": "booking_page", "target": "a", "agreed": ["x", 1, None], "charge": {"x": 1}},
    {"type": "warn", "target": {"a": 1}, "date": 20261211},
    {"type": "found", "target": ["a"], "slot": ["x"]},
    {"source": "extension", "type": "recovered", "quiet_minutes": {"x": 1}},
])
def test_wrong_field_types_never_raise(cfg, sent, ev):
    h = EventHandler(cfg, BookedStore(cfg.settings.booked_path))
    assert "ok" in h.handle(ev)


def test_non_string_acceptable_items_do_not_break_later_checks(cfg, sent):
    h = EventHandler(cfg, BookedStore(cfg.settings.booked_path))
    good = "2026-12-11T19:00:00"
    check = {"type": "check", "target": "a", "date": "2026-12-11", "container_found": True, "shown": 1}
    assert h.handle({**check, "acceptable": [5, None, ["x"], {"y": 1}, good]})["ok"]
    assert ("offered", "a", good) in h.alerted  # the readable slot still counts
    assert h.handle({**check, "acceptable": []})["ok"]
    assert h.alerted == set()


def test_booking_page_charge_notice_is_logged_and_clipped(cfg, sent, caplog):
    h = EventHandler(cfg, BookedStore(cfg.settings.booked_path))
    with caplog.at_level("WARNING", "tablewatch.browser"):
        h.handle({"type": "booking_page", "target": "a", "charge": None})
        assert "mentions a charge" not in caplog.text
        h.handle({"type": "booking_page", "target": "a", "charge": "Total due today: $85.00 " + "x" * 100_000})
    [msg] = [r.getMessage() for r in caplog.records if "mentions a charge" in r.getMessage()]
    assert "Total due today: $85.00" in msg
    assert len(msg) < server_mod.MAX_STR + 300
    assert sent == []  # logged only; the extension's "failed" event sends the alert


def test_booked_with_bad_slot_still_records_the_booking(cfg, sent):
    h = EventHandler(cfg, BookedStore(cfg.settings.booked_path))
    assert h.handle({"type": "booked", "target": "a", "slot": "garbage", "href": "h"})["booked"]
    assert sent == ["Booked a!"]


def test_bad_event_over_http_gets_a_response(srv):
    port, events = srv
    status, resp = _post(port, json.dumps({"type": "reset", "target": "a", "attempt": "x"}).encode())
    assert status == 200 and resp["ok"]


# ---- hardening: extension id, socket timeout, ledger lock
@pytest.fixture
def srv_pinned(cfg, sent):
    cfg.settings.extension_id = "abcdefghijklmnopabcdefghijklmnop"
    httpd, events = server_mod.make_server(cfg, "127.0.0.1", 0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    yield httpd.server_address[1], events
    httpd.shutdown()
    httpd.server_close()


def test_pinned_extension_id_only(srv_pinned):
    port, _ = srv_pinned
    body = json.dumps({"type": "hello"}).encode()
    mine = "chrome-extension://abcdefghijklmnopabcdefghijklmnop"
    assert _post(port, body, headers={"Origin": mine})[0] == 200
    assert _post(port, body, headers={"Origin": mine + "/"})[0] == 200
    assert _post(port, body, headers={"Origin": "chrome-extension://zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"})[0] == 403
    assert _post(port, body, headers={"Origin": mine + ".evil.example"})[0] == 403
    assert _post(port, body, headers={"Origin": "https://evil.example"})[0] == 403
    assert _post(port, body, headers={"Origin": "http://127.0.0.1:8765"})[0] == 200
    assert _post(port, body)[0] == 200


def test_extension_id_from_env_and_yaml(tmp_path, monkeypatch):
    from tablewatch.config import load_config
    p = tmp_path / "c.yaml"
    yaml_id, env_id = "a" * 32, "p" * 32
    p.write_text(f"settings:\n  extension_id: {yaml_id}\ntargets:\n  - {{name: a, url: 'https://www.opentable.com/r/x', party_size: 2, next_days: 1}}\n")
    monkeypatch.delenv("TABLEWATCH_EXTENSION_ID", raising=False)
    assert load_config(p).settings.extension_id == yaml_id
    monkeypatch.setenv("TABLEWATCH_EXTENSION_ID", f"{env_id} ")  # stray whitespace from .env is stripped
    assert load_config(p).settings.extension_id == env_id


@pytest.mark.parametrize("bad", ["id", "a" * 31, "a" * 33, "q" * 32, "A" * 32, "a" * 16 + " " + "a" * 15])
def test_bad_extension_id_stops_startup(tmp_path, monkeypatch, bad):
    from tablewatch.config import load_config
    p = tmp_path / "c.yaml"
    p.write_text("targets:\n  - {name: a, url: 'https://www.opentable.com/r/x', party_size: 2, next_days: 1}\n")
    monkeypatch.setenv("TABLEWATCH_EXTENSION_ID", bad)
    with pytest.raises(ValueError, match="extension_id"):
        load_config(p)


def test_stalled_connection_is_dropped(cfg, sent, monkeypatch):
    import socket
    import time
    monkeypatch.setattr(server_mod, "REQUEST_TIMEOUT", 0.3)
    httpd, _ = server_mod.make_server(cfg, "127.0.0.1", 0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        s = socket.create_connection(("127.0.0.1", httpd.server_address[1]))
        s.settimeout(3)
        s.sendall(b"POST /event HTTP/1.1\r\nHost: localhost\r\n")  # never finishes the headers
        t0 = time.time()
        assert s.recv(1024) == b""  # server closed it
        assert time.time() - t0 < 2
        s.close()
    finally:
        httpd.shutdown()
        httpd.server_close()


@pytest.mark.parametrize("path", ["/plan", "/status"])
def test_ledger_reads_take_the_writer_lock(srv, path):
    port, events = srv
    result = []

    def get():
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
        conn.request("GET", path, headers={"X-Tablewatch": "1"})
        result.append(conn.getresponse().status)
        conn.close()

    with events.lock:  # a writer is mid-update
        th = threading.Thread(target=get)
        th.start()
        th.join(0.5)
        assert th.is_alive() and not result, f"{path} read the ledger without the lock"
    th.join(5)
    assert result == [200]
