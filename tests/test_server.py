import json
import threading
import time as time_mod
import urllib.request
from datetime import date, datetime, time, timedelta

import pytest

from tablewatch import config as config_mod
from tablewatch import notify as notify_mod
from tablewatch import server as server_mod
from tablewatch import store as store_mod
from tablewatch.config import Config, Settings, _parse_target, load_config
from tablewatch.server import EventHandler, build_plan
from tablewatch.store import AlertStore, BookedStore


def _target(**kw):
    raw = {"name": "t", "url": "https://www.opentable.com/r/x?foo=1", "party_size": 2,
           "earliest": "18:00", "latest": "21:00", **kw}
    return _parse_target(raw)


@pytest.fixture
def cfg(tmp_path):
    return Config(Settings(data_dir=tmp_path),
                  [_target(name="a", next_days=2), _target(name="b", dates=["2026-11-20"])])


@pytest.fixture
def sent(monkeypatch):
    calls = []
    monkeypatch.setattr(server_mod, "notify", lambda s, alert: calls.append(alert.title))
    return calls


def test_target_defaults():
    t = _target(earliest="18:00", latest="21:00", next_days=2)
    assert t.earliest == time(18, 0) and t.latest == time(21, 0)
    assert t.preferred == time(19, 30)
    assert t.url == "https://www.opentable.com/r/x"


def test_resolve_dates():
    t = _target(next_days=3, dates=["2026-11-01", "2026-11-20"],
                date_range={"start": "2026-11-28", "end": "2026-12-01"}, weekdays=["sat", "sun", "fri"])
    got = t.resolve_dates(date(2026, 11, 10))  # Tuesday
    assert got == [date(2026, 11, 20), date(2026, 11, 28), date(2026, 11, 29)]


def test_plan(cfg):
    booked = BookedStore(cfg.settings.booked_path)
    plan = build_plan(cfg, booked, datetime(2026, 11, 10, 17, 5))
    assert [(c["target"], c["date"]) for c in plan["checks"]] == [
        ("a", "2026-11-10"), ("a", "2026-11-11"), ("b", "2026-11-20")]
    c = plan["checks"][0]
    assert c["url"] == "https://www.opentable.com/r/x?covers=2&dateTime=2026-11-10T19%3A30"
    assert (c["earliest"], c["latest"], c["preferred"]) == ("18:00", "21:00", "19:30")
    assert c["seating"] == ["standard"] and c["site"] == "opentable"
    assert _target(next_days=1, seating=["Bar", "ANY"]).seating == ["bar", "any"]
    assert plan["not_before"] == "2026-11-10T17:05" and plan["mode"] == "rehearse"

    booked.add("a", datetime(2026, 11, 10, 19, 0))
    plan = build_plan(cfg, booked, datetime(2026, 11, 10, 17, 5))
    assert [c["target"] for c in plan["checks"]] == ["b"]


def test_unverified_booked_is_recorded_for_good_but_says_to_check(cfg, sent):
    """Text that may be a review: held like any booking (never booked twice), never announced as one."""
    h = EventHandler(cfg, BookedStore(cfg.settings.booked_path))
    ev = {"type": "booked", "target": "a", "slot": "2026-11-10T19:00", "unverified": True}
    assert h.handle(ev)["booked"]
    h.handle(ev)
    assert sent == ["Check your reservations: a"]
    assert json.loads(cfg.settings.booked_path.read_text())["a"]["unverified"] is True
    assert BookedStore(cfg.settings.booked_path).has("a")


def test_events(cfg, sent):
    h = EventHandler(cfg, BookedStore(cfg.settings.booked_path))
    ev = {"type": "found", "target": "a", "slot": "2026-11-10T19:00", "href": "h"}
    h.handle(ev); h.handle(ev)
    assert sent == ["Table open at a"]  # deduped per slot

    assert h.handle({"type": "booked", "target": "a", "slot": "2026-11-10T19:00"})["booked"]
    h.handle({"type": "booked", "target": "a", "slot": "2026-11-10T19:00"})
    assert sent.count("Booked a!") == 1
    assert json.loads(cfg.settings.booked_path.read_text())["a"]["slot"] == "2026-11-10T19:00:00"

    h.handle({"type": "blocked"}); h.handle({"type": "blocked"})
    assert sent.count("tablewatch paused") == 1
    assert not h.handle({"type": "nope"})["ok"]


