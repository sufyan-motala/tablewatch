"""The notifier is down for longer than one round of attempts while a booking is reported. The server keeps
running, so the alert must go out once the notifier is back, not at some later restart. No network."""
import json
import time
import urllib.error
from datetime import datetime, timedelta
from datetime import time as clock

import pytest

from tablewatch import notify as notify_mod
from tablewatch.config import Config, Settings, Target
from tablewatch.server import EventHandler
from tablewatch.store import BookedStore

SLOT = "2099-01-05T19:00"
STAMP = "%a %b %d %I:%M %p"
BOOKED = {"type": "booked", "late": True, "target": "a", "slot": SLOT}
UNKNOWN = {"type": "failed", "unknown": True, "late": True, "target": "a", "slot": SLOT, "clicked_at": 1,
           "message": "no confirmation was seen"}
EVENTS = pytest.mark.parametrize("ev, title", [(BOOKED, "Booked a!"), (UNKNOWN, "Check your reservations: a")])


class Channel:
    def __init__(self):
        self.down, self.tried, self.texts = True, 0, []

    def open(self, req, timeout):
        self.tried += 1
        if self.down:
            raise urllib.error.URLError("down")
        self.texts.append(json.loads(req.data)["text"])
        return self

    def close(self):
        pass


@pytest.fixture
def channel(monkeypatch):
    c = Channel()
    monkeypatch.setattr(notify_mod._opener, "open", c.open)
    return c


@pytest.fixture
def minutes(monkeypatch):
    """minutes(events, n): the watchdog's next n minutes."""
    ahead, real = [0], time.time
    monkeypatch.setattr(time, "time", lambda: real() + ahead[0])

    def run(events, n):
        for _ in range(n):
            ahead[0] += 60
            events.check_stale()
            notify_mod.flush()
    return run


@pytest.fixture
def events(tmp_path):
    cfg = Config(Settings(webhook_url="https://hooks.example/fake", mode="book"),
                 [Target("a", "https://www.opentable.com/r/a", 2, clock(17), clock(21), clock(19))])
    return EventHandler(cfg, BookedStore(tmp_path / "booked.json"))


def unsent(events):
    return json.loads(events.unsent.path.read_text())


@EVENTS
def test_sent_once_when_the_notifier_is_back(events, channel, minutes, ev, title):
    events.handle(ev)
    notify_mod.flush()
    assert channel.texts == [] and len(unsent(events)) == 1
    minutes(events, 3)  # still down
    channel.down = False
    minutes(events, 60)
    assert [title in t for t in channel.texts] == [True]
    assert unsent(events) == {}


def test_sent_when_the_notifier_was_down_at_startup(events, channel, minutes):
    events.handle(BOOKED)
    notify_mod.flush()
    again = EventHandler(events.cfg, BookedStore(events.booked.path))  # restarted, the network isn't up yet
    again.resend_alerts()
    notify_mod.flush()
    channel.down = False
    minutes(again, 60)
    assert len(channel.texts) == 1 and unsent(again) == {}


def test_a_notifier_that_never_answers_is_not_tried_forever(events, channel, minutes):
    """It may have delivered every one of them (a timeout), so each try can be a repeat on the phone."""
    events.handle(BOOKED)
    notify_mod.flush()
    minutes(events, 24 * 60)
    tried = channel.tried
    assert tried <= 18
    minutes(events, 24 * 60)
    assert channel.tried == tried
    assert len(unsent(events)) == 1  # the next start tries again


def test_the_unsaved_booking_warning_survives_the_retry(events, channel, minutes, monkeypatch):
    def full(*a):
        raise OSError(28, "No space left on device")
    monkeypatch.setattr(events.booked, "add", full)
    events.handle(BOOKED)
    notify_mod.flush()
    channel.down = False
    minutes(events, 60)
    assert len(channel.texts) == 1 and "Couldn't save it" in channel.texts[0]


CHECK_TITLE = "Check your reservations"
ALSO_BOOKED = "A booking for this target was also reported - check you don't have two."
OTHER_SLOT = "2099-01-06T19:00"


def restart(events):
    notify_mod.flush()
    again = EventHandler(events.cfg, BookedStore(events.booked.path))
    again.resend_alerts()
    notify_mod.flush()
    return again


def checks(channel):
    return [t for t in channel.texts if CHECK_TITLE in t]


@pytest.mark.parametrize("restarted", [False, True])
@pytest.mark.parametrize("booked_slot", [SLOT, "2099-01-05T20:00", OTHER_SLOT])
def test_booked_keeps_an_earlier_unclear_click_on_its_target(events, channel, minutes, restarted, booked_slot):
    """The target was clicked again after the first click's hold (any of its slots), and only that click is known to
    have booked: the first may be a second booking, and its alert is all the user will hear of it."""
    events.handle(UNKNOWN)
    notify_mod.flush()
    minutes(events, 61)
    events.handle(BOOKED | {"slot": booked_slot})
    notify_mod.flush()
    if restarted:
        events = restart(events)  # still down
    channel.down = False
    minutes(events, 300)
    [check] = checks(channel)
    assert check.count(ALSO_BOOKED) == 1
    [booked] = [t for t in channel.texts if "Booked a!" in t]
    assert ALSO_BOOKED not in booked
    assert len(channel.texts) == 2 and unsent(events) == {}


