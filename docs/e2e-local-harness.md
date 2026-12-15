# Local end-to-end test (fake site -> real extension code -> real server)

`extension/test/e2e/` drives the **real** extension code through find -> alert -> rehearse against a
fake OpenTable-like site, with the **real** tablewatch server. Everything is on `127.0.0.1`; no live
site is ever contacted, the server only runs in `alert` / `rehearse` (the harness refuses any other
mode), and the fake booking form's Complete button is a trap that fails the test if clicked.

```bash
uv sync                                  # once; the harness spawns `uv run --offline python -m tablewatch serve`
cd extension/test && npm ci              # jsdom
node --test e2e/                         # ~25 s (the adapter waits 15 s on the page with no tables)
node --test                              # everything: unit, adapter fixtures, booking path, e2e
```

What runs:

- a static fake site on an ephemeral port (`pages/*.html`, synthetic, `{{DATE}}` filled in per request):
  restaurant page with no tables, the same with tables, the booking form;
- a webhook sink on an ephemeral port, as the server's `webhook_url` (stands in for ntfy/Slack);
- the Python server on the first free port from 8791 up (never 8765), temp config + data dir;
- a small "browser" (`harness.js`): each page load is a fresh jsdom running the unmodified `lib.js`,
  `sites/opentable.js` and `content.js`; the unmodified `background.js` runs in a node `vm`
  with stubbed `chrome.*`, and forwards `/plan` and `/event` to the real server over HTTP.

What the test asserts: the server's log lines and `/status` (mode, last event, empty ledger), the alert
bodies the sink received, the pages visited, and zero clicks / requests on the Complete path.

Honest limits:

- **Host name.** `sites.py` only accepts hosts matching `opentable.`, so the config target is
  `http://opentable.localhost:<port>/...`. That name is never resolved: the harness fetches the HTML from
  `127.0.0.1:<port>` and refuses to load any other host.
- **Navigation.** jsdom can't navigate, so `content.js` is evaluated with `location.assign(` replaced
  by a harness function that loads the next page. The harness fails if that line disappears.
- **background.js** has its hard-coded `SERVER` URL swapped for the spare port; alarms, tab recovery and
  browsing-data clearing are stubbed (not covered). No real layout (`innerText`/`offsetWidth` are
  approximated), no CSS, no OpenTable JS. The fake pages are synthetic, so this checks the plumbing and the
  adapter's logic, not that OpenTable's real markup still matches.
- The first test waits ~15 s on purpose: that's `content.js` looking for tables on an empty page.
