"""A slots box with nothing readable in it (site markup changed) must reach the phone, not only the logs."""
import pytest

from tablewatch import server as server_mod
from tablewatch.config import Config, Settings, _parse_target
from tablewatch.notify import HIGH, LOW
from tablewatch.server import EventHandler
from tablewatch.store import BookedStore

SLOT = "2026-11-10T19:00"
SECRET = "https://www.opentable.com/r/x?token=SECRETTOKEN"
MARKUP = '<div data-test="time-slots"><span class="new-thing">7:00 PM</span></div>'
TITLE = "tablewatch can't read slots!"


@pytest.fixture
def cfg(tmp_path):
    t = _parse_target({"name": "a", "url": "https://www.opentable.com/r/x", "party_size": 2,
                       "earliest": "18:00", "latest": "21:00", "next_days": 2})
    return Config(Settings(data_dir=tmp_path), [t])


@pytest.fixture
def sent(monkeypatch):
    sent = []
    monkeypatch.setattr(server_mod, "notify", lambda s, alert: sent.append(alert))
    return sent


@pytest.fixture
def h(cfg, sent):
    return EventHandler(cfg, BookedStore(cfg.settings.booked_path))


@pytest.fixture
def clock(monkeypatch):
    now = [1_000_000.0]
    monkeypatch.setattr(server_mod._time, "time", lambda: now[0])
    return now


def unreadable(h, date="2026-11-10", target="a"):
    h.handle({"type": "check", "target": target, "date": date, "container_found": True, "shown": 0,
              "shown_times": [], "acceptable": [], "slot": "", "html": MARKUP, "url": SECRET})


def readable(h):
    h.handle({"type": "check", "target": "a", "date": "2026-11-10", "container_found": True, "shown": 1,
              "shown_times": ["2026-11-10T22:00"], "acceptable": [], "slot": "", "url": SECRET})


def no_box(h):  # fully booked, or a page that didn't render the box: ambiguous, never counted
    h.handle({"type": "check", "target": "a", "date": "2026-11-10", "container_found": False, "shown": 0,
              "shown_times": [], "acceptable": [], "slot": "", "url": SECRET})


def titles(sent):
    return [a.title for a in sent]


def test_unreadable_box_alerts_after_two_in_a_row(h, sent, clock):
    unreadable(h)
    assert titles(sent) == []  # one half-rendered page pages nobody
    unreadable(h)
    [alert] = sent
    assert alert.title == TITLE and alert.priority == HIGH and alert.tags == ["construction"]
    assert "extension/sites/opentable.js" in alert.message and "logs" in alert.message
    assert "OpenTable" in alert.message


def test_alert_has_no_url_or_markup(h, sent, clock):
    unreadable(h); unreadable(h)
    [alert] = sent
    assert not alert.click and not alert.actions
    assert "SECRETTOKEN" not in alert.message and "http" not in alert.message
    assert "new-thing" not in alert.message  # the markup is in the logs, not the notification


def test_rate_limited(h, sent, clock):
    for _ in range(10):
        unreadable(h)
        clock[0] += 60
    assert titles(sent) == [TITLE]
    clock[0] += server_mod.DRIFT_ALERT_EVERY
    unreadable(h)
    assert titles(sent) == [TITLE, TITLE]


def test_readable_check_in_between_resets_streak(h, sent, clock):
    unreadable(h); readable(h); unreadable(h); readable(h)
    assert titles(sent) == []


def test_reading_again_alert_only_after_drift_alert(h, sent, clock):
    readable(h)
    assert titles(sent) == []  # never alerted: no all-clear either
    unreadable(h); unreadable(h); readable(h)
    assert titles(sent) == [TITLE, "tablewatch reading slots again"]
    assert sent[-1].priority == LOW
    readable(h)
    assert len(sent) == 2  # all-clear once


def test_no_box_is_not_drift(h, sent, clock):
    for _ in range(20):
        no_box(h)
    assert titles(sent) == []
    unreadable(h); no_box(h); unreadable(h)  # no-box checks neither count nor clear the streak
    assert titles(sent) == [TITLE]


def test_empty_box_without_markup_is_neutral(h, sent, clock):
    unreadable(h)
    h.handle({"type": "check", "target": "a", "date": "2026-11-10", "container_found": True, "shown": 0})
    unreadable(h)
    assert titles(sent) == [TITLE]


def test_broken_page_is_not_drift(h, sent, clock):
    for _ in range(3):
        h.handle({"type": "check", "target": "a", "date": "2026-11-10", "broken": "Access Denied",
                  "container_found": False, "html": MARKUP})
    assert titles(sent) == []


def test_streak_is_per_target_and_date(h, sent, clock):
    # One unreadable (e.g. half-rendered) page on each of several dates in a round is no drift...
    unreadable(h, "2026-11-10"); unreadable(h, "2026-11-11"); unreadable(h, "2026-11-12")
    unreadable(h, "2026-11-10", target="unknown"); unreadable(h, "2026-11-10", target="unknown")
    assert titles(sent) == []
    # ...but the same date unreadable again next round is, even with other dates checked in between.
    unreadable(h, "2026-11-11")
    assert titles(sent) == [TITLE]
    assert "a 2026-11-11" in sent[0].message


def test_readable_anywhere_clears_every_streak(h, sent, clock):
    unreadable(h, "2026-11-10"); unreadable(h, "2026-11-11")
    readable(h)
    unreadable(h, "2026-11-10"); unreadable(h, "2026-11-11")
    assert titles(sent) == []


def test_streak_keys_are_capped(h, sent, clock, monkeypatch):
    monkeypatch.setattr(server_mod, "DRIFT_KEYS", 3)
    for d in range(1, 10):
        unreadable(h, f"2026-11-{d:02}")
    assert len(h.unreadable) == 3 and titles(sent) == []
