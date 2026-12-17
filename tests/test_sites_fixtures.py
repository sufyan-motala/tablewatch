"""Per-site tests on synthetic fixtures (no live sites): host matching, page URLs, and the events the
extension sends (shapes in tests/fixtures/tab_events.json, mirrored from extension/content.js)."""
import json
import logging
from datetime import datetime
from pathlib import Path

import pytest

from tablewatch import server as server_mod
from tablewatch.config import Config, Settings, _parse_target
from tablewatch.server import EventHandler
from tablewatch.sites import SITES, label, site_for
from tablewatch.store import BookedStore

EVENTS = json.loads((Path(__file__).parent / "fixtures" / "tab_events.json").read_text())
EVENTS.pop("_comment")


# ---------------------------------------------------------------- site_for
@pytest.mark.parametrize("url", [
    # URL shapes; every manifest domain is covered by test_site_for_every_extension_domain.
    "https://www.opentable.com/r/x", "https://WWW.OpenTable.COM/r/x",
    "https://www.opentable.com:443/r/x", "https://www.opentable.com/r/x?covers=2#frag",
])
def test_site_for_opentable_hosts(url):
    assert site_for(url).name == "opentable"


@pytest.mark.parametrize("url", [
    "https://www.example.com/r/x", "https://resy.com/cities/ny/x", "", "not a url", "https://localhost/opentable.com",
    "https://example.com/?u=www.opentable.com", "https://notopentable.com/r/x",
])
def test_site_for_unknown_hosts_raise(url):
    with pytest.raises(ValueError, match="no site adapter"):
        site_for(url)


def test_unknown_host_error_lists_supported_sites():
    with pytest.raises(ValueError, match="opentable"):
        site_for("https://example.org/")


def test_label():
    assert label("opentable") == "OpenTable" and label("nope", "x") == "x" and label(None) == "the booking site"
    assert [s.name for s in SITES] == ["opentable"]


# ---------------------------------------------------------------- page_url
OT = "https://www.opentable.com/r/x"


@pytest.mark.parametrize("party, when, expected", [
    (2, "", OT + "?covers=2"),
    (4, "2026-12-20T19:30", OT + "?covers=4&dateTime=2026-12-20T19%3A30"),
    (6, "2026-12-20T19:30:45", OT + "?covers=6&dateTime=2026-12-20T19%3A30"),  # seconds are cut
    (1, "2026-01-02T08:05", OT + "?covers=1&dateTime=2026-01-02T08%3A05"),
])
def test_opentable_page_url(party, when, expected):
    assert site_for(OT).page_url(OT, party, when) == expected


def test_target_page_url_drops_existing_query():
    t = _parse_target({"name": "t", "url": OT + "?foo=1&covers=9", "party_size": 3, "earliest": "18:00",
                       "latest": "21:00", "next_days": 1})
    assert t.page_url("2026-12-20T19:00") == OT + "?covers=3&dateTime=2026-12-20T19%3A00"


# ---------------------------------------------------------------- events
@pytest.fixture
def alerts(monkeypatch):
    got = []
    monkeypatch.setattr(server_mod, "notify", lambda s, alert: got.append(alert))
    return got


@pytest.fixture
def handler(tmp_path, alerts):
    target = _parse_target({"name": "a", "url": OT, "party_size": 2, "earliest": "18:00", "latest": "21:00",
                            "next_days": 3})
    cfg = Config(Settings(data_dir=tmp_path), [target])
    return EventHandler(cfg, BookedStore(cfg.settings.booked_path))


def test_every_fixture_event_is_known(handler, alerts, caplog):
    caplog.set_level(logging.DEBUG)
    for name, ev in EVENTS.items():
        res = handler.handle(dict(ev))
        assert res["ok"] is True, name
    assert not [r for r in caplog.records if "unknown event type" in r.getMessage()]


def test_unknown_event_type(handler):
    res = handler.handle({"type": "bogus", "target": "a"})
    assert res["ok"] is False and "bogus" in res["error"]


