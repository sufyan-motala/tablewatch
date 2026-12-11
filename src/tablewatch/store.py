"""Tiny JSON ledger of completed bookings so we never double-book a target."""
from __future__ import annotations

import json
from datetime import datetime
from pathlib import Path


class BookedStore:
    def __init__(self, path: Path):
        self.path = path
        self.data: dict = json.loads(path.read_text()) if path.exists() else {}

    def has(self, name: str) -> bool:
        return name in self.data

    def add(self, name: str, when: datetime, url: str) -> None:
        self.data[name] = {"slot": when.isoformat(), "booked_at": datetime.now().isoformat(), "url": url}
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.data, indent=2))
        tmp.replace(self.path)
