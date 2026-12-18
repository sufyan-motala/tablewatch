# Notes for coding agents

tablewatch watches restaurant booking sites and books tables from a real browser. Read README.md for
what it does and docs/adding-a-site.md for the site-adapter design.

## Layout

- `src/tablewatch/`: Python server (stdlib + PyYAML). `server.py` (plan, events → logs/alerts, HTTP),
  `config.py`, `sites.py` (server side of each site), `notify.py`, `store.py`, `__main__.py` (CLI).
- `extension/`: Chrome MV3 extension, plain JS, no build step. `content.js` is the site-neutral bot,
  `sites/*.js` one adapter per site, `lib.js` the adapter registry and interface, `background.js` the
  service worker.
- `skills/tablewatch/SKILL.md`: the Hermes Agent skill (install: `hermes skills install
  sufyan-motala/tablewatch/skills/tablewatch`). Keep it in step with the config options, `/status` fields
  and safety rules; it must stay free of machine-specific paths.
- `browser/`: Docker image for the bundled Chromium. `tests/`: pytest.

## Commands

```bash
uv sync && uv run pytest -q                        # Python tests
for f in extension/*.js extension/sites/*.js; do node --check "$f"; done
node --test extension/test/*.test.js                         # extension unit tests (no dependencies)
(cd extension/test && npm ci && node --test adapters/*.test.js)   # adapter fixture tests (jsdom, dev-only)
(cd extension/test && node --test e2e/*.test.js)               # local end-to-end (docs/e2e-local-harness.md; CI runs it)
uv run tablewatch check --config config.test.yaml --data-dir /tmp/tw  # validate + summarise config
uv run tablewatch plan --config config.test.yaml --data-dir /tmp/tw   # print a plan
TABLEWATCH_MODE=alert TABLEWATCH_CONFIG_FILE=config.test.yaml docker compose up -d --build   # live, never books
```

## Rules

- Never run `book` mode or press a site's final booking button while testing: use `alert` or
  `rehearse`. `config.yaml` is the user's real config and may be set to `book`.
- Keep the safety properties in docs/adding-a-site.md ("Rules every adapter must keep").
- Don't lower the pacing limits (`poll_interval_seconds` ≥ 30, `retry_seconds` ≥ 20) or add page loads.
- Site-specific code goes in `extension/sites/` and `src/tablewatch/sites.py`, not in the core.
- Pure helpers in `extension/lib.js` are unit-tested (`extension/test/`); everything touching the page isn't. Check JS changes with `node --check`, then live in the Docker
  browser in `alert`/`rehearse` mode. `extension/` is mounted: `docker compose restart browser` reloads it.
- Event types and fields sent by the extension are handled in `EventHandler._tab_event` (`server.py`);
  keep both sides in step.
