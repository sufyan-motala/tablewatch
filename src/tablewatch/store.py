"""Tiny JSON ledger of completed bookings so we never double-book a target."""
from __future__ import annotations

import json
import os
from datetime import datetime
from pathlib import Path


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


class BookedStore:
    def __init__(self, path: Path):
        self.path = path
        self.data: dict = _load(path)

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
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.data, indent=2))
        tmp.replace(self.path)
