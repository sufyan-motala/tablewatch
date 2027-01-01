"""Local control server for the tablewatch Chrome extension.

The extension, in your own logged-in Chrome, loads the pages and clicks. This server decides what to
check, remembers bookings, logs everything (`docker compose logs`) and sends alerts.

  GET  /plan    what to check this round
  POST /event   everything the browser does
  POST /page-text  the page's text after an unconfirmed booking click: saved to a private file, nothing else
  GET  /status  mode, ledger, last browser activity, `stale`, per-target last poll / last error
                (read by the extension)
  GET  /health  liveness for the Docker healthcheck (no auth)

Everything but /health needs `X-Tablewatch: 1` and a localhost Host header. A web page can't send a
custom header without a CORS preflight we never approve, and the Host check stops DNS rebinding.
"""
from __future__ import annotations

import json
import logging
import re
import threading
import time as _time
from datetime import date, datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

from .config import Config, Release, Target
from . import sites
from .notify import DEFAULT, HIGH, LOW, URGENT, Alert, notify
from .store import AlertStore, BookedStore, PageTextStore, fmt_time

log = logging.getLogger("tablewatch")
blog = logging.getLogger("tablewatch.browser")  # what the extension reports

STALE_AFTER = 10 * 60  # alert when the bot tab is quiet this long (longer with long pauses: stale_after())
PAUSE_GRACE = 5 * 60  # on top of the longest configured pause: page loads, throttled background timers
RECOVERY_GRACE = 3 * 60  # after the extension restarts the tab, it should check in within this long
NO_RECOVERY_AFTER = 5 * 60  # the extension should have tried a restart this long after the stale alert
BLOCKED_ALERT_EVERY = 60 * 60
LOGIN_ALERT_EVERY = 30 * 60
# Markup drift: a slots box found with nothing readable in it. Alert after this many such checks of the same
# target and date with no readable check in between (one half-rendered page is no reason to page anyone, nor
# are a few of them on different dates in one round), then at most this often.
DRIFT_AFTER = 2
DRIFT_ALERT_EVERY = 6 * 60 * 60
DRIFT_KEYS = 256
MAX_RESET_BACKOFF = 60  # minutes a "reset" event may ask the server to stay quiet (content.js RESET_BACKOFF_MIN tops out at 30)
QUIET_BEFORE_RELEASE = timedelta(minutes=5)  # no regular checks this long before a release
LOCAL_HOSTS = {"127.0.0.1", "localhost", "[::1]"}
MAX_BODY = 256 * 1024  # bytes; real events are a few KB (the largest carries 3000 chars of markup)
REQUEST_TIMEOUT = 30  # seconds a connection may sit idle mid-request before it is dropped
MAX_ERROR = 200  # chars of an error message kept for /status
MAX_STR = 8000  # chars per string field, so one event can't flood the logs or alerts


# ---------------------------------------------------------------- plan
def _check(t: Target, day: date) -> dict:
    return {
        "target": t.name,
        "site": t.site.name,
        "date": day.isoformat(),
        "party_size": t.party_size,
        "url": t.page_url(f"{day}T{t.preferred:%H:%M}"),
        "earliest": f"{t.earliest:%H:%M}",
        "latest": f"{t.latest:%H:%M}",
        "preferred": f"{t.preferred:%H:%M}",
        "seating": t.seating,
    }


def release_window(r: Release, now: datetime) -> tuple[datetime, datetime]:
    """The (start, end) of the current or next release window.

    Yesterday's window counts while it is still open: a window can run past midnight (23:55 for 10 min,
    or a `delay_seconds` that crosses 00:00).
    """
    for offset in (-1, 0, 1):
        start = datetime.combine(now.date() + timedelta(days=offset), r.at) + timedelta(seconds=r.delay_seconds)
        end = start + timedelta(minutes=r.for_minutes)
        if now < end:
            return start, end
    raise AssertionError("unreachable: tomorrow's window always ends after now")


def release_day(r: Release, start: datetime) -> date:
    """The date a window starting at `start` releases: `days_ahead` after the day of its `at`."""
    return (start - timedelta(seconds=r.delay_seconds)).date() + timedelta(days=r.days_ahead)


def build_plan(cfg: Config, booked: BookedStore, now: datetime) -> dict:
    """The round of checks the bot tab should run. `now` is restaurant-local, naive.

    Normally every unbooked target x date. During a release window only the newly released date of the
    releasing target(s), retried every `retry_seconds`. Just before one, nothing.
    """
    s = cfg.settings
    targets = [t for t in cfg.targets if not booked.has(t.name)]
    releasing, retries, wakes = [], [], []
    for t in filter(lambda t: t.release, targets):
        start, _ = release_window(t.release, now)
        day = release_day(t.release, start)
        if t.weekdays is not None and day.weekday() not in t.weekdays:
            continue  # this window releases an excluded weekday: act as a normal target, no wake/quiet
        if start <= now:
            releasing.append(_check(t, day))
            retries.append(t.release.retry_seconds)
        else:
            wakes.append(start)
    wake = min(wakes, default=None)
    ms = lambda t: int(t.replace(tzinfo=s.tz).timestamp() * 1000)  # noqa: E731
    plan = {
        "mode": s.mode,
        "not_before": f"{now:%Y-%m-%dT%H:%M}",
        "release": bool(releasing),
        # epoch ms of the next release window: the tab never sleeps past it
        "wake_at": ms(wake) if wake else None,
    }
    if releasing:
        gap = min(retries) * 1000
        return plan | {"checks": releasing, "round_gap_ms": [gap, gap + 3000], "page_gap_ms": [2000, 4000]}
    quiet = wake is not None and wake - now <= QUIET_BEFORE_RELEASE
    return plan | {
        # epoch ms the quiet minutes before it start: a round already running stops there
        "quiet_at": ms(wake - QUIET_BEFORE_RELEASE) if wake else None,
        "checks": [] if quiet else [_check(t, d) for t in targets for d in t.resolve_dates(now.date())],
        "round_gap_ms": [s.poll_interval_seconds * 1000, (s.poll_interval_seconds + s.jitter_seconds) * 1000],
        "page_gap_ms": [s.page_gap_seconds[0] * 1000, s.page_gap_seconds[1] * 1000],
    }


