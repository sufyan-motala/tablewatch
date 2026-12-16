import json

import pytest

from tablewatch import notify as notify_mod
from tablewatch import server as server_mod
from tablewatch.config import Config, Settings, _parse_target
from tablewatch.server import EventHandler
from tablewatch.store import BookedStore

SLOT = "2026-11-10T19:00"
SECRET = "https://www.opentable.com/booking/details?token=SECRETTOKEN"


@pytest.fixture
def cfg(tmp_path):
    t = _parse_target({"name": "a", "url": "https://www.opentable.com/r/x", "party_size": 2,
                       "earliest": "18:00", "latest": "21:00", "next_days": 2})
    return Config(Settings(data_dir=tmp_path), [t])


def _check(h, acceptable, container_found=True):
    h.handle({"type": "check", "target": "a", "date": "2026-11-10", "container_found": container_found, "shown": 1,
              "shown_times": acceptable, "acceptable": acceptable, "slot": acceptable[0] if acceptable else ""})


def test_reopened_slot_alerts_again(cfg, monkeypatch):
    sent = []
    monkeypatch.setattr(server_mod, "notify", lambda s, alert: sent.append(alert.title))
    h = EventHandler(cfg, BookedStore(cfg.settings.booked_path))
    found = {"type": "found", "target": "a", "slot": SLOT, "href": "h"}
    _check(h, [SLOT]); h.handle(found); _check(h, [SLOT]); h.handle(found)
    assert sent == ["Table open at a"]  # still open: no repeat
    _check(h, [])  # closed
    _check(h, [SLOT]); h.handle(found)  # reopened
    assert sent == ["Table open at a", "Table open at a"]


def test_reopened_after_fully_booked_page_alerts_again(cfg, monkeypatch):
    sent = []
    monkeypatch.setattr(server_mod, "notify", lambda s, alert: sent.append(alert.title))
    h = EventHandler(cfg, BookedStore(cfg.settings.booked_path))
    found = {"type": "found", "target": "a", "slot": SLOT, "href": "h"}
    _check(h, [SLOT]); h.handle(found)
    _check(h, [], container_found=False)  # fully booked: the page shows no slots box at all
    _check(h, [SLOT]); h.handle(found)  # reopened
    assert sent == ["Table open at a", "Table open at a"]


def test_booked_alert_has_no_url(cfg, monkeypatch, caplog):
    alerts = []
    monkeypatch.setattr(server_mod, "notify", lambda s, alert: alerts.append(alert))
    caplog.set_level("DEBUG")
    h = EventHandler(cfg, BookedStore(cfg.settings.booked_path))
    h.handle({"type": "booked", "target": "a", "slot": SLOT, "href": SECRET})
    [alert] = alerts
    assert alert.title == "Booked a!" and not alert.click and not alert.actions
    assert "SECRETTOKEN" not in alert.message and "SECRETTOKEN" not in caplog.text


def test_booked_url_not_in_ntfy_payload_log_or_ledger(cfg, monkeypatch, caplog):
    posts = []
    monkeypatch.setattr(notify_mod, "_post", lambda url, data, headers: posts.append(json.loads(data)))
    monkeypatch.setattr(server_mod, "notify", lambda s, alert: notify_mod.send(s, alert))  # send inline
    caplog.set_level("DEBUG")
    cfg.settings.ntfy_topic = "pub"
    h = EventHandler(cfg, BookedStore(cfg.settings.booked_path))
    h.handle({"type": "booked", "target": "a", "slot": SLOT, "href": SECRET})
    [body] = posts
    assert body["title"] == "Booked a!" and "click" not in body and "actions" not in body
    assert "SECRETTOKEN" not in json.dumps(body) and "SECRETTOKEN" not in caplog.text
    assert "SECRETTOKEN" not in cfg.settings.booked_path.read_text()
