"""The notifier is down for longer than one round of attempts while a booking is reported. The server keeps
running, so the alert must go out once the notifier is back, not at some later restart. No network."""
import json
import time
import urllib.error
from datetime import time as clock

import pytest

from tablewatch import notify as notify_mod
from tablewatch.config import Config, Settings, Target
from tablewatch.server import EventHandler
from tablewatch.store import BookedStore

SLOT = "2099-01-05T19:00"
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
