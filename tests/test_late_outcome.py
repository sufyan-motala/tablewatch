"""The outcome of a booking click from a tab stopped since (`late`) is recorded without undoing Stop."""
import pytest

from tablewatch import server as server_mod
from tablewatch.config import Config, Settings, _parse_target
from tablewatch.server import EventHandler
from tablewatch.store import BookedStore


@pytest.fixture
def stopped(tmp_path, monkeypatch):
    sent = []
    monkeypatch.setattr(server_mod, "notify", lambda s, alert: sent.append(alert))
    t = _parse_target({"name": "a", "url": "https://www.opentable.com/r/x", "party_size": 2,
                       "earliest": "18:00", "latest": "21:00", "next_days": 2})
    cfg = Config(Settings(data_dir=tmp_path), [t])
    h = EventHandler(cfg, BookedStore(cfg.settings.booked_path))
    h.handle({"type": "stopped"})
    return h, sent


def _late(h, kind, **extra):
    return h.handle({"type": kind, "target": "a", "slot": "2026-11-10T19:00", "late": True, **extra})


@pytest.mark.parametrize("kind", ["booked", "failed"])
def test_late_outcome_is_handled_and_stop_stays(stopped, kind):
    h, sent = stopped
    r = _late(h, kind)
    assert h.stopped and h.last_event["type"] == "stopped"
    assert r["booked"] == (kind == "booked")
    assert len(sent) == 1


def test_unknown_outcome_does_not_tell_the_user_to_book(stopped):
    h, sent = stopped
    _late(h, "failed", unknown=True, message="the tab was closed before the confirmation showed")
    [alert] = sent
    assert alert.title == "Check your reservations: a" and not alert.click and not alert.actions
