"""_post retries transient failures (network, 5xx, 429) a bounded number of times. No network."""
import logging
import time
import urllib.error

from tablewatch import notify as notify_mod
from tablewatch.config import Settings
from tablewatch.notify import Alert

URL = "https://hooks.slack.example/services/T000FAKE/B000FAKE/XXXXFAKETOKEN"


class _Resp:
    def close(self):
        pass


def _setup(monkeypatch, outcomes):
    calls, sleeps = [], []

    def urlopen(req, timeout):
        calls.append(req)
        out = outcomes[min(len(calls), len(outcomes)) - 1]
        if isinstance(out, Exception):
            raise out
        return _Resp()

    monkeypatch.setattr(notify_mod.urllib.request, "urlopen", urlopen)
    monkeypatch.setattr(notify_mod.time, "sleep", sleeps.append)
    return calls, sleeps


def _http(code):
    return urllib.error.HTTPError(URL, code, "x", None, None)


def test_retry_succeeds_on_second_attempt(monkeypatch):
    calls, sleeps = _setup(monkeypatch, [urllib.error.URLError("down"), None])
    notify_mod.send(Settings(webhook_url=URL), Alert("t", "m"))
    assert len(calls) == 2 and sleeps == [notify_mod.RETRY_DELAYS[0]]


def test_gives_up_after_three_with_redacted_logs(monkeypatch, caplog):
    calls, sleeps = _setup(monkeypatch, [_http(503)])
    with caplog.at_level(logging.WARNING, logger="tablewatch.notify"):
        notify_mod.send(Settings(webhook_url=URL), Alert("t", "m"))
    assert len(calls) == 3 and sleeps == list(notify_mod.RETRY_DELAYS)
    assert "giving up" in caplog.text
    for secret in ("T000FAKE", "B000FAKE", "XXXXFAKETOKEN"):
        assert secret not in caplog.text


def test_429_is_retried(monkeypatch):
    calls, _ = _setup(monkeypatch, [_http(429), None])
    notify_mod.send(Settings(webhook_url=URL), Alert("t", "m"))
    assert len(calls) == 2


def test_no_retry_on_400(monkeypatch):
    calls, sleeps = _setup(monkeypatch, [_http(400)])
    notify_mod.send(Settings(webhook_url=URL), Alert("t", "m"))
    assert len(calls) == 1 and sleeps == []


def test_notify_returns_without_blocking(monkeypatch):
    monkeypatch.setattr(notify_mod.urllib.request, "urlopen",
                        lambda req, timeout: (_ for _ in ()).throw(urllib.error.URLError("down")))
    monkeypatch.setattr(notify_mod, "RETRY_DELAYS", (0.3, 0.3))
    t = time.monotonic()
    notify_mod.notify(Settings(webhook_url=URL), Alert("t", "m"))
    assert time.monotonic() - t < 0.2
    notify_mod.flush()


def test_bad_url_config_is_not_retried(monkeypatch):
    calls, sleeps = _setup(monkeypatch, [ValueError("unknown url type")])
    notify_mod.send(Settings(webhook_url=URL), Alert("t", "m"))
    assert len(calls) == 1 and sleeps == []