def test_hello_round_idle_only_log(handler, alerts, caplog):
    caplog.set_level(logging.INFO, "tablewatch.browser")
    for k in ("hello", "round", "idle"):
        handler.handle(EVENTS[k])
    text = caplog.text
    assert "extension v1.0" in text and "3 checks, mode=alert" in text and "tab idle: no checks" in text
    assert alerts == []


def test_check_logs_slots_without_alert_outside_book_mode(handler, alerts, caplog):
    caplog.set_level(logging.INFO, "tablewatch.browser")
    handler.handle(EVENTS["check_slots"])
    assert "3 slots shown [17:30, 19:00, 20:00], 2 in window [19:00, 20:00] -> picked 19:00" in caplog.text
    assert alerts == []  # mode defaults to rehearse: no "Opening" alert


def test_check_in_book_mode_alerts_once(handler, alerts):
    handler.cfg.settings.mode = "book"
    handler.handle(EVENTS["check_slots"])
    handler.handle(EVENTS["check_slots"])
    assert [a.title for a in alerts] == ["Opening at a"]
    assert "(+1 more)" in alerts[0].message


def test_check_without_container_and_broken(handler, alerts, caplog):
    caplog.set_level(logging.INFO, "tablewatch.browser")
    handler.handle(EVENTS["check_no_container"])
    assert "no time slots on page" in caplog.text
    caplog.clear()
    handler.handle(EVENTS["check_broken"])
    assert caplog.text == "" and alerts == []  # the reset event explains it


def test_found_alerts_once_with_book_actions(handler, alerts):
    for _ in range(2):
        assert handler.handle(EVENTS["found"]) == {"ok": True, "booked": False}
    assert len(alerts) == 1
    a = alerts[0]
    assert a.title == "Table open at a" and a.click == EVENTS["found"]["href"]
    assert a.actions == [("Book this slot", EVENTS["found"]["href"]),
                         ("Restaurant page", OT + "?covers=2&dateTime=2026-12-20T19%3A00")]


def test_rehearsed_alert(handler, alerts):
    handler.handle(EVENTS["rehearsed"])
    assert [a.title for a in alerts] == ["Rehearsal OK: a"]


def test_booking_page_and_seating_log_only(handler, alerts, caplog):
    caplog.set_level(logging.INFO, "tablewatch.browser")
    handler.handle(EVENTS["booking_page"])
    handler.handle(EVENTS["seating"])
    assert "confirm button FOUND" in caplog.text and "COULD NOT TICK" in caplog.text
    assert "restaurant terms: Cancel 24h ahead." in caplog.text and "-> Standard" in caplog.text
    assert alerts == []


def test_booked_records_ledger_and_alerts_once(handler, alerts):
    res = handler.handle(EVENTS["booked"])
    assert res == {"ok": True, "booked": True}
    assert handler.booked.data["a"]["slot"] == "2026-12-20T19:00:00"
    assert EVENTS["booked"]["href"] not in json.dumps(handler.booked.data["a"])  # booking URL stays out of the ledger
    handler.handle(EVENTS["booked"])  # a repeat doesn't alert again
    assert [a.title for a in alerts] == ["Booked a!"]
    assert "for 2" in alerts[0].message and "Cancel 24h ahead." in alerts[0].message


def test_booked_with_bad_slot_still_recorded(handler, alerts):
    handler.handle({**EVENTS["booked"], "slot": "garbage"})
    assert handler.booked.has("a")


def test_failed_alert(handler, alerts):
    handler.handle(EVENTS["failed"])
    handler.handle(EVENTS["failed"])
    assert [a.title for a in alerts] == ["Book a manually!"]
    assert "confirm button not found" in alerts[0].message and alerts[0].click == EVENTS["failed"]["href"]