def test_rehearse_check_and_failure_events(cfg, sent, caplog):
    h = EventHandler(cfg, BookedStore(cfg.settings.booked_path))
    caplog.set_level("INFO")
    h.handle({"type": "check", "target": "a", "date": "2026-11-10", "container_found": True, "shown": 3,
              "shown_times": ["2026-11-10T17:00", "2026-11-10T19:00", "2026-11-10T22:00"],
              "acceptable": ["2026-11-10T19:00"], "slot": "2026-11-10T19:00"})
    assert "3 slots shown [17:00, 19:00, 22:00], 1 in window [19:00] -> picked 19:00" in caplog.text
    h.handle({"type": "check", "target": "a", "date": "2026-11-11", "container_found": False, "title": "Access Denied"})
    assert "no time slots on page" in caplog.text and "Access Denied" in caplog.text
    h.handle({"type": "booking_page", "target": "a", "slot": "2026-11-10T19:00", "button": True})
    assert "confirm button FOUND" in caplog.text
    h.handle({"type": "rehearsed", "target": "a", "slot": "2026-11-10T19:00"})
    h.handle({"type": "rehearsed", "target": "a", "slot": "2026-11-10T19:00"})
    assert sent == ["Rehearsal OK: a"]
    assert not h.booked.has("a")  # rehearsal never records a booking
    # The extension holds the target only if the user was alerted: once per slot.
    failed = {"type": "failed", "target": "a", "slot": "2026-11-10T19:30", "message": "card"}
    assert h.handle(failed)["alerted"] is True
    assert h.handle(failed)["alerted"] is False
    assert sent == ["Rehearsal OK: a", "Book a manually!"]


@pytest.mark.parametrize("mode, held", [("book", True), ("rehearse", False)])
def test_book_manually_alert_says_the_target_is_paused(cfg, monkeypatch, mode, held):
    alerts = []
    monkeypatch.setattr(server_mod, "notify", lambda s, alert: alerts.append(alert))
    cfg.settings.mode = mode
    h = EventHandler(cfg, BookedStore(cfg.settings.booked_path))
    h.handle({"type": "failed", "target": "a", "slot": "2026-11-10T19:30", "message": "card"})
    [alert] = alerts
    assert alert.title == "Book a manually!"
    assert "Tap to book it yourself now." in alert.message
    # Only book mode holds the target, so only there is it true.
    assert ("paused for 1 hour" in alert.message) is held
    assert ("If you book by hand, remove the target" in alert.message) is held


def test_slot_opening_during_the_hold_alerts_without_booking(cfg, monkeypatch):
    alerts = []
    monkeypatch.setattr(server_mod, "notify", lambda s, alert: alerts.append(alert))
    cfg.settings.mode = "book"
    h = EventHandler(cfg, BookedStore(cfg.settings.booked_path))
    old, other, new = (f"2026-11-10T{t}" for t in ("19:00", "20:00", "20:30"))

    def check(*slots, **kw):
        alerts.clear()
        h.handle({"type": "check", "target": "a", "date": "2026-11-10", "container_found": bool(slots),
                  "shown": len(slots), "shown_times": slots, "acceptable": list(slots), "slot": "", **kw})
        return [a.title for a in alerts]

    assert check(old, other, slot=old) == ["Opening at a"]
    h.handle({"type": "failed", "target": "a", "slot": old, "message": "card"})
    assert check(other, old, held=True) == []  # both were open before the hold
    assert check(other, new, old, held=True) == ["Opening at a"]
    [alert] = alerts
    assert "08:30 PM" in alert.message and "not booking it" in alert.message
    assert "trying to book" not in alert.message
    assert "20%3A30" in alert.click  # the restaurant page at that time
    assert check(other, new, old, held=True) == []  # once
    assert check(held=True) == []
    assert check(old, held=True) == ["Opening at a"]  # gone and back: a new chance


def test_stale_browser_warning(cfg, sent, monkeypatch):
    h = EventHandler(cfg, BookedStore(cfg.settings.booked_path))
    h.check_stale()
    assert sent == []  # never connected -> no warning
    h.handle({"type": "hello"})
    h.last_seen -= server_mod.STALE_AFTER + 1
    h.check_stale(); h.check_stale()
    assert sent == ["tablewatch stopped checking"]


def test_mode_env_override(tmp_path, monkeypatch):
    p = tmp_path / "c.yaml"
    p.write_text("settings: {mode: alert}\ntargets: [{name: a, url: https://www.opentable.com/r/x, party_size: 2, next_days: 1}]\n")
    assert load_config(p).settings.mode == "alert"
    monkeypatch.setenv("TABLEWATCH_MODE", "BOOK")
    assert load_config(p).settings.mode == "book"
    monkeypatch.setenv("TABLEWATCH_MODE", "yolo")
    with pytest.raises(ValueError):
        load_config(p)


