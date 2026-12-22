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


def test_second_unclear_click_on_the_same_slot_alerts_again(stopped):
    h, sent = stopped
    first = {"unknown": True, "clicked_at": 1_000, "message": "no confirmation was seen"}
    _late(h, "failed", **first)
    _late(h, "failed", **first)  # the same report again (its reply was lost): no repeat
    assert len(sent) == 1
    # An hour later the slot is still open, is picked and clicked again, and is unclear again.
    h.handle({"type": "check", "target": "a", "date": "2026-11-10", "container_found": True, "shown": 1,
              "acceptable": ["2026-11-10T19:00"], "slot": "2026-11-10T19:00"})
    _late(h, "failed", **{**first, "clicked_at": 3_700_000})
    assert [a.title for a in sent if a.title.startswith("Check")] == ["Check your reservations: a"] * 2
