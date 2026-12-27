"""Push notifications via ntfy and/or a generic webhook (Slack/Discord compatible).

ntfy messages are published as JSON (https://docs.ntfy.sh/publish/#publish-as-json) for emoji tags,
priorities, a tap-to-open URL and "Book now" buttons.

`notify()` returns at once and a worker thread sends: a slow ntfy must never delay the browser
on its way to the booking page.
"""
from __future__ import annotations

import json
import logging
import queue
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field

from .config import Settings

log = logging.getLogger(__name__)

# ntfy priorities. Urgent = long vibration, can break through Do Not Disturb (iOS: time-sensitive).
MIN, LOW, DEFAULT, HIGH, URGENT = 1, 2, 3, 4, 5


@dataclass
class Alert:
    title: str
    message: str
    priority: int = DEFAULT
    tags: list[str] = field(default_factory=list)  # ntfy emoji shortcodes, e.g. "tada"
    click: str | None = None  # opened when the notification is tapped
    actions: list[tuple[str, str]] = field(default_factory=list)  # (button label, url)


_queue: queue.Queue[tuple[Settings, Alert]] = queue.Queue()
failed = 0  # requests given up on since start; `notify-test` compares it before and after


def notify(settings: Settings, alert: Alert) -> None:
    """Log the alert and queue it for sending."""
    log.info("NOTIFY [p%d] %s: %s %s", alert.priority, alert.title, alert.message, alert.click or "")
    if settings.ntfy_topic or settings.webhook_url:
        _queue.put((settings, alert))


def flush() -> None:
    """Wait until every queued alert has been sent (or failed)."""
    _queue.join()


def _worker() -> None:
    while True:
        settings, alert = _queue.get()
        try:
            send(settings, alert)
        finally:
            _queue.task_done()


threading.Thread(target=_worker, name="notify", daemon=True).start()


def send(settings: Settings, alert: Alert) -> None:
    if settings.ntfy_topic:
        body = {"topic": settings.ntfy_topic, "title": alert.title, "message": alert.message,
                "priority": alert.priority, "tags": alert.tags}
        if alert.click:
            body["click"] = alert.click
        if alert.actions:  # ntfy allows 3 buttons
            body["actions"] = [{"action": "view", "label": label, "url": url, "clear": True}
                               for label, url in alert.actions[:3]]
        headers = {"Content-Type": "application/json"}
        if settings.ntfy_token:
            headers["Authorization"] = f"Bearer {settings.ntfy_token}"
        _post(settings.ntfy_server.rstrip("/"), json.dumps(body).encode(), headers)
    if settings.webhook_url:
        links = "\n".join(f"{label}: {url}" for label, url in alert.actions) or alert.click or ""
        text = f"*{alert.title}*\n{alert.message}" + (f"\n{links}" if links else "")
        body = json.dumps({"text": text, "content": text}).encode()  # Slack reads text, Discord content
        _post(settings.webhook_url, body, {"Content-Type": "application/json"})


# Seconds to wait before each retry: 3 attempts in all. Runs on the worker thread; tests may zero it.
RETRY_DELAYS = (2, 5)

# Discord's front end refuses urllib's default "Python-urllib/x.y" (403, error 1010), which lost every alert.
USER_AGENT = "tablewatch (+https://github.com/sufyan-motala/tablewatch)"


def _retryable(e: Exception) -> bool:
    if isinstance(e, urllib.error.HTTPError):
        return e.code >= 500 or e.code == 429
    return isinstance(e, (urllib.error.URLError, OSError))  # network errors, timeouts; not bad config (ValueError)


def _post(url: str, data: bytes, headers: dict) -> None:
    global failed
    attempts = len(RETRY_DELAYS) + 1
    for attempt in range(1, attempts + 1):
        try:
            req = urllib.request.Request(url, data=data, headers={"User-Agent": USER_AGENT, **headers},
                                         method="POST")
            urllib.request.urlopen(req, timeout=10).close()
            return
        except Exception as e:  # noqa: BLE001 - a failed notification must never break the bot
            # Webhook URLs carry their secret in the path (Slack /services/T../B../<token>, Discord
            # /api/webhooks/<id>/<token>), and some errors (e.g. "unknown url type") quote the URL.
            log.warning("notification to %s failed (attempt %d/%d): %s", _redact(url), attempt, attempts,
                        str(e).replace(url, _redact(url)))
            if attempt == attempts or not _retryable(e):
                failed += 1
                if attempt == attempts:
                    log.warning("notification to %s: giving up after %d attempts", _redact(url), attempts)
                return
            time.sleep(RETRY_DELAYS[attempt - 1])


def _redact(url: str) -> str:
    """scheme://host[:port]/… only: no credentials, path, query or fragment, which may hold secrets."""
    try:
        parts = urllib.parse.urlsplit(url)
        host = parts.hostname or ""
        if parts.port:
            host = f"{host}:{parts.port}"
    except ValueError:
        return "<invalid url>"
    if not parts.scheme or not host:
        return "<invalid url>"
    return f"{parts.scheme}://{host}/…"