def test_reset_alerts_on_first_two_then_every_fourth(handler, alerts):
    for n in (1, 2, 3, 4, 7):
        handler.handle({**EVENTS["reset"], "attempt": n})
    assert [a.title for a in alerts] == ["tablewatch blocked: cleared data"] * 2 + ["tablewatch still blocked!"] * 2
    assert handler.reset_streak == 7 and handler.quiet_until > 0


def test_reset_then_good_check_reports_unblocked(handler, alerts):
    handler.handle(EVENTS["reset"])
    alerts.clear()
    handler.handle(EVENTS["check_slots"])
    assert [a.title for a in alerts] == ["tablewatch unblocked"] and handler.reset_streak == 0


def test_login_required_and_ok(handler, alerts):
    handler.handle(EVENTS["login_required"])
    assert handler.login_paused and alerts[-1].title == "Sign in to OpenTable!"
    handler.handle(EVENTS["login_reminder"])  # throttled: no second alert
    assert len(alerts) == 1
    handler.handle(EVENTS["login_ok"])
    assert not handler.login_paused and alerts[-1].title == "tablewatch signed in"


def test_blocked_alert_is_throttled(handler, alerts):
    handler.handle(EVENTS["blocked"])
    handler.handle(EVENTS["blocked"])
    assert [a.title for a in alerts] == ["tablewatch paused"] and "OpenTable" in alerts[0].message


def test_error_log_warn_and_stopped(handler, alerts, caplog):
    caplog.set_level(logging.INFO, "tablewatch.browser")
    for k in ("error", "log", "warn"):
        handler.handle(EVENTS[k])
    assert "script error on None: boom" in caplog.text and "redirected to" in caplog.text
    assert "something odd" in caplog.text and alerts == []
    handler.handle(EVENTS["stopped"])
    assert handler.stopped
    handler.handle(EVENTS["hello"])
    assert not handler.stopped


def test_extension_source_events(handler, alerts):
    handler.handle({"source": "extension", "type": "recovered", "message": "restarted", "cleared": True,
                    "reloaded": "window", "quiet_minutes": 12})
    assert alerts[-1].title == "tablewatch cleared data & restarted" and "new bot window" in alerts[-1].message
    handler.handle(EVENTS["hello"])  # the tab is back
    assert alerts[-1].title == "tablewatch running again"


def test_malformed_event_fields_are_coerced(handler, alerts):
    res = handler.handle({"type": "check", "target": "a", "date": "2026-12-20", "container_found": True,
                          "shown": "x", "acceptable": "nope", "boxes": 5, "slot": 7})
    assert res["ok"] is True


@pytest.mark.parametrize("url", [
    "https://opentable.com.evil.example/r/x", "https://www.opentable.com.evil.example/r/x",
    "https://opentable.evil.example/r/x", "https://evil.example/opentable.com",
    "https://opentable.com@evil.example/r/x", "https://www.opentable.evil/r/x", "https://opentable.zip/r/x",
])
def test_site_for_rejects_lookalike_hosts(url):
    with pytest.raises(ValueError, match="no site adapter"):
        site_for(url)


@pytest.mark.parametrize("url", [
    "http://www.opentable.com/r/x", "ftp://www.opentable.com/r/x", "javascript://www.opentable.com/r/x",
    "data://www.opentable.com/r/x",
])
def test_site_for_rejects_non_https(url):
    with pytest.raises(ValueError, match="https://"):
        site_for(url)


def test_site_for_scheme_is_case_insensitive():
    assert site_for("HTTPS://www.opentable.com/r/x").name == "opentable"


@pytest.mark.parametrize("host", [
    "opentable.com", "www.opentable.com", "www.opentable.ca", "www.opentable.co.uk", "www.opentable.com.au",
    "www.opentable.ie", "www.opentable.de", "www.opentable.nl", "www.opentable.es", "www.opentable.it",
    "www.opentable.jp", "www.opentable.com.mx", "www.opentable.hk", "www.opentable.sg", "www.opentable.ae",
])
def test_site_for_every_extension_domain(host):  # the domains in extension/manifest.json
    assert site_for(f"https://{host}/r/x").name == "opentable"
