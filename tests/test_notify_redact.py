"""Failed notifications must not log webhook secrets. No network: the opener is replaced."""
import logging
import urllib.error

import pytest

from tablewatch import notify as notify_mod
from tablewatch.config import Settings
from tablewatch.notify import Alert

SLACK = "https://hooks.slack.example/services/T000FAKE/B000FAKE/XXXXFAKETOKEN?x=1#frag"
DISCORD = "https://user:pa55@discord.example:8443/api/webhooks/123/FAKETOKEN"
SECRETS = ("T000FAKE", "B000FAKE", "XXXXFAKETOKEN", "FAKETOKEN", "pa55", "user:", "x=1", "frag")


def _fail(exc):
    def urlopen(req, timeout):
        raise exc
    return urlopen


@pytest.mark.parametrize("url", [SLACK, DISCORD])
@pytest.mark.parametrize("exc", [
    urllib.error.HTTPError("u", 404, "Not Found", None, None),
    urllib.error.URLError("timed out"),
    TimeoutError("timed out"),
])
def test_failed_webhook_logs_no_secret(monkeypatch, caplog, url, exc):
    monkeypatch.setattr(notify_mod._opener, "open", _fail(exc))
    with caplog.at_level(logging.WARNING, logger="tablewatch.notify"):
        notify_mod.send(Settings(webhook_url=url), Alert("t", "m"))
    assert "failed" in caplog.text
    for secret in SECRETS:
        assert secret not in caplog.text


def test_error_text_quoting_the_url_is_redacted(monkeypatch, caplog):
    bad = "hooks.slack.example/services/T000FAKE/B000FAKE/XXXXFAKETOKEN"  # no scheme
    with caplog.at_level(logging.WARNING, logger="tablewatch.notify"):
        notify_mod.send(Settings(webhook_url=bad), Alert("t", "m"))  # real urllib: "unknown url type"
    assert "failed" in caplog.text
    for secret in SECRETS:
        assert secret not in caplog.text


@pytest.mark.parametrize("url", [
    "http://127.0.0.1:9/services/T000FAKE/B000FAKE/XXXX FAKETOKEN",
    "http://127.0.0.1:9/services/T000FAKE/B000FAKE/FAKETOKEN?x=1 2",
    "http://127.0.0.1:9/services/T000FAKE/B000FAKE/FAKE\x01TOKEN",
    "http://127.0.0.1:9/services/T000FAKE/B000FAKE/FAKE\x7fTOKEN",
    "http://127.0.0.1:9/services/T000FAKE/B000FAKE/FAKETOKEN\u00e9",
    "http://user:pa55@127.0.0.1/services/T000FAKE",  # urllib: "nonnumeric port: 'pa55@127.0.0.1'"
    "http://127.0.0.1\\services\\T000FAKE\\FAKETOKEN",  # no "/": all of it parses as the host
])
def test_malformed_url_leaks_no_part_of_it(monkeypatch, caplog, url):
    """urllib rejects these before connecting, quoting only a part of the URL (path, port...)."""
    monkeypatch.setenv("no_proxy", "*")
    with caplog.at_level(logging.WARNING, logger="tablewatch.notify"):
        notify_mod.send(Settings(webhook_url=url), Alert("t", "m"))
    assert "failed (attempt 1/3)" in caplog.text
    for part in ("services", "T000", "B000", "XXXX", "FAKE", "TOKEN", "x=1", "user", "pa55", "\u00e9", "\\xe9"):
        assert part.lower() not in caplog.text.lower()


def test_network_error_still_says_why(monkeypatch, caplog):
    exc = urllib.error.URLError(ConnectionRefusedError(111, "Connection refused"))
    monkeypatch.setattr(notify_mod._opener, "open", _fail(exc))
    with caplog.at_level(logging.WARNING, logger="tablewatch.notify"):
        notify_mod.send(Settings(webhook_url=SLACK), Alert("t", "m"))
    assert "Connection refused" in caplog.text


def test_redact_keeps_host_for_debugging():
    assert notify_mod._redact(SLACK) == "https://hooks.slack.example/…"
    assert notify_mod._redact(DISCORD) == "https://discord.example:8443/…"
    assert notify_mod._redact("not a url") == "<invalid url>"


def test_redact_keeps_a_scoped_ipv6_host():
    assert notify_mod._redact("http://[fe80::1%eth0]:8080/FAKETOKEN") == "http://[fe80::1%eth0]:8080/…"


def test_proxy_refusal_keeps_its_status_but_not_the_proxys_text():
    e = urllib.error.URLError(OSError("Tunnel connection failed: 407 FAKETOKEN"))
    assert notify_mod._describe(e) == "OSError: proxy answered HTTP 407"


def test_only_real_redirects_are_called_redirects():
    def describe(code):
        return notify_mod._describe(urllib.error.HTTPError("http://x", code, "", {}, None))
    assert "redirect" not in describe(304) and "redirect" in describe(308)
