"""A "reset" event's attempt/backoff_minutes: always answered, back-off clamped, attempt at least 1."""
import http.client
import json
import threading

import pytest

from tablewatch import server as server_mod
from tablewatch.config import Config, Settings, _parse_target
from tablewatch.server import EventHandler
from tablewatch.store import BookedStore

NOW = 1_800_000_000.0
CLEARED = "tablewatch blocked: cleared data"
STILL = "tablewatch still blocked!"


@pytest.fixture
def cfg(tmp_path):
    t = _parse_target({"name": "a", "url": "https://www.opentable.com/r/x", "party_size": 2, "next_days": 1})
    return Config(Settings(data_dir=tmp_path), [t])


@pytest.fixture
def sent(monkeypatch):
    calls = []
    monkeypatch.setattr(server_mod, "notify", lambda s, alert: calls.append(alert.title))
    return calls


class Clock:
    def __init__(self, t):
        self.t = t

    def __call__(self):
        return self.t


@pytest.fixture
def clock(monkeypatch):
    c = Clock(NOW)
    monkeypatch.setattr(server_mod._time, "time", c)
    return c


@pytest.fixture
def h(cfg, sent):
    return EventHandler(cfg, BookedStore(cfg.settings.booked_path))


def _reset(attempt=1, backoff=5, **extra):
    return {"type": "reset", "target": "a", "attempt": attempt, "backoff_minutes": backoff,
            "reason": "Access Denied", "cleared": True, **extra}


# ---- 1. never raises, always answers
WEIRD = [10**300, -10**300, 1e308, -1e308, float("inf"), float("-inf"), float("nan"), -1, -5, 0, 0.5, 2.9,
         "7", "x", "", "1e308", "inf", None, True, [], {}, [1], {"m": 1}]


@pytest.mark.parametrize("backoff", WEIRD)
def test_any_backoff_never_raises(h, clock, backoff):
    assert h.handle(_reset(1, backoff))["ok"]


@pytest.mark.parametrize("attempt", WEIRD)
def test_any_attempt_never_raises(h, clock, attempt):
    assert h.handle(_reset(attempt, 5))["ok"]


def test_missing_fields_never_raise(h, clock):
    assert h.handle({"type": "reset", "target": "a"})["ok"]
    assert h.quiet_until == NOW  # no back-off given: 0 min


# ---- 2. the quiet period is capped
@pytest.mark.parametrize("mins", [2, 5, 15, 30])
def test_normal_backoff_unchanged(h, clock, mins):
    h.handle(_reset(1, mins))
    assert h.quiet_until == NOW + mins * 60


def test_backoff_at_cap_kept(h, clock):
    h.handle(_reset(1, server_mod.MAX_RESET_BACKOFF))
    assert h.quiet_until == NOW + server_mod.MAX_RESET_BACKOFF * 60


def test_max_reset_backoff_is_60():
    assert server_mod.MAX_RESET_BACKOFF == 60


@pytest.mark.parametrize("backoff", [61, 10**9, 10**300, 1e308, 1e18, "100000"])
def test_huge_backoff_clamped(h, clock, backoff):
    h.handle(_reset(1, backoff))
    assert h.quiet_until == NOW + server_mod.MAX_RESET_BACKOFF * 60


@pytest.mark.parametrize("backoff", [-1, -30, -10**300, -1e308, 0, None, "x"])
def test_negative_or_bad_backoff_counts_as_zero(h, clock, backoff):
    h.handle(_reset(1, backoff))
    assert h.quiet_until == NOW


@pytest.mark.parametrize("backoff", [10**9, 10**300, 1e308])
def test_huge_backoff_does_not_silence_stale_alert_for_good(h, clock, backoff):
    h.handle(_reset(1, backoff))
    cap = server_mod.MAX_RESET_BACKOFF * 60
    clock.t = NOW + cap + server_mod.STALE_AFTER - 1
    assert not h.is_stale()  # still inside the (capped) back-off plus the stale margin
    clock.t = NOW + cap + server_mod.STALE_AFTER + 1
    assert h.is_stale()


@pytest.mark.parametrize("mins", [2, 30])
def test_normal_backoff_stale_timing(h, clock, mins):
    h.handle(_reset(1, mins))
    clock.t = NOW + mins * 60 + server_mod.STALE_AFTER - 1
    assert not h.is_stale()
    clock.t = NOW + mins * 60 + server_mod.STALE_AFTER + 1
    assert h.is_stale()


def test_negative_backoff_goes_stale_after_stale_after(h, clock):
    h.handle(_reset(1, -10**9))
    clock.t = NOW + server_mod.STALE_AFTER + 1
    assert h.is_stale()


# ---- 3. attempt is at least 1
@pytest.mark.parametrize("attempt,alerts", [
    (0, [CLEARED]), (-1, [CLEARED]), (-10**300, [CLEARED]), (None, [CLEARED]), ("x", [CLEARED]),
    (1, [CLEARED]), (2, [CLEARED]), (3, [STILL]), (4, []), (5, []), (6, []), (7, [STILL]), (11, [STILL]),
])
def test_attempt_alerts(h, clock, sent, attempt, alerts):
    h.handle(_reset(attempt, 5))
    assert sent == alerts


@pytest.mark.parametrize("attempt", [0, -1, -10**300, None, "x", -1e308])
def test_low_attempt_streak_is_one(h, clock, attempt):
    h.handle(_reset(attempt, 5))
    assert h.reset_streak == 1


def test_huge_attempt_does_not_raise(h, clock, sent):
    assert h.handle(_reset(10**300, 10**300))["ok"]
    assert h.quiet_until == NOW + server_mod.MAX_RESET_BACKOFF * 60


# ---- HTTP: the request is always answered
@pytest.fixture
def srv(cfg, sent):
    httpd, events = server_mod.make_server(cfg, "127.0.0.1", 0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    yield httpd.server_address[1], events
    httpd.shutdown()
    httpd.server_close()


def _post(port, body: bytes):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        conn.putrequest("POST", "/event", skip_accept_encoding=True)
        for k, v in {"X-Tablewatch": "1", "Content-Length": str(len(body))}.items():
            conn.putheader(k, v)
        conn.endheaders(body)
        r = conn.getresponse()
        return r.status, json.loads(r.read() or b"null")
    finally:
        conn.close()


# Raw JSON so the literals reach the server as-is (Infinity/NaN are accepted by Python's json module).
@pytest.mark.parametrize("backoff,attempt", [
    ("1" + "0" * 300, "1"), ("1e308", "1"), ("-1e308", "0"), ("1e999", "-5"), ("Infinity", "NaN"),
    ("-Infinity", "Infinity"), ("NaN", "1" + "0" * 300), ("null", "null"), ('"lots"', '"x"'), ("1000000000", "3"),
])
def test_http_reset_with_huge_backoff_gets_200(srv, backoff, attempt):
    port, events = srv
    body = ('{"type": "reset", "target": "a", "attempt": %s, "backoff_minutes": %s, "reason": "Access Denied", '
            '"cleared": true}' % (attempt, backoff)).encode()
    status, resp = _post(port, body)
    assert status == 200 and resp["ok"]
    assert events.quiet_until <= server_mod._time.time() + server_mod.MAX_RESET_BACKOFF * 60


def test_http_reset_then_stays_answered(srv):
    port, _ = srv
    for _ in range(3):  # the extension would resend; each must be answered
        status, resp = _post(port, json.dumps(_reset(1, 10**300)).encode())
        assert status == 200 and resp["ok"]
