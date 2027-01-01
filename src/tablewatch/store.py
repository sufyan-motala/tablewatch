"""Tiny JSON files: the ledger of completed bookings, so we never double-book a target, and the alerts about
bookings that haven't been sent yet."""
from __future__ import annotations

import json
import logging
import os
import threading
import time
from dataclasses import replace
from datetime import datetime, timezone, tzinfo
from pathlib import Path

from .notify import Alert

log = logging.getLogger(__name__)


class LedgerError(ValueError):
    """booked.json exists but can't be read. We refuse to start rather than treat it as empty, which
    could book a target a second time."""


def _load(path: Path) -> dict:
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text())
    except json.JSONDecodeError as e:
        raise LedgerError(f"{path} is not valid JSON (line {e.lineno}, column {e.colno}: {e.msg}). "
                          "Fix or restore it; delete it only if nothing has been booked yet.") from None
    except (OSError, UnicodeDecodeError) as e:
        raise LedgerError(f"can't read {path}: {e}") from None
    if not isinstance(data, dict):
        raise LedgerError(f"{path} should hold a JSON object of target name -> booking, "
                          f"not a {type(data).__name__}")
    return data


def _write(path: Path, data: dict) -> None:
    """Replace the file in one step: killed halfway, the old one is still whole."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, indent=2))
    tmp.replace(path)


def _minute(slot: object) -> datetime | None:
    """A slot to the minute, so one booking written two ways compares equal; None if it isn't a date and time."""
    try:
        return datetime.fromisoformat(str(slot)).replace(tzinfo=None, second=0, microsecond=0)
    except ValueError:
        return None


class BookedStore:
    def __init__(self, path: Path):
        self.path = path
        self.data: dict = _load(path)
        self.unsaved = False  # the last write failed: `data` has a booking the file doesn't

    def slot(self, name: str) -> str:
        """The booked slot as recorded, or "?" for a hand-edited entry without one."""
        entry = self.data.get(name)
        return str(entry.get("slot", "?")) if isinstance(entry, dict) else "?"

    def has(self, name: str) -> bool:
        return name in self.data

    def another_booking(self, name: str, slot: str) -> list[tuple[str, bool]]:
        """If `slot` is one not yet reported for this booked target: all of its (slot, unverified), that one last.
        Else [], also when either slot can't be read, as they may then be the same booking."""
        entry = self.data.get(name)
        if not isinstance(entry, dict):
            return []
        also = entry.get("also")
        known = [entry, *(a for a in also if isinstance(a, dict))] if isinstance(also, list) else [entry]
        new = _minute(slot)
        if new is None or _minute(entry.get("slot")) is None or any(_minute(b.get("slot")) == new for b in known):
            return []
        return [*((str(b.get("slot")), bool(b.get("unverified"))) for b in known), (new.isoformat(), False)]

    def add_also(self, name: str, slot: str, unverified: bool = False) -> None:
        """Note a further booking of a target. The first one stays the record."""
        also = self.data[name].get("also")
        booking = {"slot": slot, **({"unverified": True} if unverified else {})}
        self.data[name]["also"] = [*(also if isinstance(also, list) else []), booking]
        self.save()

    def check_writable(self) -> None:
        """Fail at startup, not at the first booking: add() runs after a real booking, and if it can't
        write the ledger the booking goes unrecorded and the target could be booked again."""
        d = self.path.parent
        try:
            d.mkdir(parents=True, exist_ok=True)
            probe = d / f".write-test-{os.getpid()}"
            probe.write_text("")
            probe.unlink()
        except OSError as e:
            raise LedgerError(f"can't write to {d}: {e.strerror or e}. The server runs as uid {os.getuid()}: "
                              "make the data directory writable by it (Docker: set TABLEWATCH_UID/TABLEWATCH_GID "
                              "in .env to `id -u`/`id -g`, or chown the data directory)") from None

    def add(self, name: str, when: datetime, unverified: bool = False) -> None:
        self.data[name] = {"slot": when.isoformat(), "booked_at": datetime.now().isoformat()}
        if unverified:  # shown in /status, so nothing passes it on as a sure booking
            self.data[name]["unverified"] = True
        self.save()

    def save(self) -> None:
        self.unsaved = True
        _write(self.path, self.data)
        self.unsaved = False


PAGE_TEXT_FILES = 5
PAGE_TEXT_BYTES = 128 * 1024


class PageTextStore:
    """What the page said after booking clicks that ended unconfirmed, to learn the site's wording from. It may hold
    personal details: only the owner can read the files, only the newest few are kept, and the text is never logged."""

    def __init__(self, directory: Path):
        self.dir = directory
        self.lock = threading.Lock()

    def save(self, text: str) -> None:
        """Never raises for a disk problem: nothing depends on these files."""
        data = text.encode("utf-8", "replace")[:PAGE_TEXT_BYTES].decode("utf-8", "ignore").encode()
        try:
            with self.lock:
                self.dir.mkdir(mode=0o700, parents=True, exist_ok=True)
                # Before writing: if old ones can't be removed, no new one is added.
                for old in sorted(self.dir.glob("unconfirmed-*.txt"))[:-(PAGE_TEXT_FILES - 1)]:
                    old.unlink(missing_ok=True)
                # Named by our clock only: everything from the browser is untrusted.
                path = self.dir / f"unconfirmed-{datetime.now(timezone.utc):%Y%m%dT%H%M%S.%fZ}.txt"
                fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                try:
                    with os.fdopen(fd, "wb") as f:
                        f.write(data)
                except OSError:
                    path.unlink(missing_ok=True)  # an empty file would count towards the few that are kept
                    raise
        except OSError as e:
            log.warning("saving the page text of an unconfirmed booking failed: %s", e)
        else:
            log.info("saved the page text of an unconfirmed booking to %s", path)


