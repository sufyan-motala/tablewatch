"""A bot tab waiting out a long configured pause is not "stopped checking"."""
from datetime import datetime

import pytest

from tablewatch import server as server_mod
from tablewatch.config import Config, Settings, _parse_target
from tablewatch.server import EventHandler, build_plan
from tablewatch.store import BookedStore

RELEASE = {"days_ahead": 30, "at": "09:00"}


def _handler(tmp_path, release=None, **settings):
    t = _parse_target({"name": "a", "url": "https://www.opentable.com/r/x", "party_size": 2, "next_days": 1,
                       "release": release})
    return EventHandler(Config(Settings(data_dir=tmp_path, **settings), [t]), BookedStore(tmp_path / "booked.json"))


@pytest.fixture
def sent(monkeypatch):
    calls = []
    monkeypatch.setattr(server_mod, "notify", lambda s, alert: calls.append(alert))
    return calls


@pytest.mark.parametrize("settings, now, gap", [
    ({"poll_interval_seconds": 900}, "2026-12-22T12:00", "round_gap_ms"),
    ({"poll_interval_seconds": 30, "jitter_seconds": 1800}, "2026-12-22T12:00", "round_gap_ms"),
    ({"page_gap_seconds": (600, 1200)}, "2026-12-22T12:00", "page_gap_ms"),
    ({"release": {**RELEASE, "retry_seconds": 700}}, "2026-12-22T09:01", "round_gap_ms"),
])
def test_quiet_for_the_longest_planned_pause_is_not_stale(tmp_path, sent, settings, now, gap):
    h = _handler(tmp_path, **settings)
    pause = build_plan(h.cfg, h.booked, datetime.fromisoformat(now))[gap][1] / 1000
    assert pause > server_mod.STALE_AFTER
    h.handle({"type": "hello"})
    h.last_seen -= pause + 60  # the pause, then a slow page
    h.check_stale()
    assert not h.is_stale() and sent == []


def test_a_dead_tab_is_still_noticed_with_a_long_pause(tmp_path, sent):
    h = _handler(tmp_path, poll_interval_seconds=900, jitter_seconds=60)
    h.handle({"type": "hello"})
    h.last_seen -= 960 + server_mod.PAUSE_GRACE + 1
    h.check_stale()
    assert h.is_stale() and [a.title for a in sent] == ["tablewatch stopped checking"]
    assert "for 21 min" in sent[0].message


@pytest.mark.parametrize("settings", [{}, {"poll_interval_seconds": 240, "jitter_seconds": 60}])
def test_short_pauses_keep_the_ten_minutes(tmp_path, settings):
    assert _handler(tmp_path, **settings).stale_after == server_mod.STALE_AFTER == 600
