"""CLI: `tablewatch {serve,plan,check,notify-test}`."""
from __future__ import annotations

import argparse
import json
import logging
import os
import tempfile
from datetime import datetime
from importlib.metadata import PackageNotFoundError, version
from pathlib import Path
from urllib.parse import urlsplit

from .config import Config, load_config
from . import notify as notifications
from .notify import Alert, flush, notify
from .server import (NO_RECOVERY_AFTER, RECOVERY_GRACE, EventHandler, build_plan, release_day,
                     release_window, serve)
from .store import BookedStore, LedgerError


def main() -> None:
    ap = argparse.ArgumentParser(prog="tablewatch", description="Restaurant booking bot - control server")
    ap.add_argument("--version", action="version", version=f"tablewatch {_version()}")
    sub = ap.add_subparsers(dest="cmd", required=True)
    for name, help_ in (("serve", "run the server the Chrome extension talks to"),
                        ("plan", "print the current round of checks and exit"),
                        ("check", "validate the config and summarise it (no network, no server, no writes)"),
                        ("notify-test", "send test notifications to your ntfy topic / webhook")):
        p = sub.add_parser(name, help=help_)
        p.add_argument("--config", default=os.environ.get("TABLEWATCH_CONFIG", "config.yaml"))
        p.add_argument("--data-dir", type=Path, help="override settings.data_dir")
    sub.choices["serve"].add_argument("--host", default="127.0.0.1")
    sub.choices["serve"].add_argument("--port", type=int, default=8765)
    sub.choices["notify-test"].add_argument("--all", action="store_true", help="preview every alert type")
    sub.choices["check"].add_argument("--strict", action="store_true", help="exit 1 on warnings too")

    args = ap.parse_args()
    logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO").upper(),
                        format="%(asctime)s %(levelname)-7s %(name)-18s %(message)s",
                        datefmt="%Y-%m-%d %H:%M:%S")
    try:
        cfg = load_config(args.config)
    except FileNotFoundError:
        raise SystemExit(f"tablewatch: config file {args.config!r} not found "
                         "(cp config.example.yaml config.yaml, or pass --config)") from None
    except IsADirectoryError:  # Docker creates one for a mounted config.yaml that doesn't exist
        raise SystemExit(f"tablewatch: config file {args.config!r} is a directory. Docker creates one when the "
                         "file is missing: remove it (rmdir config.yaml, or your TABLEWATCH_CONFIG_FILE), create "
                         "the file (cp config.example.yaml config.yaml), then run "
                         "docker compose up -d --force-recreate") from None
    except OSError as e:
        raise SystemExit(f"tablewatch: can't read config file {args.config!r}: {e.strerror or e}") from None
    except ValueError as e:  # config.py's errors are written for people
        raise SystemExit(f"tablewatch: {args.config}: {e}") from None
    if args.data_dir:
        cfg.settings.data_dir = args.data_dir

    try:
        if args.cmd == "serve":
            serve(cfg, args.host, args.port)
        elif args.cmd == "plan":
            now = datetime.now(cfg.settings.tz).replace(tzinfo=None)
            print(json.dumps(build_plan(cfg, BookedStore(cfg.settings.booked_path), now), indent=2))
        elif args.cmd == "check":
            warnings = _check(cfg, args.config)
            if warnings and args.strict:
                raise SystemExit(1)
        else:
            _notify_test(cfg, args.all)
    except LedgerError as e:
        raise SystemExit(f"tablewatch: {e}") from None


def _version() -> str:
    try:
        return version("tablewatch")
    except PackageNotFoundError:
        return "unknown"


MODE_NOTES = {"alert": "notifies with a link, never opens the booking page",
              "rehearse": "opens the booking page, never clicks the final button",
              "book": "!!! makes REAL reservations (may charge a card or fee) !!!"}