# Minutes to wait before each new try of an alert that no channel took; then not until the next start. Bounded,
# because a slow endpoint may have delivered an alert that timed out here: every try can be a repeat. The count
# is kept across restarts, but a start always leaves the last wait: the network may not be up yet.
RESEND_AFTER = (1, 5, 15, 60, 240)

ALSO_BOOKED = "A booking for this target was also reported - check you don't have two."


def fmt_time(ts: float, tz: tzinfo) -> str:
    return datetime.fromtimestamp(ts, tz).strftime("%a %b %d %I:%M %p")


def _tries(entry: dict) -> int:
    n = entry.get("tries")  # missing in files from older versions
    return max(0, n) if isinstance(n, int) else 0


class AlertStore:
    """Alerts that must reach the user even if the server is killed before they're sent: the browser reports a
    booking once, so nothing else would bring them back. Kept from before the event is answered until sent."""

    def __init__(self, path: Path, tz: tzinfo):
        self.path, self.tz = path, tz
        self.lock = threading.Lock()  # sent() and failed() run on the notify thread
        self.waiting: dict[str, tuple[float, Alert]] = {}  # key -> (when to try again, the alert)
        try:
            self.data: dict = _load(path)
        except LedgerError as e:  # not worth refusing to start for
            log.warning("ignoring unsent alerts: %s", e)
            self.data = {}

    def add(self, key: str, alert: Alert, also_booked: bool = False) -> None:
        """`also_booked`: see mark_booked()."""
        with self.lock:
            before = self.data.get(key)  # reported again after a restart: keep its time, count and mark
            self.data[key] = {"created": time.time(), "tries": 0, **(before if isinstance(before, dict) else {}),
                              "title": alert.title, "message": alert.message, "priority": alert.priority,
                              "tags": alert.tags} | ({"also_booked": True} if also_booked else {})
            self._save()
        self._track(key, alert)

    def mark_booked(self, prefix: str) -> None:
        """A booking was reported for the target of these alerts (`prefix`: their key without its last two words,
        slot and click). They may be about another click, on any slot, so they are still sent, with ALSO_BOOKED added."""
        with self.lock:
            entries = [a for k, a in self.data.items() if k.rsplit(" ", 2)[0] == prefix and isinstance(a, dict)]
            for a in entries:
                a["also_booked"] = True
            if entries:
                self._save()

    def _track(self, key: str, alert: Alert) -> Alert:
        alert.on_sent, alert.on_failed = lambda: self.sent(key), lambda: self.failed(key, alert)
        alert.note = lambda: self._note(key)
        return alert

    def _note(self, key: str) -> str:
        with self.lock:
            entry = self.data.get(key)
            return ALSO_BOOKED if isinstance(entry, dict) and entry.get("also_booked") else ""

    def _late(self, entry: dict, alert: Alert) -> Alert:
        """A copy to send now that says how old it is. The original stays as is, for the next try."""
        try:
            note = f"Delayed: this is from {fmt_time(entry['created'], self.tz)}."
        except (KeyError, TypeError, ValueError, OverflowError, OSError):  # an older version's file, or edited
            note = "Delayed: this is from before tablewatch last started, so any time limit in it may be over."
        return replace(alert, message=f"{note} {alert.message}")

    def sent(self, key: str) -> None:
        with self.lock:
            self.waiting.pop(key, None)
            if self.data.pop(key, None) is not None:
                self._save()

    def failed(self, key: str, alert: Alert) -> None:
        with self.lock:
            if key in self.data and (n := _tries(self.data[key])) < len(RESEND_AFTER):
                self.data[key]["tries"] = n + 1
                self.waiting[key] = (time.time() + RESEND_AFTER[n] * 60, alert)
                self._save()

    def due(self) -> list[Alert]:
        """The alerts to try again now. Each is handed out once per failure, so never while still queued."""
        with self.lock:
            keys = [k for k, (at, _) in self.waiting.items() if at <= time.time()]
            return [self._late(self.data[k], self.waiting.pop(k)[1]) for k in keys]

    def unsent(self) -> list[Alert]:
        """At startup: everything the last run left."""
        with self.lock:
            entries = list(self.data.items())
        alerts = []
        for key, a in entries:
            try:
                alert = self._track(key, Alert(str(a["title"]), str(a["message"]), int(a["priority"]), list(a["tags"])))
                a["tries"] = min(_tries(a), len(RESEND_AFTER) - 1)
                alerts.append(self._late(a, alert))
            except (KeyError, TypeError, ValueError):
                log.warning("ignoring a malformed alert in %s", self.path)
        return alerts

    def _save(self) -> None:
        try:
            _write(self.path, self.data)
        except OSError as e:  # the alert is still sent, unless the server is killed first
            log.warning("writing %s failed: %s", self.path, e)