def stale_after(cfg: Config) -> int:
    """Seconds without an event before the bot tab counts as dead. The tab reports nothing while it waits
    between rounds or pages, so this must outlast the longest wait the config asks for."""
    s = cfg.settings
    pauses = [s.poll_interval_seconds + s.jitter_seconds, s.page_gap_seconds[1],
              *(t.release.retry_seconds for t in cfg.targets if t.release)]
    return max(STALE_AFTER, max(pauses) + PAUSE_GRACE)


# ---------------------------------------------------------------- events
def _fmt(slot: str) -> str:
    try:
        return datetime.fromisoformat(slot).strftime("%a %b %d %I:%M %p")
    except (TypeError, ValueError):
        return slot or "?"


def _times(slots) -> str:
    return "[" + ", ".join(str(s)[11:16] or str(s) for s in slots or []) + "]"


# Fields the extension sends (content.js, sites/*.js, background.js), by the type _tab_event expects.
# Anything else is kept as is, and some of it changes what the server does (`unknown`, `unverified`, `late`).
_STR_FIELDS = ("type", "source", "target", "slot", "href", "message", "date", "site", "url", "title",
               "reason", "error", "stack", "terms", "version", "mode", "html", "picked", "reloaded",
               "charge")
_INT_FIELDS = ("attempt", "backoff_minutes", "shown", "checks", "quiet_minutes", "clicked_at")
_LIST_FIELDS = ("acceptable", "shown_times", "boxes", "agreed", "options", "wanted")


def _clip(s: str) -> str:
    return s if len(s) <= MAX_STR else s[:MAX_STR] + "...[truncated]"


def _iso(ts: float) -> str:
    return datetime.fromtimestamp(ts, timezone.utc).isoformat(timespec="seconds")


def _short_error(text: str) -> str:
    """An error message safe to show in /status: URLs (which can carry tokens) removed, clipped."""
    text = re.sub(r"https?://\S+", "<url>", text or "")
    return text if len(text) <= MAX_ERROR else text[:MAX_ERROR] + "..."


def clean_event(ev: dict) -> dict:
    """Coerce the fields _tab_event reads to the types it expects, so a malformed event is logged
    instead of raising halfway through (and losing, say, a "booked" record)."""
    ev = dict(ev)
    for k in _STR_FIELDS:
        if ev.get(k) is not None:
            ev[k] = _clip(ev[k] if isinstance(ev[k], str) else str(ev[k]))
    for k in _INT_FIELDS:
        if k in ev and ev[k] is not None:
            try:
                ev[k] = int(ev[k])
            except (TypeError, ValueError, OverflowError):
                ev[k] = 0
    for k in _LIST_FIELDS:
        if k in ev and ev[k] is not None and not isinstance(ev[k], list):
            ev[k] = []
    if ev.get("acceptable"):  # kept in `alerted`, so a bad item would break later checks too
        ev["acceptable"] = [_clip(s) for s in ev["acceptable"] if isinstance(s, str)]
    if ev.get("agreed"):
        ev["agreed"] = [b for b in ev["agreed"] if isinstance(b, dict)]
    return ev


class _LockedAlerts:
    """Context manager: hold `handler.lock`, buffer alerts, send them after the lock is released.
    Not re-entrant (neither is the lock)."""

    def __init__(self, handler):
        self.h = handler

    def __enter__(self):
        self.h.lock.acquire()
        self.h._tl.outbox = []

    def __exit__(self, *exc):
        outbox, self.h._tl.outbox = self.h._tl.outbox, None
        self.h.lock.release()
        for alert in outbox:  # outside the lock; one failing send must not drop the rest
            try:
                notify(self.h.cfg.settings, alert)
            except Exception:  # noqa: BLE001
                log.exception("sending alert %r failed", alert.title)


