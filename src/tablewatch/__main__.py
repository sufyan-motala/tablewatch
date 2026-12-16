"""CLI: `tablewatch {serve,plan,notify-test}`."""
from __future__ import annotations

import argparse
import json
import logging
import os
import tempfile
from datetime import datetime
from pathlib import Path

import yaml

from .config import Config, load_config
from .notify import Alert, flush, notify
from .server import NO_RECOVERY_AFTER, RECOVERY_GRACE, STALE_AFTER, EventHandler, build_plan, serve
from .store import BookedStore, LedgerError


def main() -> None:
    ap = argparse.ArgumentParser(prog="tablewatch", description="Restaurant booking bot - control server")
    sub = ap.add_subparsers(dest="cmd", required=True)
    for name, help_ in (("serve", "run the server the Chrome extension talks to"),
                        ("plan", "print the current round of checks and exit"),
                        ("notify-test", "send test notifications to your ntfy topic / webhook")):
        p = sub.add_parser(name, help=help_)
        p.add_argument("--config", default=os.environ.get("TABLEWATCH_CONFIG", "config.yaml"))
        p.add_argument("--data-dir", type=Path, help="override settings.data_dir")
    sub.choices["serve"].add_argument("--host", default="127.0.0.1")
    sub.choices["serve"].add_argument("--port", type=int, default=8765)
    sub.choices["notify-test"].add_argument("--all", action="store_true", help="preview every alert type")

    args = ap.parse_args()
    logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO").upper(),
                        format="%(asctime)s %(levelname)-7s %(name)-18s %(message)s",
                        datefmt="%Y-%m-%d %H:%M:%S")
    try:
        cfg = load_config(args.config)
    except FileNotFoundError:
        raise SystemExit(f"tablewatch: config file {args.config!r} not found "
                         "(cp config.example.yaml config.yaml, or pass --config)") from None
    except (ValueError, yaml.YAMLError) as e:  # config.py's errors are written for people
        raise SystemExit(f"tablewatch: {args.config}: {e}") from None
    if args.data_dir:
        cfg.settings.data_dir = args.data_dir

    try:
        if args.cmd == "serve":
            serve(cfg, args.host, args.port)
        elif args.cmd == "plan":
            now = datetime.now(cfg.settings.tz).replace(tzinfo=None)
            print(json.dumps(build_plan(cfg, BookedStore(cfg.settings.booked_path), now), indent=2))
        else:
            _notify_test(cfg, args.all)
    except LedgerError as e:
        raise SystemExit(f"tablewatch: {e}") from None


def _notify_test(cfg: Config, preview_all: bool) -> None:
    """Send sample alerts through the real path (EventHandler -> ntfy/webhook)."""
    s = cfg.settings
    if not (s.ntfy_topic or s.webhook_url):
        raise SystemExit("no ntfy_topic or webhook_url configured")
    notify(s, Alert("tablewatch test", "Notifications are working.", tags=["wave"]))
    if preview_all:
        t = cfg.targets[0]
        day = datetime.now(s.tz).date().isoformat()
        slot = f"{day}T{t.preferred:%H:%M}"
        href = t.page_url(slot)  # the site adapter's link, not one particular site's query string
        # a scratch ledger, so the "booked" preview doesn't mark the real target as booked
        h = EventHandler(cfg, BookedStore(Path(tempfile.mkdtemp()) / "booked.json"))
        real_mode, s.mode = s.mode, "book"
        for ev in (
            {"type": "check", "target": t.name, "date": day, "container_found": True, "shown": 3,
             "shown_times": [slot], "acceptable": [slot, slot], "slot": slot, "href": href},
            {"type": "failed", "target": t.name, "slot": slot, "href": href, "message": "card required (TEST)"},
            {"type": "found", "target": t.name, "slot": slot, "href": href},
            {"type": "booked", "target": t.name, "slot": slot, "href": href},
            {"type": "login_required", "target": t.name, "site": t.site.name, "date": day},
            {"type": "login_ok"},
            # broken page -> browsing data reset -> still broken -> unblocked
            *({"type": "reset", "target": t.name, "date": day, "reason": "blocked (Access Denied) (TEST)",
               "attempt": n, "backoff_minutes": [2, 5, 15][n - 1], "cleared": True} for n in (1, 3)),
            {"type": "check", "target": t.name, "date": day, "container_found": True},
            {"type": "hello"},
        ):
            h.handle(ev)
        # the tab goes quiet -> the extension restarts it -> it doesn't come back
        h.last_seen -= STALE_AFTER + 1
        h.check_stale()
        h.handle({"source": "extension", "type": "recovered", "quiet_minutes": 11, "cleared": True,
                  "reloaded": "tab", "message": "TEST"})
        h.recovered_at -= RECOVERY_GRACE + 1
        h.check_stale()
        # it comes back, goes quiet again, and the extension never acts
        h.handle({"type": "round"})
        h.last_seen -= STALE_AFTER + 1
        h.check_stale()
        h.stale_at -= NO_RECOVERY_AFTER + 1
        h.check_stale()
        s.mode = real_mode
    flush()
    print("sent - check your phone")


if __name__ == "__main__":
    main()
