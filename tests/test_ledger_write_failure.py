"""A real booking whose ledger write fails must still alert, and say the ledger wasn't saved."""
import pytest

from tablewatch import server as server_mod
from tablewatch.config import Config, Settings, _parse_target
from tablewatch.notify import URGENT
from tablewatch.server import EventHandler
from tablewatch.store import BookedStore


@pytest.fixture
def cfg(tmp_path):
    t = _parse_target({"name": "a", "url": "https://www.opentable.com/r/x", "party_size": 2, "next_days": 1})
    return Config(Settings(data_dir=tmp_path), [t])


@pytest.fixture
def sent(monkeypatch):
    calls = []
    monkeypatch.setattr(server_mod, "notify", lambda s, alert: calls.append(alert))
    return calls


@pytest.fixture
def full_disk(monkeypatch):
    def boom(self, *a, **kw):
        raise OSError(28, "No space left on device")
    monkeypatch.setattr("pathlib.Path.write_text", boom)


def booked(h):
    return h.handle({"type": "booked", "target": "a", "slot": "2030-01-05T19:00", "href": "h"})


def test_booking_alert_still_sent_when_ledger_write_fails(cfg, sent, full_disk):
    h = EventHandler(cfg, BookedStore(cfg.settings.booked_path))
    resp = booked(h)
    assert resp["ok"] and resp["booked"]  # in memory: no second booking while the server runs
    assert len(sent) == 1
    alert = sent[0]
    assert alert.title == "Booked a!"
    assert alert.priority == URGENT  # the user has to act: the booking isn't on disk
    assert "booked.json" in alert.message and "No space left" in alert.message
    assert not cfg.settings.booked_path.exists()


def test_resent_booked_event_after_write_failure_does_not_alert_again(cfg, sent, full_disk):
    h = EventHandler(cfg, BookedStore(cfg.settings.booked_path))
    booked(h)
    booked(h)  # the extension resends "booked" until it gets a response
    assert [a.title for a in sent] == ["Booked a!"]


def test_ledger_write_failure_is_logged(cfg, sent, full_disk, caplog):
    h = EventHandler(cfg, BookedStore(cfg.settings.booked_path))
    booked(h)
    assert any(r.levelname == "ERROR" and "booked.json" in r.getMessage() for r in caplog.records)
