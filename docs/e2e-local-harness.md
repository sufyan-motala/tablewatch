# Local end-to-end test (fake site -> real extension code -> real server)

`extension/test/e2e/` drives the **real** extension code through find -> alert -> rehearse against a
fake OpenTable-like site, with the **real** tablewatch server. Everything is on `127.0.0.1`; no live
site is ever contacted, the server only runs in `alert` / `rehearse` (the harness refuses any other
mode), and the fake booking form's Complete button is a trap that fails the test if clicked.

```bash
uv sync                                  # once; the harness spawns `uv run --offline python -m tablewatch serve`
cd extension/test && npm ci              # jsdom
node --test e2e/*.test.js                # ~22 s (the adapter waits 15 s on the page with no tables)
node --test                              # everything: unit, adapter fixtures, booking path, e2e
```

What runs:

- a static fake site on an ephemeral port (`pages/*.html`, synthetic, `{{DATE}}` filled in per request):
  restaurant page with no tables, the same with tables, the booking form;
- a webhook sink on an ephemeral port, as the server's `webhook_url` (stands in for ntfy/Slack);
- the Python server on the first free port in 18810-18819 (never 8765), temp config + data dir;
- a small "browser" (`harness.js`): each page load is a fresh jsdom running the unmodified `lib.js`,
  `sites/opentable.js` and `content.js`; the unmodified `background.js` runs in a node `vm`
  with stubbed `chrome.*`, and forwards `/plan` and `/event` to the real server over HTTP.

What the test asserts: the server's log lines and `/status` (mode, last event, empty ledger), the alert
bodies the sink received, the pages visited, zero clicks / requests on the Complete path, and after
every test that nothing tried to load or fetch anything outside the local servers (plus one test that
the guard really refuses other hosts). CI runs it after the adapter fixture tests.

Honest limits:

- **Host name.** The config target goes through the server's real validation (`sites.py`: `https://`
  and a real OpenTable host, no test bypass), so it is `https://tablewatch-e2e.opentable.com/r/...`.
  That name is never resolved or contacted: the harness's browser maps exactly that origin to the fake
  site on `127.0.0.1:<ephemeral port>` and refuses every other origin (other hosts, `http://`, explicit
  ports). The other network paths are fenced too: `background.js` gets a `fetch` that only reaches the
  tablewatch server's port, pages get throwing `fetch`/`XMLHttpRequest`/`WebSocket`/`EventSource`/
  `sendBeacon`, the harness's own `fetch` is loopback-only, and the webhook must be a `127.0.0.1` URL
  (ntfy is off). The real HTTPS/TLS layer is therefore not exercised.
- **Navigation.** jsdom can't navigate, so `content.js` is evaluated with `location.assign(` replaced
  by a harness function that loads the next page. The harness fails if that line disappears.
- **background.js** has its hard-coded `SERVER` URL swapped for the spare port; alarms, tab recovery and
  browsing-data clearing are stubbed (not covered). No real layout (`innerText`/`offsetWidth` are
  approximated), no CSS, no OpenTable JS. The fake pages are synthetic, so this checks the plumbing and the
  adapter's logic, not that OpenTable's real markup still matches.
- Teardown stops each server by its process group (`uv` + `python`), SIGTERM then SIGKILL, never by
  name pattern; a process `exit` hook kills any left over.
- The first test waits ~15 s on purpose: that's `content.js` looking for tables on an empty page.