def test_http_requires_header_and_local_host(cfg, sent):
    httpd, _ = server_mod.make_server(cfg, "127.0.0.1", 0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{httpd.server_address[1]}"

    def get(path, **headers):
        return json.loads(urllib.request.urlopen(urllib.request.Request(base + path, headers=headers)).read())

    try:
        assert get("/health")["ok"]
        for headers in ({}, {"X-Tablewatch": "1", "Host": "evil.example:8765"}):  # no header / DNS rebinding
            with pytest.raises(urllib.error.HTTPError) as e:
                get("/plan", **headers)
            assert e.value.code == 403
        assert "checks" in get("/plan", **{"X-Tablewatch": "1"})
        req = urllib.request.Request(base + "/event", method="POST", headers={"X-Tablewatch": "1"},
                                     data=json.dumps({"type": "found", "target": "b", "slot": "x"}).encode())
        assert json.loads(urllib.request.urlopen(req).read())["ok"]
        status = get("/status", **{"X-Tablewatch": "1"})
        assert status["stale"] is False and status["origins"] == ["https://www.opentable.com"]
    finally:
        httpd.shutdown()
        httpd.server_close()


def test_send_never_raises(monkeypatch):
    s = Settings(ntfy_topic="t", webhook_url="http://127.0.0.1:9/nope")
    monkeypatch.setattr(notify_mod._opener, "open",
                        lambda *a, **k: (_ for _ in ()).throw(OSError("down")))
    notify_mod.send(s, notify_mod.Alert("title", "msg", click="http://x"))


def test_notify_does_not_wait_for_slow_server(monkeypatch):
    posted = []
    monkeypatch.setattr(notify_mod, "_post", lambda *a: (time_mod.sleep(0.3), posted.append(a)))
    t0 = time_mod.monotonic()
    notify_mod.notify(Settings(ntfy_topic="t"), notify_mod.Alert("title", "msg"))
    assert time_mod.monotonic() - t0 < 0.1 and posted == []
    notify_mod.flush()
    assert len(posted) == 1


def test_ntfy_payload(monkeypatch):
    posted = []
    monkeypatch.setattr(notify_mod, "_post", lambda url, data, headers: posted.append((url, json.loads(data), headers)))
    s = Settings(ntfy_topic="secret-topic", ntfy_token="tok")
    notify_mod.send(s, notify_mod.Alert("Book x manually!", "msg", priority=5, tags=["warning"],
                                          click="https://b", actions=[("Book this slot", "https://b")]))
    url, body, headers = posted[0]
    assert url == "https://ntfy.sh" and headers["Authorization"] == "Bearer tok"
    assert body["topic"] == "secret-topic" and body["priority"] == 5 and body["click"] == "https://b"
    assert body["actions"] == [{"action": "view", "label": "Book this slot", "url": "https://b", "clear": True}]


def test_opening_alert_only_in_book_mode(cfg, sent):
    ev = {"type": "check", "target": "a", "date": "2026-11-10", "container_found": True, "shown": 2,
          "acceptable": ["2026-11-10T19:00", "2026-11-10T19:30"], "slot": "2026-11-10T19:00", "href": "h"}
    h = EventHandler(cfg, BookedStore(cfg.settings.booked_path))
    h.handle(ev)
    assert sent == []  # rehearse mode: no opening alert
    cfg.settings.mode = "book"
    h.handle(ev); h.handle(ev)
    assert sent == ["Opening at a"]
    links = h._book_actions("a", "2026-11-10T19:00", "h")
    assert links == [("Book this slot", "h"),
                     ("Restaurant page", "https://www.opentable.com/r/x?covers=2&dateTime=2026-11-10T19%3A00")]


def test_release_plan(tmp_path):
    rel = {"days_ahead": 60, "at": "09:00", "retry_seconds": 30, "for_minutes": 5}
    cfg = Config(Settings(data_dir=tmp_path, timezone="America/Toronto"),
                 [_target(name="lil", next_days=2, release=rel)])
    booked = BookedStore(cfg.settings.booked_path)
    day = date(2026, 11, 11)

    # well before: normal rounds, but the tab must wake for the release (09:00:02 Toronto = 14:00:02Z)
    plan = build_plan(cfg, booked, datetime(2026, 11, 11, 7, 0))
    assert len(plan["checks"]) == 2 and not plan["release"]
    assert plan["wake_at"] == int(datetime.fromisoformat("2026-11-11T14:00:02+00:00").timestamp() * 1000)

    assert plan["quiet_at"] == plan["wake_at"] - 5 * 60 * 1000  # a running round stops there

    # 3 min before: quiet, no checks
    assert build_plan(cfg, booked, datetime(2026, 11, 11, 8, 57))["checks"] == []

    # during the window: only the released date, fast retries
    plan = build_plan(cfg, booked, datetime(2026, 11, 11, 9, 0, 5))
    assert plan["release"] and [c["date"] for c in plan["checks"]] == ["2027-01-10"]
    assert plan["round_gap_ms"][0] == 30000

    # after the window: back to normal, next wake is tomorrow
    plan = build_plan(cfg, booked, datetime(2026, 11, 11, 9, 6))
    assert not plan["release"] and len(plan["checks"]) == 2
    assert datetime.fromtimestamp(plan["wake_at"] / 1000).date() >= day

    # release-only target is valid; booked target has no release either
    assert _target(release=rel).release.days_ahead == 60
    with pytest.raises(ValueError):
        _target(release={**rel, "retry_seconds": 5})
    booked.add("lil", datetime(2027, 1, 10, 19))
    assert build_plan(cfg, booked, datetime(2026, 11, 11, 9, 0, 5))["checks"] == []


REL = {"days_ahead": 60, "at": "09:00", "retry_seconds": 30, "for_minutes": 5}  # 2026-11-11 -> Sun 2027-01-10


def _rel_cfg(tmp_path, *targets):
    return Config(Settings(data_dir=tmp_path, timezone="America/Toronto"), list(targets)), \
        BookedStore(tmp_path / "booked.json")


def test_release_skipped_on_excluded_weekday(tmp_path):
    cfg, booked = _rel_cfg(tmp_path, _target(name="lil", next_days=2, weekdays=["fri", "sat"], release=REL))
    plan = build_plan(cfg, booked, datetime(2026, 11, 11, 9, 0, 5))
    assert not plan["release"]
    assert all(c["date"] != "2027-01-10" for c in plan["checks"])
    # not paused before the window, no wake for a window that books nothing
    assert build_plan(cfg, booked, datetime(2026, 11, 11, 8, 57))["wake_at"] is None


def test_release_excluded_weekday_keeps_regular_checks_before_window(tmp_path):
    # Wed 2026-11-11 is not in weekdays either, so use next_days over fri/sat only
    cfg, booked = _rel_cfg(tmp_path, _target(name="lil", next_days=7, weekdays=["fri", "sat"], release=REL))
    plan = build_plan(cfg, booked, datetime(2026, 11, 11, 8, 57))
    assert plan["checks"] and plan["wake_at"] is None and not plan["release"]


def test_release_allowed_weekday(tmp_path):
    cfg, booked = _rel_cfg(tmp_path, _target(name="lil", next_days=2, weekdays=["sun"], release=REL))
    plan = build_plan(cfg, booked, datetime(2026, 11, 11, 9, 0, 5))
    assert plan["release"] and [c["date"] for c in plan["checks"]] == ["2027-01-10"]


def test_release_weekdays_none_unchanged(tmp_path):
    cfg, booked = _rel_cfg(tmp_path, _target(name="lil", next_days=2, release=REL))
    plan = build_plan(cfg, booked, datetime(2026, 11, 11, 9, 0, 5))
    assert plan["release"] and [c["date"] for c in plan["checks"]] == ["2027-01-10"]


def test_release_mixed_targets(tmp_path):
    cfg, booked = _rel_cfg(tmp_path,
                           _target(name="no", next_days=2, weekdays=["fri"], release=REL),
                           _target(name="yes", next_days=2, weekdays=["sun"], release=REL))
    plan = build_plan(cfg, booked, datetime(2026, 11, 11, 9, 0, 5))
    assert plan["release"] and [c["target"] for c in plan["checks"]] == ["yes"]


@pytest.mark.parametrize("rel, now, released", [
    # window 23:55-00:05: still open just after midnight, and it releases yesterday's date + days_ahead
    ({"at": "23:55", "for_minutes": 10}, datetime(2026, 11, 12, 0, 2), "2027-01-10"),
    ({"at": "23:55", "for_minutes": 10}, datetime(2026, 11, 11, 23, 58), "2027-01-10"),
    # `at` just before midnight, delay pushes the first check past it
    ({"at": "23:59", "delay_seconds": 90, "for_minutes": 1}, datetime(2026, 11, 12, 0, 0, 45), "2027-01-10"),
])
def test_release_window_across_midnight(tmp_path, rel, now, released):
    rel = {"days_ahead": 60, "retry_seconds": 30, **rel}
    cfg = Config(Settings(data_dir=tmp_path), [_target(name="late", next_days=2, release=rel)])
    plan = build_plan(cfg, BookedStore(cfg.settings.booked_path), now)
    assert plan["release"] and [c["date"] for c in plan["checks"]] == [released]


def test_release_window_finds_the_open_window_at_the_longest_delay():
    # The latest-ending window config allows (at 23:59, max delay, 30 min) is still open the next
    # morning: release_window must return yesterday's window, not the next one.
    r = _target(release={"days_ahead": 60, "at": "23:59", "for_minutes": 30,
                         "delay_seconds": config_mod.MAX_RELEASE_DELAY}).release
    start = datetime(2026, 11, 10, 23, 59) + timedelta(seconds=r.delay_seconds)
    now = start + timedelta(minutes=29)
    assert server_mod.release_window(r, now) == (start, start + timedelta(minutes=30))


def test_release_window_after_midnight_window_closes(tmp_path):
    rel = {"days_ahead": 60, "at": "23:55", "retry_seconds": 30, "for_minutes": 10}
    cfg = Config(Settings(data_dir=tmp_path), [_target(name="late", next_days=2, release=rel)])
    plan = build_plan(cfg, BookedStore(cfg.settings.booked_path), datetime(2026, 11, 12, 0, 6))
    assert not plan["release"] and len(plan["checks"]) == 2
    start, end = server_mod.release_window(cfg.targets[0].release, datetime(2026, 11, 12, 0, 6))
    assert (start, end) == (datetime(2026, 11, 12, 23, 55, 2), datetime(2026, 11, 13, 0, 5, 2))


def test_next_days_from():
    t = _target(next_days=2, next_days_from=1)
    assert t.resolve_dates(date(2026, 11, 10)) == [date(2026, 11, 11), date(2026, 11, 12)]


def test_stopped_and_extension_events(cfg, sent, caplog):
    h = EventHandler(cfg, BookedStore(cfg.settings.booked_path))
    h.handle({"type": "hello"})
    h.last_seen -= server_mod.STALE_AFTER + 1
    assert h.is_stale()

    # the extension's background reports don't count as browser activity
    caplog.set_level("INFO")
    assert h.handle({"source": "extension", "type": "warn", "message": "reloaded"})["ok"]
    assert "extension: reloaded" in caplog.text
    assert h.is_stale()

    # pressing Stop means quiet is expected: no stale alert, no auto-recovery
    h.handle({"type": "stopped"})
    h.last_seen -= server_mod.STALE_AFTER + 1
    assert not h.is_stale()
    h.check_stale()
    assert sent == []

    h.handle({"type": "hello"})
    assert not h.stopped


def test_recovery_alerts(cfg, sent):
    h = EventHandler(cfg, BookedStore(cfg.settings.booked_path))
    h.handle({"type": "round"})
    h.last_seen -= server_mod.STALE_AFTER + 1
    h.check_stale()
    assert sent == ["tablewatch stopped checking"]

    # extension clears data + reloads, and the tab comes back
    h.handle({"source": "extension", "type": "recovered", "quiet_minutes": 11, "cleared": True, "reloaded": "tab"})
    assert sent[-1] == "tablewatch cleared data & restarted" and h.is_stale()  # not browser activity
    h.handle({"type": "round"})
    assert sent[-1] == "tablewatch running again"
    h.handle({"type": "round"})
    h.check_stale()
    assert len(sent) == 3  # "running again" only once

    # goes quiet again, the extension reloads, but the tab never checks in
    h.last_seen -= server_mod.STALE_AFTER + 1
    h.check_stale()
    h.handle({"source": "extension", "type": "recovered", "cleared": False, "reloaded": "window"})
    h.check_stale()
    assert sent[-1] == "tablewatch cleared data & restarted"
    h.recovered_at -= server_mod.RECOVERY_GRACE + 1
    h.check_stale(); h.check_stale()
    assert sent[-1] == "tablewatch didn't restart!" and sent.count("tablewatch didn't restart!") == 1

    # goes quiet and the extension never acts (Chrome closed)
    h.handle({"type": "round"})
    h.last_seen -= server_mod.STALE_AFTER + 1
    h.check_stale()
    h.stale_at -= server_mod.NO_RECOVERY_AFTER + 1
    h.check_stale(); h.check_stale()
    assert sent[-2:] == ["tablewatch stopped checking", "tablewatch can't restart itself!"]


def test_broken_page_resets(cfg, sent, caplog):
    h = EventHandler(cfg, BookedStore(cfg.settings.booked_path))
    caplog.set_level("INFO")
    reset = {"type": "reset", "target": "a", "date": "2026-12-15", "reason": "blocked (Access Denied)",
             "cleared": True}
    h.handle({"type": "check", "target": "a", "date": "2026-12-15", "broken": "blocked (Access Denied)",
              "container_found": False, "title": "Access Denied"})
    assert "no time slots on page" not in caplog.text  # the reset line explains it instead
    h.handle({**reset, "attempt": 1, "backoff_minutes": 2})
    assert sent == ["tablewatch blocked: cleared data"]
    assert "reset #1 in a row), retrying in 2 min" in caplog.text

    # a 30 min back-off isn't "stopped checking"
    h.handle({**reset, "attempt": 4, "backoff_minutes": 30})
    h.last_seen -= server_mod.STALE_AFTER + 60
    assert not h.is_stale()
    h.quiet_until -= 30 * 60 + server_mod.STALE_AFTER + 1  # 10 min past the end of the back-off
    assert h.is_stale()

    for n in (2, 3, 4, 5, 6, 7):
        h.handle({**reset, "attempt": n, "backoff_minutes": 30})
    assert sent.count("tablewatch blocked: cleared data") == 2 and sent.count("tablewatch still blocked!") == 2  # 3 and 7

    h.handle({"type": "check", "target": "a", "date": "2026-12-15", "container_found": True})
    h.handle({"type": "check", "target": "a", "date": "2026-12-15", "container_found": True})
    assert sent[-1] == "tablewatch unblocked" and sent.count("tablewatch unblocked") == 1
    h.last_seen -= server_mod.STALE_AFTER + 1
    assert h.is_stale()  # the back-off ended with the good page, so quiet counts again


def test_login_pause_alerts(cfg, sent):
    h = EventHandler(cfg, BookedStore(cfg.settings.booked_path))
    h.handle({"type": "login_required", "target": "a", "site": "opentable", "date": "2026-12-15"})
    h.handle({"type": "login_required", "reminder": True})  # every ~5 min while paused: no re-alert
    assert sent == ["Sign in to OpenTable!"]
    h.handle({"type": "login_ok"})
    h.handle({"type": "login_ok"})
    assert sent == ["Sign in to OpenTable!", "tablewatch signed in"]
    h.last_login_alert -= server_mod.LOGIN_ALERT_EVERY + 1
    h.handle({"type": "login_required"})
    assert sent[-1] == "Sign in to the booking site!"  # no site in the event


def test_sign_in_asked_for_on_the_way_to_a_slot_always_alerts(cfg, sent):
    h = EventHandler(cfg, BookedStore(cfg.settings.booked_path))
    h.handle({"type": "login_required", "target": "a", "site": "opentable"})
    h.handle({"type": "login_ok"})
    h.handle({"type": "login_required", "target": "a", "site": "opentable", "booking": True})  # minutes later
    assert sent == ["Sign in to OpenTable!", "tablewatch signed in", "Sign in to OpenTable!"]
    h.handle({"type": "login_required", "site": "opentable", "reminder": True})
    assert len(sent) == 3  # reminders stay limited


def test_config_errors_are_readable(tmp_path):
    assert _target(next_days=1, earliest="9:00", latest="9:30").earliest == time(9, 0)
    for bad, match in (({"earliest": "7pm"}, "expected HH:MM"), ({"weekdays": ["fri", "funday"]}, "unknown weekday")):
        with pytest.raises(ValueError, match=match):
            _target(next_days=1, **bad)
    p = tmp_path / "c.yaml"
    p.write_text("settings: {page_gap_seconds: [20, 8]}\ntargets: [{name: a, url: https://www.opentable.com/r/x, party_size: 2, next_days: 1}]\n")
    with pytest.raises(ValueError, match="page_gap_seconds"):
        load_config(p)


def test_sites():
    t = _target(next_days=1)
    assert t.site.name == "opentable" and _target(next_days=1, url="https://www.opentable.ca/r/y").site.name == "opentable"
    assert t.page_url() == "https://www.opentable.com/r/x?covers=2"
    with pytest.raises(ValueError, match="no site adapter"):
        _target(next_days=1, url="https://example.com/r/x")
    from tablewatch.sites import label
    assert label("opentable") == "OpenTable" and label(None) == "the booking site"


# ---- /status: per-target last poll and last error
def _check_ev(name="a", **kw):
    return {"type": "check", "target": name, "date": "2026-11-10", "container_found": True, **kw}


def test_activity_starts_empty_for_configured_targets_only(cfg):
    ev = EventHandler(cfg, BookedStore(cfg.settings.booked_path))
    assert ev.target_activity() == {"a": {"last_poll": None, "last_error": None},
                                    "b": {"last_poll": None, "last_error": None}}


def test_poll_recorded(cfg, sent):
    ev = EventHandler(cfg, BookedStore(cfg.settings.booked_path))
    ev.handle(_check_ev("a"))
    act = ev.target_activity()
    assert act["a"]["last_poll"].endswith("+00:00") and act["a"]["last_error"] is None
    assert act["b"]["last_poll"] is None
    ev.handle(_check_ev("b", broken="Access Denied"))  # a broken page isn't a poll
    assert ev.target_activity()["b"]["last_poll"] is None


def test_error_recorded_then_cleared_by_next_good_poll(cfg, sent):
    ev = EventHandler(cfg, BookedStore(cfg.settings.booked_path))
    ev.handle({"type": "reset", "target": "a", "reason": "Access Denied https://x.test/?token=SECRET",
               "attempt": 1, "backoff_minutes": 5, "cleared": True})
    err = ev.target_activity()["a"]["last_error"]
    assert err["message"] == "Access Denied <url>" and "SECRET" not in str(err) and err["at"]
    ev.handle({"type": "failed", "target": "a", "slot": "2026-11-10T19:00", "message": "x" * 1000})
    assert len(ev.target_activity()["a"]["last_error"]["message"]) <= server_mod.MAX_ERROR + 3
    ev.handle(_check_ev("b"))  # another target's poll doesn't clear it
    assert ev.target_activity()["a"]["last_error"] is not None
    ev.handle(_check_ev("a"))
    assert ev.target_activity()["a"]["last_error"] is None and ev.target_activity()["a"]["last_poll"]


def test_error_kept_after_untargeted_error(cfg, sent):
    ev = EventHandler(cfg, BookedStore(cfg.settings.booked_path))
    ev.handle({"type": "reset", "target": "a", "reason": "Access Denied"})
    ev.handle({"type": "error", "message": "boom"})
    assert ev.target_activity()["a"]["last_error"]["message"] == "Access Denied"


def test_unknown_target_ignored(cfg, sent):
    ev = EventHandler(cfg, BookedStore(cfg.settings.booked_path))
    for name in ("nope", "?", "z" * 5000):
        ev.handle(_check_ev(name))
        ev.handle({"type": "failed", "target": name, "message": "m"})
    assert set(ev.target_activity()) == {"a", "b"}
    assert all(v == {"last_poll": None, "last_error": None} for v in ev.target_activity().values())


def test_status_http_has_activity_and_old_keys(cfg, sent):
    httpd, ev = server_mod.make_server(cfg, port=0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    port = httpd.server_address[1]
    try:
        def call(path, body=None):
            req = urllib.request.Request(f"http://127.0.0.1:{port}{path}", headers={"X-Tablewatch": "1"},
                                         data=None if body is None else json.dumps(body).encode())
            with urllib.request.urlopen(req) as r:
                return json.loads(r.read())
        call("/event", _check_ev("a"))
        st = call("/status")
        assert {"mode", "booked", "targets", "browser_last_seen_seconds_ago", "last_event", "stale",
                "stopped", "stale_after_seconds", "origins"} <= set(st)
        assert st["targets"] == ["a", "b"]
        assert st["target_activity"]["a"]["last_poll"] and st["target_activity"]["b"]["last_poll"] is None
    finally:
        httpd.shutdown()
        httpd.server_close()


def _blocking_notify(monkeypatch):
    """notify() that blocks until released, as a stuck notifier would; records what it was given."""
    entered, release, titles = threading.Event(), threading.Event(), []

    def slow(settings, alert):
        titles.append(alert.title)
        entered.set()
        assert release.wait(5)

    monkeypatch.setattr(server_mod, "notify", slow)
    return entered, release, titles


def test_alert_is_sent_outside_the_events_lock(cfg, monkeypatch):
    entered, release, titles = _blocking_notify(monkeypatch)
    h = EventHandler(cfg, BookedStore(cfg.settings.booked_path))
    ev = {"type": "found", "target": "a", "slot": "2026-11-20T19:30", "href": "https://x/y"}
    t = threading.Thread(target=h.handle, args=(ev,))
    t.start()
    try:
        assert entered.wait(5), "alert never sent"
        # The notifier is stuck mid-send: the lock must be free so /status-style readers and the
        # next event don't wait behind it.
        assert h.lock.acquire(timeout=1), "events.lock is held while the alert is being sent"
        h.lock.release()
        assert h.is_stale() is False
    finally:
        release.set()
        t.join(5)
    assert titles == ["Table open at a"]


def test_stale_alert_is_sent_outside_the_events_lock(cfg, monkeypatch):
    h = EventHandler(cfg, BookedStore(cfg.settings.booked_path))
    h.handle({"type": "hello"})
    h.last_seen -= server_mod.STALE_AFTER + 1
    entered, release, titles = _blocking_notify(monkeypatch)
    t = threading.Thread(target=h.check_stale)
    t.start()
    try:
        assert entered.wait(5)
        assert h.lock.acquire(timeout=1), "events.lock is held while the alert is being sent"
        h.lock.release()
    finally:
        release.set()
        t.join(5)
    assert titles == ["tablewatch stopped checking"]


def test_alerts_keep_order(cfg, sent):
    h = EventHandler(cfg, BookedStore(cfg.settings.booked_path))
    h.handle({"type": "booked", "target": "a", "slot": "2026-11-20T19:30"})
    h.handle({"type": "login_required", "site": "opentable"})
    assert sent == ["Booked a!", "Sign in to OpenTable!"]


def test_alerts_still_sent_and_lock_freed_when_the_handler_raises(cfg, sent, monkeypatch):
    h = EventHandler(cfg, BookedStore(cfg.settings.booked_path))

    def boom(ev):
        h._alert("queued before the crash", "m", 3, "x")
        raise RuntimeError("boom")

    monkeypatch.setattr(h, "_tab_event", boom)
    with pytest.raises(RuntimeError):
        h.handle({"type": "log"})
    assert sent == ["queued before the crash"]
    assert h.lock.acquire(timeout=1)
    h.lock.release()


def test_one_failing_send_does_not_drop_the_other_alerts(cfg, monkeypatch):
    got = []

    def flaky(settings, alert):
        got.append(alert.title)
        if len(got) == 1:
            raise OSError("down")

    monkeypatch.setattr(server_mod, "notify", flaky)
    h = EventHandler(cfg, BookedStore(cfg.settings.booked_path))
    with h._locked():
        h._alert("one", "m", 3, "x")
        h._alert("two", "m", 3, "x")
    assert got == ["one", "two"]


def _booked_ev(slot, **kw):
    return {"type": "booked", "target": "a", "slot": slot, **kw}


@pytest.fixture
def alerts(monkeypatch):
    calls = []
    monkeypatch.setattr(server_mod, "notify", lambda s, alert: calls.append(alert))
    return calls


def test_second_booking_at_another_slot_alerts_once(cfg, alerts):
    """A's click times out, B is booked, then A's confirmation turns up: two tables, and the user must hear."""
    h = EventHandler(cfg, BookedStore(cfg.settings.booked_path))
    a, b = "2026-07-01T19:00", "2026-07-02T20:00"
    h.handle({"type": "failed", "unknown": True, "target": "a", "slot": a, "message": "no confirmation was seen",
              "clicked_at": 1, "late": True})
    h.handle(_booked_ev(b))
    alerts.clear()

    h.handle(_booked_ev(a, late=True))
    assert len(alerts) == 1
    assert "both appear booked" in alerts[0].message and "cancel one" in alerts[0].message
    assert "Jul 01" in alerts[0].message and "Jul 02" in alerts[0].message

    # Repeats of either slot stay silent, also after a restart.
    h.handle(_booked_ev(a, late=True))
    h.handle(_booked_ev(b))
    h = EventHandler(cfg, BookedStore(cfg.settings.booked_path))
    h.handle(_booked_ev(a))
    h.handle(_booked_ev(b))
    assert len(alerts) == 1
    assert h.booked.slot("a") == "2026-07-02T20:00:00"  # the first booking stays the record


@pytest.mark.parametrize("first, second", [(True, False), (False, True), (True, True)])
def test_second_booking_seen_only_as_page_text_is_not_called_sure(cfg, alerts, first, second):
    h = EventHandler(cfg, BookedStore(cfg.settings.booked_path))
    h.handle(_booked_ev("2026-07-01T19:00", unverified=first))
    alerts.clear()
    h.handle(_booked_ev("2026-07-01T20:00", unverified=second))  # same day, another time
    assert len(alerts) == 1
    assert "appear booked" not in alerts[0].message
    assert "may" in alerts[0].message and "check your reservations" in alerts[0].message


def test_second_booking_with_a_failed_save_alerts_once_and_is_saved_on_resend(cfg, alerts, monkeypatch):
    h = EventHandler(cfg, BookedStore(cfg.settings.booked_path))
    h.handle(_booked_ev("2026-07-01T19:00"))
    alerts.clear()

    def full(*a):
        raise OSError(28, "No space left on device")

    ev = _booked_ev("2026-07-02T20:00")
    with monkeypatch.context() as m:
        m.setattr(store_mod, "_write", full)
        assert h.handle(ev) == {"ok": True, "booked": True, "saved": False}
        assert h.handle(ev)["saved"] is False  # resent by the extension: still one alert
    assert h.handle(ev) == {"ok": True, "booked": True}
    assert len(alerts) == 1
    assert BookedStore(cfg.settings.booked_path).data["a"]["also"] == [{"slot": "2026-07-02T20:00:00"}]


def test_second_booking_alert_is_kept_until_sent(cfg, alerts):
    h = EventHandler(cfg, BookedStore(cfg.settings.booked_path))
    h.handle(_booked_ev("2026-07-01T19:00"))
    h.handle(_booked_ev("2026-07-02T20:00"))
    kept = AlertStore(cfg.settings.booked_path.with_name("alerts.json"), cfg.settings.tz).unsent()
    assert [a.title for a in kept] == ["Booked a!", "Two bookings at a!"]


def test_third_booking_lists_every_slot(cfg, alerts):
    h = EventHandler(cfg, BookedStore(cfg.settings.booked_path))
    for day in (1, 2, 3):
        h.handle(_booked_ev(f"2026-07-0{day}T19:00"))
    assert len(alerts) == 3
    assert all(f"Jul 0{day}" in alerts[-1].message for day in (1, 2, 3))
    assert "all appear booked" in alerts[-1].message


@pytest.mark.parametrize("first, second", [("2026-07-01T19:00", ""), ("2026-07-01T19:00", "soon"),
                                           ("soon", "soon"), ("2026-07-01T19:00", "2026-07-01T19:00:00")])
def test_a_slot_that_may_be_the_same_booking_stays_silent(cfg, alerts, first, second):
    h = EventHandler(cfg, BookedStore(cfg.settings.booked_path))
    h.handle(_booked_ev(first))
    h.handle(_booked_ev(second))
    assert len(alerts) == 1
