"""Tiny JSON files: the ledger of completed bookings, so we never double-book a target, and the alerts about
bookings that haven't been sent yet."""
from __future__ import annotations

import json
import logging
import os
import threading
import time
from datetime import datetime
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

    def add(self, name: str, when: datetime) -> None:
        self.data[name] = {"slot": when.isoformat(), "booked_at": datetime.now().isoformat()}
        self.save()

    def save(self) -> None:
        self.unsaved = True
        _write(self.path, self.data)
        self.unsaved = False


# Minutes to wait before each new try of an alert that no channel took; then not until the next start. Bounded,
# because a slow endpoint may have delivered an alert that timed out here: every try can be a repeat.
RESEND_AFTER = (1, 5, 15, 60, 240)


class AlertStore:
    """Alerts that must reach the user even if the server is killed before they're sent: the browser reports a
    booking once, so nothing else would bring them back. Kept from before the event is answered until sent."""

    def __init__(self, path: Path):
        self.path = path
        self.lock = threading.Lock()  # sent() and failed() run on the notify thread
        self.tries: dict[str, int] = {}  # key -> how often it was given up on
        self.waiting: dict[str, tuple[float, Alert]] = {}  # key -> (when to try again, the alert)
        try:
            self.data: dict = _load(path)
        except LedgerError as e:  # not worth refusing to start for
            log.warning("ignoring unsent alerts: %s", e)
            self.data = {}

    def add(self, key: str, alert: Alert) -> None:
        with self.lock:
            self.data[key] = {"title": alert.title, "message": alert.message, "priority": alert.priority,
                              "tags": alert.tags}
            self._save()
        self._track(key, alert)

    def _track(self, key: str, alert: Alert) -> Alert:
        alert.on_sent, alert.on_failed = lambda: self.sent(key), lambda: self.failed(key, alert)
        return alert

    def sent(self, key: str) -> None:
        with self.lock:
            self.waiting.pop(key, None)
            if self.data.pop(key, None) is not None:
                self._save()

    def failed(self, key: str, alert: Alert) -> None:
        with self.lock:
            n = self.tries.get(key, 0)
            if key in self.data and n < len(RESEND_AFTER):
                self.tries[key] = n + 1
                self.waiting[key] = (time.time() + RESEND_AFTER[n] * 60, alert)

    def due(self) -> list[Alert]:
        """The alerts to try again now. Each is handed out once per failure, so never while still queued."""
        with self.lock:
            keys = [k for k, (at, _) in self.waiting.items() if at <= time.time()]
            return [self.waiting.pop(k)[1] for k in keys]

    def unsent(self) -> list[Alert]:
        with self.lock:
            entries = list(self.data.items())
        alerts = []
        for key, a in entries:
            try:
                alerts.append(self._track(key, Alert(str(a["title"]), str(a["message"]), int(a["priority"]),
                                                     list(a["tags"]))))
            except (KeyError, TypeError, ValueError):
                log.warning("ignoring a malformed alert in %s", self.path)
        return alerts

    def _save(self) -> None:
        try:
            _write(self.path, self.data)
        except OSError as e:  # the alert is still sent, unless the server is killed first
            log.warning("writing %s failed: %s", self.path, e)