def test_an_unknown_outcome_already_in_the_send_queue_gets_the_note(events, channel, monkeypatch):
    channel.down, queued = False, []
    with monkeypatch.context() as m:
        m.setattr(notify_mod._queue, "put", queued.append)
        events.handle(UNKNOWN)
        events.handle(BOOKED)
    for item in queued:
        notify_mod._queue.put(item)
    notify_mod.flush()
    [check] = checks(channel)
    assert ALSO_BOOKED in check and len(channel.texts) == 2


def test_an_unknown_outcome_reported_after_the_booking_gets_the_note(events, channel, minutes):
    events.handle(BOOKED)
    events.handle(UNKNOWN)
    events.handle(UNKNOWN | {"slot": OTHER_SLOT})
    notify_mod.flush()
    events = restart(events)
    channel.down = False
    minutes(events, 300)
    assert [ALSO_BOOKED in t for t in checks(channel)] == [True, True]


def test_only_unknown_outcomes_of_the_booked_target_get_the_note(events, channel, minutes):
    events.handle(UNKNOWN)
    events.handle(UNKNOWN | {"clicked_at": 2})
    events.handle(UNKNOWN | {"slot": OTHER_SLOT})
    events.handle(UNKNOWN | {"target": "a b"})
    notify_mod.flush()
    events.handle(BOOKED)
    notify_mod.flush()
    channel.down = False
    minutes(events, 60)
    assert [ALSO_BOOKED in t for t in checks(channel)] == [True, True, True, False]


def test_a_booking_that_alerts_nobody_still_adds_the_note(events, channel, minutes):
    """The target is already booked at another slot, so nothing else tells the user about this one."""
    events.handle(BOOKED)
    events.handle(UNKNOWN | {"slot": OTHER_SLOT})
    notify_mod.flush()
    events.handle(BOOKED | {"slot": OTHER_SLOT})
    channel.down = False
    minutes(events, 60)
    [check] = checks(channel)
    assert ALSO_BOOKED in check


def test_an_older_versions_unknown_outcome_gets_the_note(events, channel, minutes):
    entry = {"title": "Check your reservations: a", "message": "old", "priority": 5, "tags": ["warning"]}
    events.unsent.path.write_text(json.dumps({f"unknown a {SLOT} 1": entry, f"unknown a {SLOT} 2": "edited"}))
    events = restart(events)
    events.handle(BOOKED)
    events = restart(events)
    channel.down = False
    minutes(events, 300)
    [check] = checks(channel)
    assert "old" in check and ALSO_BOOKED in check


@EVENTS
@pytest.mark.parametrize("restarted", [False, True])
def test_a_late_alert_says_when_it_happened(events, channel, minutes, ev, title, restarted):
    happened = datetime.fromtimestamp(time.time(), events.cfg.settings.tz)
    events.handle(ev)
    notify_mod.flush()
    minutes(events, 80)
    channel.down = False
    if restarted:
        events = restart(events)
    minutes(events, 300)
    [text] = channel.texts
    stamps = [(happened + timedelta(minutes=m)).strftime(STAMP) for m in (0, 1)]  # the minute may turn
    assert title in text and text.count("Delayed") == 1 and any(f"from {s}" in text for s in stamps)
    assert "within an hour" not in text


@pytest.mark.parametrize("ago", [20, 60])
def test_unknown_outcome_says_when_the_hold_ends(events, channel, ago):
    channel.down = False
    clicked = time.time() - ago * 60
    events.handle(UNKNOWN | {"clicked_at": clicked * 1000})
    notify_mod.flush()
    end = datetime.fromtimestamp(clicked + 3600, events.cfg.settings.tz).strftime(STAMP)
    [text] = channel.texts
    assert ("watched again already" if ago == 60 else f"watched again from {end}") in text
    assert "Delayed" not in text


def test_restarts_do_not_start_the_tries_over(events, channel, minutes):
    events.handle(BOOKED)
    notify_mod.flush()
    minutes(events, 30)  # given up on after about 0, 1, 6 and 21 minutes
    assert channel.tried == 12
    events = restart(events)
    minutes(events, 24 * 60)
    assert channel.tried == 12 + 6  # at the start, and after the last wait (240 minutes)
    for _ in range(2):  # used up: at the start, and once more in case the network wasn't up yet
        before = channel.tried
        events = restart(events)
        minutes(events, 24 * 60)
        assert channel.tried == before + 6
    channel.down = False
    events = restart(events)
    assert len(channel.texts) == 1 and unsent(events) == {}


@pytest.mark.parametrize("extra", [{}, {"created": None, "tries": "x"}, {"created": 1e300, "tries": -3}])
def test_an_entry_without_usable_time_and_count_is_still_sent(events, channel, minutes, extra):
    """As written by older versions, or edited by hand."""
    entry = {"title": "Booked a!", "message": "old", "priority": 4, "tags": ["tada"]}
    events.unsent.path.write_text(json.dumps({"booked a x": entry | extra}))
    events = restart(events)
    assert len(unsent(events)) == 1
    channel.down = False
    minutes(events, 60)
    [text] = channel.texts
    assert "Booked a!" in text and "Delayed" in text and "old" in text
    assert unsent(events) == {}
