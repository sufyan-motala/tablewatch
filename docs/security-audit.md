# Security audit: extension permissions, messaging, server input

Scope: `extension/manifest.json`, `extension/background.js`, `extension/content.js` (+ `lib.js`,
`sites/opentable.js` for DOM use), and the HTTP side of `src/tablewatch/server.py`. Threat model: the
server listens on localhost and the extension runs in a browser that also visits arbitrary web pages.
Booking sites' pages are untrusted input to the content script; anything reaching the server could
come from a buggy content script, a local process, or a web page trying cross-origin requests.

Tests: `tests/test_server_input.py` (in-process server on 127.0.0.1, no other network).

## Fixed

### Server (`server.py`)

| Issue | Before | Now |
|---|---|---|
| Non-integer `Content-Length` | `ValueError` in the handler, connection dropped with no response | 400 |
| Negative `Content-Length` | `rfile.read(-1)` waited for EOF: the request thread hung | 400, connection closed |
| Huge `Content-Length` | Whole body read into memory | 413 above `MAX_BODY` (256 KiB) without reading it |
| Body not UTF-8 | `UnicodeDecodeError` (not caught by `except JSONDecodeError`) crashed the handler | 400 |
| Body valid JSON but not an object (`[]`, `"x"`, `null`) | `AttributeError` on `ev.get`, no response | 400 |
| Wrong field types (`slot: 5`, `attempt: "x"`, `boxes: 3`, `agreed: ["x"]`, list `target`) | `TypeError`/`ValueError` partway through `_tab_event`, no response | `clean_event()` coerces the string, count and list fields `_tab_event` reads: strings to `str` (capped at `MAX_STR` chars), counts to `int` (else 0), lists to `list` (else `[]`), `agreed` to its dict items, `acceptable` to its string items (each capped like other strings). Other fields are kept as they are, and some change what the server does, e.g. `unknown` (a "check your reservations" alert instead of "book manually"), `unverified` (a different booking alert, and marked so in `booked.json`) and `late` (the event doesn't count as a sign the tab is alive). |
| `booked` event with a non-ISO `slot` | `datetime.fromisoformat` raised *before* the ledger write, so the booking wasn't recorded and could be attempted again | Recorded with the current time as the slot |
| Web-page `Origin` | Already blocked indirectly (custom header needs a preflight that's never approved) | Also refused explicitly: requests with an `Origin` that isn't `chrome-extension://…` or localhost get 403 (no `Origin` is still fine: curl, healthcheck). With `settings.extension_id` (or env `TABLEWATCH_EXTENSION_ID`) set, only that exact `chrome-extension://<id>` origin is accepted, so other installed extensions get 403 too; unset, any extension is allowed and startup logs a warning |
| Rejection log line | Logged the full raw path | Path repr capped at 200 chars, `Origin` included |

`clean_event` sits in `EventHandler.handle`, so the HTTP path, `notify-test` and the tests all go
through it. Its field lists mirror the events the extension sends; a new field that needs a type
must be added there as well as to `_tab_event`.

### Extension (`background.js`, `content.js`)

- **API proxy allow-list.** The `api` message did `fetch(SERVER + msg.path)` for any path. A path such
  as `@evil.example/` makes that `http://127.0.0.1:8765@evil.example/`, i.e. a request to another
  host. Only `GET /plan`, `GET /status`, `POST /event` and `POST /page-text` (the four content.js uses) go
  through now.
- **Resume-origin validation.** `start` stored `msg.origin`, and `relaunch` navigated the bot tab to
  `${origin}/?tablewatch=resume` using the stored origin or the server's `status.origins[0]`. Each must
  now be the origin of a content-script match pattern, otherwise the default site is used.
- **Sender checks.** `background.js` answers only messages from its own extension (`sender.id`) that
  come from a tab (content scripts); `content.js` only acts on `disarmed` from its own extension.
  (`runtime.onMessage` already only sees the extension's own contexts because there's no
  `externally_connectable`, so this is defence in depth.)

### Docker browser (`browser/`)

- **noVNC port open to web pages.** VNC has no password, and websockify accepted a WebSocket from any
  `Origin`, so while the container ran, a page open in the user's own browser could connect to
  `ws://127.0.0.1:6080`, see the signed-in Chromium and control it. `browser/local_origin.py` now refuses
  (403) any connection whose `Origin` isn't the noVNC page's own, or whose `Host` isn't localhost (DNS
  rebinding). There's still no password: programs running on the same machine can connect.
  Tests: `tests/test_browser_origin.py`.
- **x11vnc's own port.** x11vnc also accepts WebSockets on its VNC port, from any `Origin`, so a page open in
  the container's Chromium could skip the check above by connecting to `ws://127.0.0.1:5900` (never published
  to the host). x11vnc now listens only on a Unix socket, which web pages can't open.
  Tests: `tests/test_browser_origin.py`.
