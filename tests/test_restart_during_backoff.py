"""Start pressed during the back-off after a broken page ends that back-off: the tab checks again at once."""
import pytest

from tablewatch import server as server_mod
from tablewatch.config import Config, Settings, _parse_target
from tablewatch.server import EventHandler
from tablewatch.store import BookedStore


@pytest.fixture
def backing_off(tmp_path, monkeypatch):
    """A handler whose tab just reported a reset with a 30 min back-off, its alerts, and a clock to move."""
    sent, clock = [], [1_000_000.0]
    monkeypatch.setattr(server_mod, "notify", lambda s, alert: sent.append(alert.title))
    monkeypatch.setattr(server_mod._time, "time", lambda: clock[0])
    t = _parse_target({"name": "a", "url": "https://www.opentable.com/r/x", "party_size": 2,
                       "earliest": "18:00", "latest": "21:00", "next_days": 2})
    cfg = Config(Settings(data_dir=tmp_path), [t])
    h = EventHandler(cfg, BookedStore(cfg.settings.booked_path))
    h.handle({"type": "reset", "target": "a", "reason": "Access Denied", "attempt": 4, "backoff_minutes": 30})
    sent.clear()
    return h, sent, clock


def test_tab_that_dies_after_a_restart_is_reported_on_time(backing_off):
    h, sent, clock = backing_off
    clock[0] += 60
    for kind in ("stopped", "hello", "round"):
        h.handle({"type": kind})
    clock[0] += h.stale_after + 1
    assert h.is_stale()  # what /status tells the extension, which then restarts the tab
    h.check_stale()
    assert sent == ["tablewatch stopped checking"]


def test_back_off_without_a_restart_is_still_expected_quiet(backing_off):
    h, sent, clock = backing_off
    clock[0] += h.stale_after + 60
    h.check_stale()
    assert not h.is_stale() and sent == []
