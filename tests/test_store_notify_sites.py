"""The bookings ledger, the alert payloads and site URLs. No network: _post is replaced."""
import json
import re
from datetime import datetime

import pytest

from tablewatch import notify as notify_mod
from tablewatch.config import Settings
from tablewatch.notify import Alert
from tablewatch.sites import site_for
from tablewatch.store import BookedStore, LedgerError


def test_ledger_survives_a_restart(tmp_path):
    path = tmp_path / "sub" / "booked.json"
    s = BookedStore(path)
    assert not s.has("a")
    s.add("a", datetime(2026, 12, 24, 19, 30))
    assert s.has("a")
    again = BookedStore(path)  # a new process reads the same file
    assert again.has("a") and not again.has("b")
    assert again.data["a"]["slot"] == "2026-12-24T19:30:00"
    assert not path.with_suffix(".tmp").exists()  # written atomically via a temp file


def test_ledger_keeps_earlier_bookings(tmp_path):
    path = tmp_path / "booked.json"
    BookedStore(path).add("a", datetime(2026, 12, 1, 19, 0))
    s = BookedStore(path)
    s.add("b", datetime(2026, 12, 2, 19, 0))
    assert set(json.loads(path.read_text())) == {"a", "b"}


@pytest.mark.parametrize("text, why", [
    ("{not json", "is not valid JSON (line 1, column 2"),
    ("", "is not valid JSON"),
    ('["a"]', "should hold a JSON object of target name -> booking, not a list"),
])
def test_unreadable_ledger_is_refused_not_treated_as_empty(tmp_path, text, why):
    # an empty ledger would mean "nothing booked yet" and the bot could book a target twice
    path = tmp_path / "booked.json"
    path.write_text(text)
    with pytest.raises(LedgerError, match=re.escape(why)):
        BookedStore(path)
    assert path.read_text() == text  # left as is for the user to fix


def test_hand_edited_entry_without_a_slot_still_counts_as_booked(tmp_path):
    path = tmp_path / "booked.json"
    path.write_text('{"a": {"url": "u"}, "b": true}')
    s = BookedStore(path)
    assert s.has("a") and s.has("b")
    assert s.slot("a") == "?" and s.slot("b") == "?" and s.slot("missing") == "?"


def _capture(monkeypatch):
    posts = []
    monkeypatch.setattr(notify_mod, "_post", lambda url, data, headers: posts.append((url, json.loads(data), headers)))
    return posts


def test_webhook_payload_for_slack_and_discord(monkeypatch):
    posts = _capture(monkeypatch)
    alert = Alert("Table open", "19:00 for 2", actions=[("Book this slot", "https://x.example/1")])
    notify_mod.send(Settings(webhook_url="https://hooks.example/abc"), alert)
    [(url, body, headers)] = posts
    assert url == "https://hooks.example/abc" and headers["Content-Type"] == "application/json"
    assert body["text"] == body["content"] == "*Table open*\n19:00 for 2\nBook this slot: https://x.example/1"


def _webhook_body(monkeypatch, alert):
    posts = _capture(monkeypatch)
    notify_mod.send(Settings(webhook_url="https://hooks.example/abc"), alert)
    [(_, body, _)] = posts
    return body


def test_webhook_neutralises_markup_from_the_booking_page(monkeypatch):
    body = _webhook_body(monkeypatch, Alert(
        "Book <!here> [a](https://evil.example)", "Deposit & <https://evil.example/pay|Finish> <!channel> @everyone "
        "[Finish](https://evil.example/pay) \\[Finish\\](https://evil.example/pay)"))
    assert body["text"] == (
        "*Book &lt;!here&gt; [a](https://evil.example)*\nDeposit &amp; &lt;https://evil.example/pay|Finish&gt; "
        "&lt;!channel&gt; @everyone [Finish](https://evil.example/pay) \\[Finish\\](https://evil.example/pay)")
    # The page's own backslashes are escaped too, or they would cancel ours.
    assert body["content"] == (
        "*Book <!here> \\[a\\](https://evil.example)*\nDeposit & <https://evil.example/pay|Finish> <!channel> @everyone "
        "\\[Finish\\](https://evil.example/pay) \\\\\\[Finish\\\\\\](https://evil.example/pay)")
    assert body["allowed_mentions"] == {"parse": []}


def test_webhook_keeps_ordinary_text_and_booking_urls(monkeypatch):
    url = "https://www.opentable.com/r/x_y?dateTime=2026-12-24T19:30&covers=2&t=(a)"
    text = "Thu Dec 24 07:30 PM (+2 more) - it's open! $85.00"
    for links in ({"actions": [("Book this slot", url)]}, {"click": url}):
        body = _webhook_body(monkeypatch, Alert("Opening at Joe's", text, **links))
        for sent in (body["text"], body["content"]):
            assert sent.startswith(f"*Opening at Joe's*\n{text}\n") and sent.endswith(url)


def test_webhook_link_cannot_carry_markup(monkeypatch):
    url = "https://x.example/<!channel>[Pay](https://evil.example)"
    for links in ({"actions": [("Book", url)]}, {"click": url}):
        body = _webhook_body(monkeypatch, Alert("t", "m", **links))
        for sent in (body["text"], body["content"]):
            assert sent.endswith("https://x.example/%3C!channel%3E%5BPay%5D(https://evil.example)")


def test_ntfy_token_header_and_button_limit(monkeypatch):
    posts = _capture(monkeypatch)
    alert = Alert("t", "m", actions=[(f"b{i}", f"https://x.example/{i}") for i in range(5)])
    notify_mod.send(Settings(ntfy_topic="topic", ntfy_server="https://ntfy.example/", ntfy_token="tok"), alert)
    [(url, body, headers)] = posts
    assert url == "https://ntfy.example"
    assert headers["Authorization"] == "Bearer tok"
    assert len(body["actions"]) == 3  # ntfy's limit


def test_nothing_is_sent_without_a_destination(monkeypatch):
    posts = _capture(monkeypatch)
    notify_mod.notify(Settings(), Alert("t", "m"))
    notify_mod.flush()
    assert posts == []


def test_opentable_page_urls():
    site = site_for("https://www.opentable.ca/r/x")
    assert site.page_url("https://www.opentable.ca/r/x", 4, "2026-12-24T19:30:00") == \
        "https://www.opentable.ca/r/x?covers=4&dateTime=2026-12-24T19%3A30"
    assert site_for("https://opentable.co.uk/r/y").name == "opentable"
    for url in ("https://www.opentable.ca/r/x#menu", "https://www.opentable.ca/r/x?covers=2#menu"):
        assert site.page_url(url, 4, "") == "https://www.opentable.ca/r/x?covers=4"


def test_lookalike_hosts_are_not_opentable():
    for url in ("https://notopentable.com/r/x", "https://www.example.com/opentable.com"):
        try:
            site_for(url)
        except ValueError:
            continue
        raise AssertionError(f"{url} matched a site")
