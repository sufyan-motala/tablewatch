"""Push notifications via ntfy and/or a generic webhook (Slack/Discord compatible).

ntfy messages are published as JSON (https://docs.ntfy.sh/publish/#publish-as-json) for emoji tags,
priorities, a tap-to-open URL and "Book now" buttons.

`notify()` returns at once and a worker thread sends: a slow ntfy must never delay the browser
on its way to the booking page.
"""
from __future__ import annotations

import http
import json
import logging
import queue
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable
from dataclasses import dataclass, field, replace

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
    on_sent: Callable[[], None] | None = None  # called once it reached a channel (or the log, if there is none)
    on_failed: Callable[[], None] | None = None  # called once every channel has given up on it
    note: Callable[[], str] | None = None  # asked just before sending: text to add to the message, or ""


_queue: queue.Queue[tuple[Settings, Alert]] = queue.Queue()
failed = 0  # requests given up on since start; `notify-test` compares it before and after


def _noted(alert: Alert) -> Alert:
    """The alert with its note as of now. A copy: a later try asks again."""
    note = alert.note() if alert.note else ""
    return replace(alert, message=f"{alert.message} {note}") if note else alert


def notify(settings: Settings, alert: Alert) -> None:
    """Log the alert and queue it for sending."""
    log.info("NOTIFY [p%d] %s: %s %s", alert.priority, alert.title, _noted(alert).message, alert.click or "")
    if settings.ntfy_topic or settings.webhook_url:
        _queue.put((settings, alert))
    elif alert.on_sent:
        alert.on_sent()


def flush() -> None:
    """Wait until every queued alert has been sent (or failed)."""
    _queue.join()


def _worker() -> None:
    while True:
        settings, alert = _queue.get()
        try:
            done = alert.on_sent if send(settings, _noted(alert)) else alert.on_failed
            if done:
                done()
        finally:
            _queue.task_done()


threading.Thread(target=_worker, name="notify", daemon=True).start()


def _slack(text: str) -> str:
    """Show text as is: no <url|label> links, no <!channel> pings."""
    return text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def _discord(text: str) -> str:
    """No [label](url) links. Backslashes too, or one already in the text would cancel ours."""
    return re.sub(r"[\\\[\]]", r"\\\g<0>", text)


def _link(url: str) -> str:
    """The same URL, with the characters Slack or Discord could read as markup percent-encoded."""
    return re.sub(r"[<>\[\]]", lambda m: urllib.parse.quote(m[0]), url)


def send(settings: Settings, alert: Alert) -> bool:
    """True if at least one channel took it."""
    sent = False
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
        sent = _post(settings.ntfy_server.rstrip("/"), json.dumps(body).encode(), headers)
    if settings.webhook_url:
        links = "\n".join(f"{label}: {_link(url)}" for label, url in alert.actions) or _link(alert.click or "")

        def text(escape) -> str:  # the title and message can quote the booking page
            return f"*{escape(alert.title)}*\n{escape(alert.message)}" + (f"\n{links}" if links else "")

        # Slack reads text; Discord reads content and allowed_mentions (none: no @everyone)
        body = json.dumps({"text": text(_slack), "content": text(_discord),
                           "allowed_mentions": {"parse": []}}).encode()
        sent = _post(settings.webhook_url, body, {"Content-Type": "application/json"}) or sent
    return sent


# Seconds to wait before each retry: 3 attempts in all. Runs on the worker thread; tests may zero it.
RETRY_DELAYS = (2, 5)

# Discord's front end refuses urllib's default "Python-urllib/x.y" (403, error 1010), which lost every alert.
USER_AGENT = "tablewatch (+https://github.com/sufyan-motala/tablewatch)"


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Leave every 3xx to the default handler, which raises HTTPError.

    urllib would follow a 301/302/303 to a POST with a GET that has no body: the alert is lost, but the
    page it lands on answers 200. A 307/308 to a POST it already refuses; they are here so that every
    redirect is handled, and reported, the same way.
    """

    def http_error_302(self, req, fp, code, msg, headers):
        return None

    http_error_301 = http_error_303 = http_error_307 = http_error_308 = http_error_302


_opener = urllib.request.build_opener(_NoRedirect)


def _retryable(e: Exception) -> bool:
    if isinstance(e, urllib.error.HTTPError):
        return e.code >= 500 or e.code == 429
    return isinstance(e, (urllib.error.URLError, OSError))  # network errors, timeouts; not bad config (ValueError)


def _post(url: str, data: bytes, headers: dict) -> bool:
    global failed
    attempts = len(RETRY_DELAYS) + 1
    for attempt in range(1, attempts + 1):
        try:
            req = urllib.request.Request(url, data=data, headers={"User-Agent": USER_AGENT, **headers},
                                         method="POST")
            _opener.open(req, timeout=10).close()
            return True
        except Exception as e:  # noqa: BLE001 - a failed notification must never break the bot
            log.warning("notification to %s failed (attempt %d/%d): %s", _redact(url), attempt, attempts,
                        _describe(e))
            if attempt == attempts or not _retryable(e):
                failed += 1
                if attempt == attempts:
                    log.warning("notification to %s: giving up after %d attempts", _redact(url), attempts)
                return False
            time.sleep(RETRY_DELAYS[attempt - 1])
    return False


def _describe(e: Exception) -> str:
    """Why sending failed, without the exception's own message.

    Webhook URLs carry their secret in the path (Slack /services/T../B../<token>, Discord
    /api/webhooks/<id>/<token>). Messages may quote any part of the URL ("URL can't contain control
    characters. '/services/...'", "nonnumeric port: '<password>@host'") or text chosen by the server.
    """
    if isinstance(e, urllib.error.HTTPError):
        try:
            text = f"HTTP {e.code} {http.HTTPStatus(e.code).phrase}"
        except ValueError:  # non-standard code, e.g. Cloudflare's 520
            text = f"HTTP {e.code}"
        return f"{text} (redirect not followed)" if e.code in (301, 302, 303, 307, 308) else text
    if isinstance(e, urllib.error.URLError) and isinstance(e.reason, Exception):
        e = e.reason
    name = type(e).__name__  # e.g. InvalidURL for a URL with a space in it
    # The system's or TLS library's text for the error, e.g. "Connection refused"
    detail = e.strerror if isinstance(e, OSError) else None
    # http.client: "Tunnel connection failed: 407 <the proxy's own text>"
    if not detail and (m := re.match(r"Tunnel connection failed: (\d{3})\b", str(e))):
        detail = f"proxy answered HTTP {m[1]}"
    return f"{name}: {detail}" if detail else name


def _redact(url: str) -> str:
    """scheme://host[:port]/… only: no credentials, path, query or fragment, which may hold secrets."""
    try:
        parts = urllib.parse.urlsplit(url)
        host = parts.hostname or ""
        # Without a "/" after the host (e.g. "https://host\services\<token>") the secret parses as part of the host.
        if not parts.scheme or not re.fullmatch(r"[\w.-]+|[0-9a-f:.]+(%[\w.-]+)?", host):
            return "<invalid url>"
        if ":" in host:  # IPv6
            host = f"[{host}]"
        if parts.port:
            host = f"{host}:{parts.port}"
    except ValueError:
        return "<invalid url>"
    return f"{parts.scheme}://{host}/…"
