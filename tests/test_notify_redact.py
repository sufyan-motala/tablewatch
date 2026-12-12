"""Failed notifications must not log webhook secrets. No network: urlopen is replaced."""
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
    monkeypatch.setattr(notify_mod.urllib.request, "urlopen", _fail(exc))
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


def test_redact_keeps_host_for_debugging():
    assert notify_mod._redact(SLACK) == "https://hooks.slack.example/…"
    assert notify_mod._redact(DISCORD) == "https://discord.example:8443/…"
    assert notify_mod._redact("not a url") == "<invalid url>"