- **noVNC page in a frame.** A foreign page could show the noVNC page in a frame: it couldn't read it, but could
  try to trick the user into clicking in it. `browser/novnc_proxy.py` runs websockify with
  `X-Frame-Options: DENY` and `Content-Security-Policy: frame-ancestors 'none'` on every response, so it can't
  be embedded in a dashboard either; open it in its own tab.
  Tests: `tests/test_browser_origin.py`.

## Checked, no change needed

- **Bind address.** `serve`/`make_server` and the CLI default to `127.0.0.1`. The Docker image binds
  `0.0.0.0` *inside* the container, but compose publishes it as `127.0.0.1:8765` only, and the browser
  container reaches it via a socat that listens on its own `127.0.0.1`. A test pins the defaults.
- **Auth / DNS rebinding.** Everything except `/health` needs `X-Tablewatch: 1` and a localhost
  `Host` header (`127.0.0.1`, `localhost`, `[::1]`, any port).
- **CORS.** The server sends no `Access-Control-*` headers and doesn't implement `OPTIONS` (501), so
  a preflight for the custom header never succeeds and web pages can't read responses.
- **Path handling.** Routes are exact string matches (`/plan`, `/status`, `/health`, `/event`); no
  filesystem access is driven by the path, and anything else (including `..` and query strings) is 404.
  `POST` is accepted only on `/event`.
- **Unknown event types.** Already rejected with `{"ok": false}` and logged; still the case for
  non-string types after coercion.
- **Manifest permissions.** `alarms` (recovery check), `browsingData` (clearing data on blocks),
  `storage` (bot state), `tabs` (`tabs.query`/`get` read tab URLs to find a site tab on resume and log
  the reloaded URL). `host_permissions` is only `http://127.0.0.1:8765/*`. Content scripts match only
  the OpenTable domains and the narrow `cdn.otstatic.com/maintenance/busy/*` path. No
  `web_accessible_resources`, no `externally_connectable`, no `<all_urls>`.
- **No eval / unsafe DOM.** No `eval`, `new Function`, string `setTimeout`, or `innerHTML`/
  `insertAdjacentHTML` writes; the bar is built with `createElement` and `textContent`. MV3's default
  CSP forbids eval in extension pages anyway. `outerHTML` is only *read* (first 3000 chars) to send to
  the server log. Navigation uses `location.assign` with plan URLs from the server or slot links read
  from the site.

## Deliberately left

- **`tabs` permission.** Could possibly be dropped in favour of host permissions for the site
  patterns, but `resume()` relies on reading `tab.url`/`pendingUrl` of arbitrary tabs, and that can't be
  verified here without a live browser. Left as is.
- **Non-bot tabs can post events.** Content scripts in any tab of a supported site can use the `api`
  proxy, not just the bot tab. Restricting it to the bot tab risks dropping legitimate events around
  Start/Stop and on busy pages; left as is (they're our own scripts, and the server tolerates any input).
- **Unknown target names.** A `booked` event for a name not in the config still gets a ledger entry
  (harmless: it never matches a target). Not filtered, to keep the server's event handling unchanged.
- **Log content.** Strings from pages (titles, markup, error stacks) are logged with their newlines,
  which is intended (the markup dump is for fixing selectors). Each string is capped at `MAX_STR`.
- **`/health` is unauthenticated** by design (Docker healthcheck) and returns only `{"ok": true}`.
- **`/status` echoes the last event** to any authorised local client; fine for a localhost tool.
- **Content-script trust in page DOM.** The adapter reads whatever the booking site renders (slot
  text, links, headings). A malicious site could feed it false slots; the existing safety rules in
  docs/adding-a-site.md (restaurant-name check before booking, rehearse default) are the mitigation.