class EventHandler:
    """What the browser reports -> logs, alerts, ledger. Kept apart from HTTP for testing."""

    def __init__(self, cfg: Config, booked: BookedStore):
        self.cfg, self.booked = cfg, booked
        self.unsent = AlertStore(booked.path.with_name("alerts.json"), cfg.settings.tz)
        self.stale_after = stale_after(cfg)
        self.lock = threading.Lock()
        self._tl = threading.local()  # alerts queued while the lock is held, sent after it's released
        self.alerted: set[tuple[str, str, str]] = set()  # (kind, target, slot) already alerted
        self.last_seen: float | None = None  # last event from the bot tab
        self.last_event: dict | None = None
        self.stopped = False  # the user pressed Stop: quiet is expected
        self.quiet_until = 0.0  # backing off after a reset until then: quiet is expected
        self.stale_at: float | None = None  # when the "stopped checking" alert went out
        self.recovered_at: float | None = None  # when the extension last restarted the tab
        self.recovery_failed_warned = self.no_recovery_warned = False
        self.reset_streak = 0  # broken pages in a row
        self.login_paused = False
        self.last_login_alert = self.last_blocked_alert = self.last_drift_alert = 0.0
        # (target, date) -> checks with a slots box but no readable slots, since the last readable check anywhere.
        # Only configured target names, at most DRIFT_KEYS of them, so this can't grow from what the browser sends.
        self.unreadable: dict[tuple[str, str], int] = {}
        self.drift_alerted = False  # the "can't read" alert went out and slots haven't been read since
        # Only configured target names are ever keys, so this can't grow from what the browser sends.
        self.activity: dict[str, dict] = {t.name: {"last_poll": None, "last_error": None}
                                          for t in cfg.targets}

    def resend_alerts(self) -> None:
        """At startup: the alerts about bookings that the last run didn't get to send."""
        for alert in self.unsent.unsent():
            notify(self.cfg.settings, alert)

    def _alert(self, title: str, message: str, priority: int, tag: str, keep: str | None = None,
               also_booked: bool = False, **kw) -> None:
        """Queue an alert. `keep`: a key to store it under until it's sent, so a crash can't lose it.
        `also_booked`: a booking for its target was already reported (only with `keep`).
        It is sent by `_LockedAlerts.__exit__` once `self.lock` is released, so a slow or blocked notifier can
        never hold up /status or the next event."""
        alert = Alert(title, message, priority, [tag], **kw)
        if keep:
            self.unsent.add(keep, alert, also_booked)
        self._queue(alert)

    def _queue(self, alert: Alert) -> None:
        outbox = getattr(self._tl, "outbox", None)
        if outbox is None:
            notify(self.cfg.settings, alert)  # not under the lock: send now
        else:
            outbox.append(alert)

    def _locked(self):
        """`with self._locked():` takes the lock, collects alerts meanwhile, sends them after release."""
        return _LockedAlerts(self)

    def _alert_once(self, kind: str, name: str, slot: str, *args, **kw) -> bool:
        """One alert per (kind, target, slot): a slot that stays open doesn't re-alert every round.
        True if this call alerted."""
        if (kind, name, slot) in self.alerted:
            return False
        self.alerted.add((kind, name, slot))
        self._alert(*args, **kw)
        return True

    def _target(self, name: str) -> Target | None:
        return next((t for t in self.cfg.targets if t.name == name), None)

    def _book_actions(self, name: str, slot: str, href: str | None) -> list[tuple[str, str]]:
        """Buttons: the slot's own link, and the restaurant page at that time (in case the link expired)."""
        t = self._target(name)
        page = t and t.page_url(slot)
        acts = [("Book this slot", href)] if href else []
        if page and page != href:
            acts.append(("Restaurant page", page))
        return acts

    def handle(self, ev: dict) -> dict:
        ev = clean_event(ev)
        with self._locked():
            if ev.get("source") == "extension":  # the background worker, not the bot tab
                return self._extension_event(ev)
            return self._tab_event(ev)

    def _tab_event(self, ev: dict) -> dict:
        kind, name = ev.get("type"), ev.get("target", "?")
        slot, href, msg = ev.get("slot") or "", ev.get("href"), ev.get("message", "")
        where = f"{name} {ev.get('date') or slot[:10]}"
        at = f"{where} {slot[11:16]}"

        # Any event means the tab is alive, except a `late` one: the outcome of a click, from a tab that
        # was stopped or replaced since (it mustn't undo Stop and then raise "stopped checking").
        if not ev.get("late"):
            if self.recovered_at is not None:
                blog.info("bot tab is running again after the recovery")
                self._alert("tablewatch running again", "The bot tab is checking again after the recovery.",
                            LOW, "white_check_mark")
            self.last_seen, self.last_event = _time.time(), ev
            self.stale_at = self.recovered_at = None
            self.recovery_failed_warned = self.no_recovery_warned = False
            self.stopped = kind == "stopped"

        self._record_activity(kind, name, ev)

        match kind:
            case "hello":
                self.quiet_until = 0.0  # Start was pressed: checking again now, not waiting out a back-off
                blog.info("browser connected: extension v%s, tab %s", ev.get("version"), ev.get("url"))
            case "round":
                blog.info("%s: %s checks, mode=%s, script v%s",
                          "RELEASE WINDOW round" if ev.get("release") else "round start",
                          ev.get("checks"), ev.get("mode"), ev.get("version", "?"))
            case "idle":
                blog.info("tab idle: %s", msg)
            case "check":
                self._on_check(ev, name, slot, href, where)
            case "reset":
                self._on_reset(ev, where)
            case "login_required":
                self.login_paused = True
                blog.warning("NOT SIGNED IN to %s%s - paused until you sign in in the bot tab",
                             sites.label(ev.get("site")), "" if ev.get("reminder") else f" ({where})")
                # `booking`: asked for on the way to an open slot (the extension sends it at most once a day per
                # Start). Always alert: nothing else tells the user that everything is paused now.
                if ev.get("booking") or _time.time() - self.last_login_alert > LOGIN_ALERT_EVERY:
                    self.last_login_alert = _time.time()
                    site = sites.label(ev.get("site"))
                    self._alert(f"Sign in to {site}!", f"tablewatch is paused: the bot tab isn't signed in to "
                                f"{site}, so it can't book. Sign in in the bot tab; it continues by itself.",
                                URGENT, "key")
            case "login_ok":
                blog.info("signed in - continuing")
                if self.login_paused:
                    self.login_paused = False
                    self._alert("tablewatch signed in", "Signed in - checking again.",
                                LOW, "white_check_mark")
            case "booking_page":
                blog.log(logging.INFO if ev.get("button") else logging.WARNING,
                         "%s: booking form reached, confirm button %s, card form %s, title=%r", at,
                         "FOUND" if ev.get("button") else "MISSING",
                         "detected" if ev.get("needs_card") else "not detected", ev.get("title"))
                for box in ev.get("agreed") or []:
                    blog.info("%s: %s checkbox %r", at, "ticked" if box.get("checked") else "COULD NOT TICK",
                              box.get("label"))
                if ev.get("terms"):
                    blog.info("%s: restaurant terms: %s", at, ev["terms"])
                if ev.get("charge"):
                    blog.warning("%s: booking page mentions a charge: %r (book mode would not press Complete)",
                                 at, ev["charge"])
            case "seating":
                blog.info("%s: seating options %s -> %s", at, ev.get("options"),
                          ev.get("picked") or f"none acceptable (want {ev.get('wanted')})")
            case "rehearsed":
                blog.info("%s: REHEARSAL OK - stopped before confirming", at)
                self._alert_once(kind, name, slot, f"Rehearsal OK: {name}",
                                 f"{_fmt(slot)} - reached the booking form, didn't book",
                                 LOW, "white_check_mark", click=href)
            case "found":
                blog.info("%s: slot found (alert mode)", at)
                self._alert_once(kind, name, slot, f"Table open at {name}",
                                 f"{_fmt(slot)} - tap to book before it's gone", URGENT, "rotating_light",
                                 click=href, actions=self._book_actions(name, slot, href))
            case "failed" if ev.get("unknown"):  # clicked, then lost sight: it may well be booked
                blog.warning("%s: booking outcome UNKNOWN: %s", at, msg)
                # The extension holds the target for an hour from the click (background.js, INFLIGHT_MS). As a clock
                # time: the alert may arrive hours late.
                now, clicked = _time.time(), ev.get("clicked_at")
                ends = (min(now * 1000, max(0, clicked)) / 1000 if isinstance(clicked, (int, float)) else now) + 3600
                again = f"from {fmt_time(ends, self.cfg.settings.tz)}" if ends > now else "already"
                # Once per click, not per slot: the slot may be clicked again after the hour's hold.
                self._alert_once(f"unknown {ev.get('clicked_at')}", name, slot, f"Check your reservations: {name}",
                                 f"{_fmt(slot)}: the booking button was pressed, but {msg}. It may be booked - "
                                 "check before booking it yourself; if it is, remove the target now "
                                 f"(it may be watched again {again}).",
                                 URGENT, "warning", keep=f"unknown {name} {slot} {ev.get('clicked_at')}",
                                 also_booked=self.booked.has(name))
            case "failed":
                blog.warning("%s: booking failed: %s  %s", at, msg, href or "")
                # The hold itself is in the extension (background.js, `manual`), and only book mode has one.
                paused = (" This target is now paused for 1 hour. If you book by hand, remove the target: "
                          "after the hour tablewatch may book another table."
                          if self.cfg.settings.mode == "book" else "")
                alerted = self._alert_once(
                    kind, name, slot, f"Book {name} manually!",
                    f"{_fmt(slot)} is open but auto-booking failed: {msg}. Tap to book it yourself now.{paused}",
                    URGENT, "warning", click=href, actions=self._book_actions(name, slot, href))
                # The extension books nothing for the target for an hour after an alert, not after a repeat.
                return {"ok": True, "booked": self.booked.has(name), "alerted": alerted}
            case "booked":
                # `unverified`: the only sign was text that may not be a confirmation. Recorded all the same, so the
                # target is never booked twice; only what the user is told differs.
                unverified = bool(ev.get("unverified"))
                blog.info("%s: BOOKED%s", at, " (UNVERIFIED)" if unverified else "")  # no URL: it can carry a token
                self.unsent.mark_booked(f"unknown {name}")
                if not self.booked.has(name):
                    try:
                        when = datetime.fromisoformat(slot)
                    except ValueError:  # still record it: the ledger is what stops a double booking
                        when = datetime.now()
                    t = self._target(name)
                    terms = f"\nRestaurant terms you agreed to: {ev['terms']}" if ev.get("terms") else ""
                    who = f"{_fmt(slot)}{f' for {t.party_size}' if t else ''}"
                    if unverified:
                        alert = Alert(f"Check your reservations: {name}",
                                      f"{who}: the booking button was pressed, but the only sign of a confirmation was "
                                      "text that may be a review. You may NOT have a table: "
                                      "check your reservations or email. tablewatch won't try this target again; if "
                                      f"there is no booking, delete it from {self.booked.path.name} and restart.{terms}",
                                      URGENT, ["warning"])
                    else:
                        alert = Alert(f"Booked {name}!", f"{who}. Check your email for the confirmation.{terms}",
                                      HIGH, ["tada"])  # no click URL: ntfy topics may be public
                    # Before the ledger: killed after it, a resent "booked" is a repeat and alerts nobody.
                    self.unsent.add(f"booked {name} {slot}", alert)
                    try:
                        self.booked.add(name, when, unverified)  # no URL: it can carry a booking token
                    except OSError as e:  # the booking is real: still tell the user, and that it isn't saved
                        log.error("BOOKED %s but writing %s failed: %s", name, self.booked.path, e)
                        alert.priority = URGENT
                        alert.message += (f"\nCouldn't save it to {self.booked.path.name} ({e.strerror or e}): after a "
                                          f"restart tablewatch could book {name} again. Remove the target or fix "
                                          "the data directory now.")
                    self._queue(alert)
                elif bookings := self.booked.another_booking(name, slot):
                    self._on_another_booking(name, bookings, unverified, ev.get("terms"))
                elif self.booked.unsaved:  # resent because of that: the disk may have room again
                    try:
                        self.booked.save()
                        log.info("%s saved after all", self.booked.path)
                    except OSError as e:
                        log.error("writing %s still fails: %s", self.booked.path, e)
                if self.booked.unsaved:  # the extension keeps the event (see do_POST), and the target out of every plan
                    return {"ok": True, "booked": True, "saved": False}
            case "blocked":
                blog.warning("%s busy page - browser backing off 5 min", sites.label(ev.get("site"), "site"))
                if _time.time() - self.last_blocked_alert > BLOCKED_ALERT_EVERY:
                    self.last_blocked_alert = _time.time()
                    self._alert("tablewatch paused", f"{sites.label(ev.get('site'), 'The site')} showed its busy page - backing off 5 min, then retrying",
                                DEFAULT, "hourglass")
            case "error":
                blog.error("script error on %s: %s\n%s", ev.get("url"), msg, ev.get("stack", ""))
            case "stopped":
                blog.info("stopped by user")
            case "log":
                blog.info("%s", msg)
            case "warn":
                blog.warning("%s: %s", where, msg)
            case _:
                blog.warning("unknown event type %r: %s", kind, ev)
                return {"ok": False, "error": f"unknown event type {kind!r}"}
        return {"ok": True, "booked": self.booked.has(name)}

    def _on_another_booking(self, name: str, bookings: list[tuple[str, bool]], unverified: bool,
                            terms: str | None) -> None:
        """A booked target was booked again at another slot: the user may hold two tables. `bookings`: see
        BookedStore.another_booking(); `unverified` is about the last one."""
        slot = bookings[-1][0]
        slots = " and ".join(_fmt(s) for s, _ in bookings)
        blog.warning("%s %s: ANOTHER BOOKING%s for a booked target", name, slot, " (UNVERIFIED)" if unverified else "")
        two = len(bookings) == 2
        if unverified or any(u for _, u in bookings):
            title = f"Check your reservations: {name}"
            message = (f"You may have {'two' if two else 'several'} tables: {slots}. At least one was seen only as "
                       "text that may be a review, so check your reservations or email, and if "
                       f"{'both are' if two else 'more than one is'} there, cancel {'one' if two else 'the extras'}.")
        else:
            title = f"{'Two' if two else 'Several'} bookings at {name}!"
            message = (f"{slots} {'both' if two else 'all'} appear booked. Check your email and "
                       f"cancel {'one' if two else 'all but one'}.")
        if terms:
            message += f"\nRestaurant terms you agreed to for {_fmt(slot)}: {terms}"
        alert = Alert(title, message, URGENT, ["warning"])
        self.unsent.add(f"second {name} {slot}", alert)  # before the ledger, as for the first booking
        try:
            self.booked.add_also(name, slot, unverified)
        except OSError as e:  # the extension resends it (see do_POST); it's in memory, so that stays silent
            log.error("writing %s failed: %s", self.booked.path, e)
        self._queue(alert)

    def _record_activity(self, kind: str | None, name: str, ev: dict) -> None:
        """Per-target last poll and last error for /status. Unknown target names are ignored.

        A poll is a `check` event that read a real page (not `broken`). A `reset` (broken page) or
        `failed` (booking failed) event is that target's last error. The error stays until the next
        successful poll of the same target clears it.
        """
        a = self.activity.get(name)
        if a is None:
            return
        now = _time.time()
        if kind == "check" and not ev.get("broken"):
            a["last_poll"], a["last_error"] = _iso(now), None
        elif kind == "reset":
            a["last_error"] = {"at": _iso(now), "message": _short_error(ev.get("reason") or "broken page")}
        elif kind == "failed":
            a["last_error"] = {"at": _iso(now), "message": _short_error(ev.get("message") or "booking failed")}

    def _on_check(self, ev: dict, name: str, slot: str, href: str | None, where: str) -> None:
        if ev.get("broken"):
            return  # the "reset" event that follows explains it
        # A slot no longer offered has closed (no slots box at all is how a fully booked day shows):
        # forget its alerts so a reopening alerts again.
        acceptable = (ev.get("acceptable") or []) if ev.get("container_found") else []
        day = ev.get("date") or ""
        self.alerted = {a for a in self.alerted
                        if not (a[1] == name and day and a[2][:10] == day and a[2] not in acceptable)}
        # "offered" isn't an alert: it marks the slots seen before, so that one that opens during a hold stands out.
        new = [s for s in acceptable if ("offered", name, s) not in self.alerted]
        self.alerted.update(("offered", name, s) for s in new)
        if not ev.get("container_found"):
            blog.warning("%s: no time slots on page (title=%r). Fully booked, page didn't load, or the site "
                         "changed its markup (see its adapter in extension/sites/). url=%s",
                         where, ev.get("title"), ev.get("url"))
        else:
            if ev.get("html"):
                blog.warning("%s: time slots box found but no slots readable in it; markup:\n%s",
                             where, ev["html"])
            if ev.get("html") or ev.get("shown"):  # an empty box without markup says nothing either way
                self._on_readability(name, day, where, readable=not ev.get("html"))
            if len(ev.get("boxes") or []) > 1:
                blog.info("%s: times boxes on page: %s", where, ev["boxes"])
            acceptable = ev.get("acceptable") or []
            blog.info("%s: %d slots shown %s, %d in window %s%s", where, ev.get("shown", 0),
                      _times(ev.get("shown_times")), len(acceptable), _times(acceptable),
                      f" -> picked {slot[11:16]}" if slot else "")
            if slot and self.cfg.settings.mode == "book":
                more = f" (+{len(acceptable) - 1} more)" if len(acceptable) > 1 else ""
                self._alert_once("opening", name, slot, f"Opening at {name}",
                                 f"{_fmt(slot)}{more} - trying to book it now...", HIGH, "fork_and_knife",
                                 click=href, actions=self._book_actions(name, slot, href))
            if new and ev.get("held"):  # paused after a "Book manually" alert: nobody else will book it
                more = f" (+{len(new) - 1} more)" if len(new) > 1 else ""
                self._alert_once("opening", name, new[0], f"Opening at {name}",
                                 f"{_fmt(new[0])}{more} - not booking it: this target is paused for an hour after its "
                                 "\"Book manually\" alert. Tap to book it yourself, unless you already have a table. "
                                 "If you book by hand, remove the target.", URGENT, "fork_and_knife",
                                 click=t.page_url(new[0]) if (t := self._target(name)) else None,
                                 actions=self._book_actions(name, new[0], None))
        if self.reset_streak:
            blog.info("%s: page loads normally again after %d browsing-data reset(s)", where, self.reset_streak)
            self._alert("tablewatch unblocked", f"Pages load normally again after {self.reset_streak} browsing-data "
                        "reset(s). Back to checking.", LOW, "white_check_mark")
            self.reset_streak, self.quiet_until = 0, 0.0  # the back-off is over

    def _on_readability(self, name: str, day: str, where: str, readable: bool) -> None:
        """Alert when the slots box keeps showing up with nothing readable in it: the site has probably changed
        its markup and the bot is watching nothing. (No slots box at all is not counted: that is also how a fully
        booked day looks.) Rate-limited; a LOW all-clear once slots are read again, only if the alert went out."""
        if readable:
            if self.drift_alerted:
                blog.info("%s: time slots readable again", where)
                self._alert("tablewatch reading slots again", "Time slots are readable again - back to "
                            "watching normally.", LOW, "white_check_mark")
            self.unreadable, self.drift_alerted = {}, False
            return
        t = self._target(name)
        if not t:
            return
        key = (name, day)
        if key not in self.unreadable and len(self.unreadable) >= DRIFT_KEYS:
            del self.unreadable[next(iter(self.unreadable))]  # the oldest
        n = self.unreadable[key] = self.unreadable.get(key, 0) + 1
        now = _time.time()
        if n < DRIFT_AFTER or now - self.last_drift_alert <= DRIFT_ALERT_EVERY:
            return
        self.last_drift_alert, self.drift_alerted = now, True
        site = t.site.name
        log.error("%d checks in a row of %s found the time slots box but couldn't read any slots in it: "
                  "the site's markup has probably changed", n, where)
        # No URL: it can carry tokens, and ntfy topics may be public.
        self._alert("tablewatch can't read slots!",
                    f"{n} checks in a row of {where} found {sites.label(site)}'s time "
                    "slots box but no slots readable in it, so tablewatch may be watching nothing. The site "
                    f"probably changed its markup: the adapter extension/sites/{site}.js needs fixing. The "
                    "server logs have the box's markup.", HIGH, "construction")

    def _on_reset(self, ev: dict, where: str) -> None:
        """The bot tab hit a broken page (Access Denied, ...), cleared browsing data and is backing off."""
        # Clamped: a huge back-off would overflow below (the request dies unanswered, so the extension resends
        # it forever) or silence the stale alert for good.
        n = max(1, int(ev.get("attempt") or 1))
        mins = min(max(0, int(ev.get("backoff_minutes") or 0)), MAX_RESET_BACKOFF)
        reason = ev.get("reason", "broken page")
        cleared = ("cleared the last hour of browsing data" if ev.get("cleared")
                   else f"clearing browsing data FAILED ({ev.get('error')})")
        blog.warning("%s: %s - %s (reset #%d in a row), retrying in %d min", where, reason, cleared, n, mins)
        self.reset_streak = n
        self.quiet_until = _time.time() + mins * 60
        # Alert on the first three in a row, then every fourth (they're 30 min apart by then).
        if n <= 2:
            self._alert("tablewatch blocked: cleared data", f"{reason} on {where}. It {cleared} and retries in "
                        f"{mins} min. If you were signed out, sign in again in the bot tab.", HIGH, "broom")
        elif n % 4 == 3:
            self._alert("tablewatch still blocked!", f"{reason} - {n} browsing-data resets in a row haven't fixed it. "
                        f"Retrying every {mins} min. Check the bot tab (signed in?), or slow down "
                        "poll_interval_seconds.", URGENT, "rotating_light")

    def _extension_event(self, ev: dict) -> dict:
        kind, msg = ev.get("type"), ev.get("message", "")
        if kind == "recovered":
            blog.warning("extension: %s", msg)
            self.recovered_at, self.recovery_failed_warned = _time.time(), False
            cleared = "Cleared the last hour of browsing data" if ev.get("cleared") else "Clearing browsing data FAILED"
            reloaded = "opened a new bot window" if ev.get("reloaded") == "window" else "reloaded the bot tab"
            self._alert("tablewatch cleared data & restarted",
                        f"No activity for {ev.get('quiet_minutes', '?')} min. {cleared} and {reloaded}. "
                        "If you were signed out, sign in again in the bot tab.", HIGH, "broom")
        else:
            (blog.warning if kind == "warn" else blog.info)("extension: %s", msg)
        return {"ok": True}

    def target_activity(self) -> dict:
        with self.lock:
            return {n: {"last_poll": a["last_poll"], "last_error": dict(a["last_error"]) if a["last_error"] else None}
                    for n, a in self.activity.items()}

    def is_stale(self) -> bool:
        """The bot tab was running but has gone quiet (closed, hung, Mac asleep), and not because of Stop."""
        if not self.last_seen or self.stopped:
            return False
        return _time.time() - max(self.last_seen, self.quiet_until) > self.stale_after

    def check_stale(self) -> None:
        """Runs every minute: alert when the tab goes quiet, and when it doesn't come back. Also tries the
        alerts about bookings again that no channel took (ntfy or the network was down)."""
        for alert in self.unsent.due():
            notify(self.cfg.settings, alert)
        with self._locked():
            now = _time.time()
            if self.stale_at is None and self.is_stale():
                self.stale_at = now
                log.warning("no activity from the browser for %d min - tab closed, hung, or Mac asleep?",
                            self.stale_after // 60)
                self._alert("tablewatch stopped checking", f"No activity from the bot tab for {self.stale_after // 60} min. "
                            "The extension should clear the last hour of browsing data and restart it in a "
                            "minute or two.", HIGH, "zzz")
            if self.recovered_at and not self.recovery_failed_warned and now - self.recovered_at > RECOVERY_GRACE:
                self.recovery_failed_warned = True
                log.error("bot tab still quiet %d min after the extension restarted it", RECOVERY_GRACE // 60)
                self._alert("tablewatch didn't restart!", "The extension cleared data and reloaded the bot tab "
                            f"{RECOVERY_GRACE // 60} min ago, but it still isn't checking. Open Chrome and press "
                            "Start on the tablewatch bar. It tries again by itself in about 30 min.",
                            URGENT, "rotating_light")
            if (self.stale_at and not self.recovered_at and not self.no_recovery_warned
                    and now - self.stale_at > NO_RECOVERY_AFTER):
                self.no_recovery_warned = True
                log.error("no recovery attempt %d min after the stale alert", NO_RECOVERY_AFTER // 60)
                self._alert("tablewatch can't restart itself!", "The bot tab is still quiet and the extension hasn't "
                            "restarted it: Chrome closed, the extension turned off, the Mac asleep, or it already "
                            "tried in the last 30 min. Open Chrome and press Start on the tablewatch bar.",
                            URGENT, "rotating_light")


# ---------------------------------------------------------------- http
def make_server(cfg: Config, host: str = "127.0.0.1", port: int = 8765) -> tuple[ThreadingHTTPServer, EventHandler]:
    booked = BookedStore(cfg.settings.booked_path)
    booked.check_writable()
    events = EventHandler(cfg, booked)
    page_texts = PageTextStore(booked.path.with_name("page-text"))

    class Handler(BaseHTTPRequestHandler):
        timeout = REQUEST_TIMEOUT  # a stalled client must not pin a handler thread forever

        def _send(self, code: int, body: dict) -> None:
            data = json.dumps(body, default=str).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _authorized(self) -> bool:
            host = (self.headers.get("Host") or "").rsplit(":", 1)[0]
            # Defence in depth: browsers send Origin on cross-origin requests. Allow none (curl, the
            # healthcheck), our own extension's chrome-extension:// origin (any extension if
            # settings.extension_id isn't set) and localhost; refuse web pages.
            origin = self.headers.get("Origin")
            ext = cfg.settings.extension_id
            origin_ok = (origin is None
                         or (origin.rstrip("/") == f"chrome-extension://{ext}" if ext
                             else origin.startswith("chrome-extension://"))
                         or urlsplit(origin).netloc.rsplit(":", 1)[0] in LOCAL_HOSTS)
            if self.headers.get("X-Tablewatch") == "1" and host in LOCAL_HOSTS and origin_ok:
                return True
            log.warning("rejected %s %r (Host %r, Origin %r, X-Tablewatch %r)", self.command, self.path[:200],
                        self.headers.get("Host"), origin, self.headers.get("X-Tablewatch"))
            self._send(403, {"error": "forbidden"})
            return False

        def do_GET(self):  # noqa: N802
            if self.path == "/health":
                return self._send(200, {"ok": True})
            if not self._authorized():
                return
            if self.path == "/plan":
                with events.lock:  # same lock the ledger writer holds
                    plan = build_plan(cfg, booked, datetime.now(cfg.settings.tz).replace(tzinfo=None))
                self._send(200, plan)
            elif self.path == "/status":
                activity = events.target_activity()  # takes events.lock itself (not reentrant)
                with events.lock:
                    status = {
                        "mode": cfg.settings.mode,
                        "booked": json.loads(json.dumps(booked.data)),
                        "targets": [t.name for t in cfg.targets],
                        "target_activity": activity,
                        "browser_last_seen_seconds_ago":
                            None if events.last_seen is None else round(_time.time() - events.last_seen),
                        "last_event": events.last_event,
                        "stale": events.is_stale(),
                        "stopped": events.stopped,
                        "stale_after_seconds": events.stale_after,
                        "origins": sorted({urlsplit(t.url)._replace(path="", query="", fragment="").geturl() for t in cfg.targets}),
                    }
                self._send(200, status)
            else:
                self._send(404, {"error": "not found"})

        def do_POST(self):  # noqa: N802
            if not self._authorized():
                return
            if self.path not in ("/event", "/page-text"):
                return self._send(404, {"error": "not found"})
            try:
                length = int(self.headers.get("Content-Length") or "x")
            except ValueError:
                length = -1
            if length < 0:
                self.close_connection = True
                return self._send(400, {"error": "bad Content-Length"})
            if length > MAX_BODY:  # answer without reading it
                self.close_connection = True
                return self._send(413, {"error": f"body over {MAX_BODY} bytes"})
            try:
                ev = json.loads(self.rfile.read(length) or b"{}")
            except ValueError:  # bad JSON or not UTF-8
                return self._send(400, {"error": "bad json"})
            if not isinstance(ev, dict):
                return self._send(400, {"error": "event must be a JSON object"})
            if self.path == "/page-text":  # not an event: it never reaches the logs, alerts or /status
                text = ev.get("text")
                if not isinstance(text, str) or not text:
                    return self._send(400, {"error": "no text"})
                page_texts.save(text)
                return self._send(200, {"ok": True})
            result = events.handle(ev)
            # 507: the extension keeps a "booked" queued and resends it, also after a restart.
            self._send(507 if result.get("saved") is False else 200, result)

        def log_message(self, fmt, *args):  # access log only at DEBUG
            log.debug(fmt, *args)

    return ThreadingHTTPServer((host, port), Handler), events


def _log_startup(cfg: Config, booked: BookedStore, host: str, port: int) -> None:
    s = cfg.settings
    channels = [name for name, on in (("ntfy", s.ntfy_topic), ("webhook", s.webhook_url)) if on]
    log.info("tablewatch server on http://%s:%d  mode=%s  tz=%s  notify=%s", host, port, s.mode, s.timezone,
             ", ".join(channels) or "none (log only)")
    now = datetime.now(s.tz).replace(tzinfo=None)
    for t in cfg.targets:
        if booked.has(t.name):
            log.info("  target %-24s already booked: %s", t.name, booked.slot(t.name))
            continue
        days = [d.isoformat() for d in t.resolve_dates(now.date())]
        log.info("  target %-24s %s party=%d window=%s-%s pref=%s dates=%s", t.name, t.site.name, t.party_size,
                 f"{t.earliest:%H:%M}", f"{t.latest:%H:%M}", f"{t.preferred:%H:%M}",
                 days or ("none (release only)" if t.release else "NONE (all in the past?)"))
        if t.release:
            start, end = release_window(t.release, now)
            log.info("  target %-24s release: next window %s-%s (books %s, %d days ahead), retry every %ds",
                     t.name, f"{start:%a %b %d %H:%M:%S}", f"{end:%H:%M}",
                     release_day(t.release, start), t.release.days_ahead,
                     t.release.retry_seconds)
            if t.weekdays is not None and release_day(t.release, start).weekday() not in t.weekdays:
                log.info("  target %-24s that day is excluded by weekdays: this window is skipped", t.name)
    if not s.extension_id:
        log.warning("settings.extension_id is not set: any installed Chrome extension may call this server. "
                    "Set it (or TABLEWATCH_EXTENSION_ID) to your tablewatch extension's id (chrome://extensions).")
    log.info("waiting for the browser - press Start on the tablewatch bar on a restaurant site")


def serve(cfg: Config, host: str = "127.0.0.1", port: int = 8765) -> None:
    httpd, events = make_server(cfg, host, port)
    events.resend_alerts()

    def watchdog():
        while True:
            _time.sleep(60)
            events.check_stale()

    threading.Thread(target=watchdog, name="watchdog", daemon=True).start()
    _log_startup(cfg, events.booked, host, httpd.server_address[1])
    httpd.serve_forever()