def _check(cfg: Config, path: str) -> list[str]:
    """Print what the config will do, then likely mistakes. Reads booked.json, writes nothing, sends
    nothing. Returns the warnings. Secrets (ntfy topic/token, webhook path) are never printed."""
    s = cfg.settings
    now = datetime.now(s.tz).replace(tzinfo=None)
    booked = BookedStore(s.booked_path)  # read-only; a corrupt ledger raises LedgerError -> exit 1
    warnings = []
    print(f"config: {path} (valid)")
    env = " (from TABLEWATCH_MODE)" if os.environ.get("TABLEWATCH_MODE") else ""
    print(f"mode: {s.mode.upper() if s.mode == 'book' else s.mode}{env} - {MODE_NOTES[s.mode]}")
    if s.mode == "book":
        warnings.append("mode is BOOK: tablewatch will make REAL reservations. Use rehearse or alert unless you mean it")
    print(f"timezone: {s.timezone} (now {now:%Y-%m-%d %H:%M})")
    print(f"ledger: {s.booked_path} ({len(booked.data)} booked)")
    channels = []
    if s.ntfy_topic:
        token = ", token set" if s.ntfy_token else ""
        channels.append(f"ntfy topic set (server {urlsplit(s.ntfy_server).hostname}{token})")
    if s.webhook_url:
        channels.append(f"webhook: {urlsplit(s.webhook_url).hostname} (path hidden)")
    print(f"notifications: {'; '.join(channels) or 'none (log only)'}")
    if not channels:
        warnings.append("no notification channel (ntfy_topic / NTFY_TOPIC or webhook_url): alerts only reach the logs")
    print(f"extension_id: {'set' if s.extension_id else 'not set'}")
    if not s.extension_id:
        warnings.append("settings.extension_id is not set: any installed Chrome extension may call the server")

    for t in cfg.targets:
        print(f"target {t.name}")
        print(f"  {t.site.label}, party of {t.party_size}, {t.earliest:%H:%M}-{t.latest:%H:%M}, "
              f"preferred {t.preferred:%H:%M}, seating {', '.join(t.seating)}")
        if booked.has(t.name):
            print(f"  already booked: {booked.slot(t.name)} (not watched)")
            continue
        days = t.resolve_dates(now.date())
        shown = ", ".join(d.isoformat() for d in days[:5]) + (", ..." if len(days) > 5 else "")
        print(f"  dates: {len(days)} upcoming" + (f": {shown}" if days else ""))
        if t.release:
            start, end = release_window(t.release, now)
            day = release_day(t.release, start)
            skipped = not t.wants_release(day)
            print(f"  release: next window {start:%a %b %d %H:%M:%S}-{end:%H:%M} (opens {day}, "
                  f"{t.release.days_ahead} days ahead), retry every {t.release.retry_seconds}s"
                  + (" - skipped, that day is excluded by weekdays / dates" if skipped else ""))
        fixed = [*t.dates, *(t.date_range or ())]
        if not days and (fixed or not t.release):  # fixed dates limit the release too
            if fixed and max(fixed) < now.date():
                warnings.append(f"target {t.name!r}: all its dates are in the past (last {max(fixed)}): "
                                "it checks nothing")
            else:
                warnings.append(f"target {t.name!r}: no upcoming dates (weekdays exclude them all?): it checks nothing")
    if all(booked.has(t.name) for t in cfg.targets):
        warnings.append("every target is already booked: nothing will be checked")
    names = {t.name for t in cfg.targets}
    for name in booked.data:
        if name not in names:
            warnings.append(f"booked.json has {name!r}, which matches no target (renamed? a renamed target "
                            "is watched, and in book mode booked, again)")

    if warnings:
        print(f"WARNINGS ({len(warnings)}):")
        for w in warnings:
            print(f"  - {w}")
    print(f"OK: config is valid{f' with {len(warnings)} warning(s)' if warnings else ''}")
    return warnings


def _notify_test(cfg: Config, preview_all: bool) -> None:
    """Send sample alerts through the real path (EventHandler -> ntfy/webhook)."""
    s = cfg.settings
    if not (s.ntfy_topic or s.webhook_url):
        raise SystemExit("no ntfy_topic or webhook_url configured")
    failed_before = notifications.failed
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
        h.last_seen -= h.stale_after + 1
        h.check_stale()
        h.handle({"source": "extension", "type": "recovered", "quiet_minutes": 11, "cleared": True,
                  "reloaded": "tab", "message": "TEST"})
        h.recovered_at -= RECOVERY_GRACE + 1
        h.check_stale()
        # it comes back, goes quiet again, and the extension never acts
        h.handle({"type": "round"})
        h.last_seen -= h.stale_after + 1
        h.check_stale()
        h.stale_at -= NO_RECOVERY_AFTER + 1
        h.check_stale()
        s.mode = real_mode
    flush()
    if failed := notifications.failed - failed_before:
        raise SystemExit(f"tablewatch: {failed} notification request(s) failed - see the warnings above")
    print("sent - check your phone")


if __name__ == "__main__":
    main()
