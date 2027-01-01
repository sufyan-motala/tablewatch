# tablewatch

Watches restaurant booking sites for tables that open up (cancellations, newly released dates) and books
the best one for you, or sends you an alert with the link.

- **Runs in a real browser.** Booking sites block automated and headless browsers, so tablewatch runs as
  a Chrome extension inside an ordinary, signed-in Chromium. It never uses a site's private API and
  doesn't automate the browser from outside.
- **Self-contained.** `docker compose up` starts the server and a Chromium you use from any web browser
  at <http://localhost:6080>.
- **Safe by default.** It starts in `rehearse` mode, which goes as far as the final booking button
  without pressing it. It books a target once, then stops watching it.
- **Tells you what's happening.** Every step is logged, and phone alerts (via [ntfy](https://ntfy.sh),
  Slack or Discord) cover openings, bookings, failures, being signed out and the bot getting stuck.
- **Extensible.** Each booking site is an adapter. **Supported: OpenTable.** Adding a site:
  [docs/adding-a-site.md](docs/adding-a-site.md).

> Use it for your own reservations and at a polite pace (the defaults). Automating a site may be
> against its terms of service; you're responsible for how you use this.

## How it works

```text
 Docker: browser (Chromium + extension)        Docker: server (localhost:8765)
 ┌──────────────────────────────┐   GET /plan   ┌─────────────────────────────────┐
 │ tablewatch extension         │ ────────────▶ │ config.yaml: targets, windows   │
 │  - loads each restaurant page│               │ booked.json: never double-book  │
 │  - reads the time slots      │  POST /event  │ logs every step                 │
 │  - opens the slot, books it  │ ────────────▶ │ ntfy / Slack / Discord alerts   │
 └──────────────────────────────┘               └─────────────────────────────────┘
   you see and use it at http://localhost:6080
```

The server decides what to check and when; the extension, in one dedicated "bot tab", loads each
(restaurant × date) page with a random 8–20 s gap between pages (`page_gap_seconds`), then waits 60–120 s
(`poll_interval_seconds` plus up to `jitter_seconds`) before the next round. On each page it keeps the slots inside your `earliest`–`latest` window that haven't passed and
picks the one closest to `preferred` (slots it just couldn't book, e.g. because the seating isn't one you accept, go last). What happens next depends on `mode`:

| mode                 | with the best slot                                                                             |
| -------------------- | ---------------------------------------------------------------------------------------------- |
| `alert`              | sends you the booking link                                                                     |
| `rehearse` (default) | opens the booking form, checks the final button is there, **doesn't press it**, alerts you     |
| `book`               | presses it; the confirmation records the target in `data/booked.json` and it's no longer watched |

If booking fails (card required, slot gone, ...), you get the link to finish by hand. On OpenTable, `book` mode also
refuses to press the final button when the form looks like it takes money now, and sends you the link with the
line it saw: a deposit, prepayment, tickets, "due today", "you will be charged $50", "$50 is collected at booking", a
total or a "Pay" or "Purchase" button, in English or French, or a card form next to an amount the page doesn't explain. A card form alone, no-show and late-cancellation
fees, card holds, a discount, a menu's price per person, a corkage, cake, split-plate or parking fee, "you will not be charged today" and "no deposit required" don't stop it. It matches text and
doesn't detect charges: it can miss unusual wording, other languages and text inside embedded payment frames, and can refuse an ordinary hold,
so only use `book` for restaurants you've checked.

After a "Book manually" alert, `book` mode books nothing for that target, on any date, for an hour, so it can't add a
second reservation to yours; the alert says so. A slot that opens meanwhile still gets an "Opening" alert, without being booked. If you do book by hand, remove the target before the hour is up:
after it, tablewatch goes on with the target's other slots, first on dates where none has failed.

## Quick start (rehearsal: never books)

You need Docker (Docker Desktop on a Mac) and an account on the booking site.

1. **Settings.** `cp .env.example .env` and set `TZ` to your timezone (the browser reports it to sites,
   and a mismatch with your location looks bot-like) and `TABLEWATCH_START_URL` to the booking site
   the browser opens on, e.g. `https://www.opentable.ca`.
   The server runs as uid:gid 1000:1000 and writes `./data`; if `id -u` / `id -g` print something else
   (or `./data` is root-owned from an older version), set `TABLEWATCH_UID` / `TABLEWATCH_GID` in `.env`
   to them, or `sudo chown -R 1000:1000 data`.
2. **Start** with the test config, which watches a big, easy-to-book Toronto steakhouse in `rehearse`
   mode (a commented-out NYC alternative is in the file):

   ```bash
   TABLEWATCH_CONFIG_FILE=config.test.yaml docker compose up -d --build
   docker compose logs -f server   # leave this running
   ```

   You should see `mode=rehearse`, the target with its dates, and `waiting for the browser`.
3. **Sign in.** Open <http://localhost:6080>. You'll see Chromium on the booking site with a
   grey **🤖 tablewatch: idle** bar on top. Sign in to each site your targets use. The login is kept in a Docker volume,
   so you do this once.
4. **Start.** Click **Start watching in this tab**. The bar turns green and the tab goes through the
   restaurant's dates. You can close the localhost:6080 page; the browser keeps running.
5. **Watch the logs:**

   ```text
   INFO  tablewatch.browser browser connected: extension v0.9.0, tab https://www.opentable.ca/
   INFO  tablewatch.browser round start: 3 checks, mode=rehearse
   INFO  tablewatch.browser rehearsal-keg-esplanade 2026-11-11: 9 slots shown [17:00, ...], 9 in window [...] -> picked 19:00
   INFO  tablewatch.browser rehearsal-keg-esplanade 2026-11-11 19:00: booking form reached, confirm button FOUND, ...
   INFO  tablewatch.browser rehearsal-keg-esplanade 2026-11-11 19:00: REHEARSAL OK - stopped before confirming
   ```

   **Nothing is booked.** If tonight is full, a `0 in window` line for today is normal. When you've seen
   `REHEARSAL OK`, press **Stop** and run `docker compose down`.

## Watching your restaurants

1. `cp config.example.yaml config.yaml` and set your targets. A target's `url` is the restaurant's page
   on the booking site, up to (not including) the `?`; the site is recognized from it. It must start with
   `https://` (`http://` is rejected at startup).
2. Phone alerts: see [Notifications](#notifications).
3. Rehearse: `TABLEWATCH_MODE=rehearse docker compose up -d --build`, then **Start** at
   <http://localhost:6080>.
4. When rehearsals look right, set `mode: book` in `config.yaml` and `docker compose up -d`. When it books,
   you get a "Booked" alert and it moves on to your other targets.
5. Keep the computer awake and plugged in (on a Mac, `caffeinate -dis` in a terminal): Docker pauses when
   it sleeps. If the browser or Docker restarts while watching, the bot carries on by itself.

To book a target again, delete its entry from `data/booked.json` and restart.

### Config

All in [`config.example.yaml`](config.example.yaml). Per target:

- **Dates:** `next_days` (rolling window from today, good for last-minute cancellations;
  `next_days_from: 1` starts at tomorrow), `dates`, `date_range`, optionally filtered by `weekdays`.
- **Weekdays:** `weekdays` takes `mon`..`sun` or full day names (any case; a start of the name from three letters, like `tues`, also works). List several days as `[mon, fri]`, not `mon-fri`. Left blank it means any
  day; an empty list `[]` is refused (it would check no day at all).
- **Times:** `earliest` (default `17:00`), `latest` (default `21:30`), `preferred` (within the window;
  default: its middle, rounded down to the quarter hour but never before `earliest`), restaurant-local (`settings.timezone`). Quote
  them (`"19:00"`).
- **Seating:** if a restaurant asks to pick one (Standard / Bar / Patio ...), the first entry in
  `seating` that matches an offered label (case-insensitive substring) is used; default `[standard]`
  (also when left blank; `[]` is refused);
  `[standard, any]` prefers Standard but takes anything. No match means the slot is reported as failed.
- **Release-time booking:** a `release` block, see [below](#release-time-booking).

A misspelt or unknown key (`weekday:`, `earlist:`) in `settings`, a target, its `release` or its `date_range` stops startup
with a message naming it, instead of being ignored. So does a setting written outside `settings`, or a misspelt `settings` or
`targets` when the real one is missing. Other top-level keys are left alone, so you can keep YAML anchors there.
A key given twice in the same block (two `mode:` lines) also stops startup, anywhere in the file; so does a second `<<` merge key in one mapping (put every merge in one `<<: [*a, *b]`).

Write times with a colon, best quoted (`"19:30"`; unquoted `19:30` works too). A number without one (`17`,
`900`) is rejected: write `"17:00"`, `"09:00"`. `party_size`, `poll_interval_seconds` and the other counts must be whole
numbers (`2.5` and `true` are rejected, and so is `010`, which could mean 10 or octal 8: write `10`; `08` is fine), `page_gap_seconds` is `[min, max]` whole seconds with min ≤ max,
dates in `dates` / `date_range` are plain `YYYY-MM-DD` (an unquoted date-time such as `2026-12-24T19:00:00` is rejected: put the time in `earliest`/`latest`), `earliest` must not be after `latest` (equal means a single time), and `preferred` must fall between them.

Settings: `poll_interval_seconds` (default 60) must be at least 30: faster checking gets you blocked.
`jitter_seconds` (default 60), `page_gap_seconds` (default `[8, 20]`), `mode` (default `rehearse`),
`timezone` (default `America/New_York`), `extension_id` (the tablewatch extension's 32-letter id from
chrome://extensions; set it so no other extension can call the server; a malformed id stops startup). A setting left empty (`timezone:`, `mode:`, `data_dir:`, `page_gap_seconds:`) counts as not set and gets its default. `ntfy_server` and `webhook_url` must be `http(s)://` URLs (a bare `ntfy.sh` stops startup, and so does a `user:password@` login in the URL); empty `webhook_url` means off, empty `ntfy_server` means `https://ntfy.sh`.

Environment variables (set them in `.env`; compose reads that file):

| Variable                | Effect                                                                       |
| ----------------------- | ---------------------------------------------------------------------------- |
| `TABLEWATCH_CONFIG_FILE` | compose only: config file in the repo mounted as the server's config (default `config.yaml`) |
| `TABLEWATCH_MODE`       | overrides `settings.mode` (`alert` / `rehearse` / `book`)                    |
| `NTFY_TOPIC`, `NTFY_TOKEN` | override `settings.ntfy_topic` / `ntfy_token`                             |
| `TABLEWATCH_EXTENSION_ID` | overrides `settings.extension_id`: the 32-letter id from chrome://extensions; only that extension may call the server (unset: any extension) |
| `LOG_LEVEL`             | `INFO` (default) or `DEBUG`                                                  |
| `TZ`, `TABLEWATCH_START_URL` | timezone of the containers, and the page the Docker browser opens (default `https://www.opentable.com`) |
| `TABLEWATCH_UID`, `TABLEWATCH_GID` | compose only: user the server runs as (default `1000`:`1000`); must own `./data` |
| `TABLEWATCH_CONFIG`     | CLI default for `--config` (`config.yaml`; the image sets `/config/config.yaml`) |

CLI: `tablewatch {serve,plan,check,notify-test} [--config FILE] [--data-dir DIR]`; `serve` also takes `--host`
(default `127.0.0.1`; the image uses `0.0.0.0`) and `--port` (default `8765`); `notify-test --all`
previews every alert. `check` validates the config without starting anything and prints a summary (mode,
each target's dates and next release window, what's already booked, which alerts are set up) plus
warnings for likely mistakes (all dates in the past, every target booked, no alerts, `book` mode); it
exits 1 on an invalid config, and with `--strict` on warnings too. `tablewatch --version` prints the version.

### Using your own Chrome

Create `config.yaml`, run only the server (`docker compose up -d server`), then in Chrome: `chrome://extensions` → turn on
**Developer mode** → **Load unpacked** → pick this repo's `extension/` folder. Sign in to the booking
site, open a **new window** on it (background tabs are throttled) and press **Start watching in this
tab**. After changing `extension/`, click its reload ↻ icon and reload the bot tab. Don't press Start in
two browsers at once.

## Notifications

[ntfy](https://ntfy.sh) pushes alerts to your phone with no account: anyone who knows a topic name can
read it, so the name is the password.

1. Install the ntfy app ([iOS](https://apps.apple.com/app/ntfy/id1625396347) /
   [Android](https://play.google.com/store/apps/details?id=io.heckel.ntfy)).
2. Pick a hard-to-guess topic (`tablewatch-$(openssl rand -hex 6)`) and set `NTFY_TOPIC=` in `.env`
   (or `ntfy_topic` in `config.yaml`).
3. In the app: **+** → the topic → Subscribe. To let urgent alerts through Do Not Disturb, allow
   time-sensitive notifications for ntfy.
4. `docker compose up -d`, then send a sample of every alert:
   `docker compose exec server tablewatch notify-test --all`

Self-hosted or protected topics: `ntfy_server` / `ntfy_token` (or `NTFY_TOKEN`). Slack or Discord:
`webhook_url`. The ntfy server and the webhook must answer with a 2xx status themselves: redirects are not
followed and count as a failed notification, so use the final URL (e.g. `https://` if `http://` redirects
to it).

| Alert                                       | When                                                                         | Priority   |
| ------------------------------------------- | ---------------------------------------------------------------------------- | ---------- |
| 🍴 **Opening at …** (`book`)                | an acceptable slot appeared; booking it now (or not, in the hour after a "Book manually" alert: book it yourself) | high (**urgent** if not booking it) |
| 🎉 **Booked …!**                            | booking confirmed; the target is no longer watched                           | high       |
| 🎉 **Booked …!** (urgent variant)          | the booking went through but `booked.json` couldn't be written; the alert says so. Fix the data directory or remove the target, or a restart could book it again. The extension keeps the booking and resends it each round until it's saved | **urgent** |
| ⚠️ **Two bookings at …!**                   | a booking was reported for another slot of a target already booked (such as a late confirmation of an earlier click): cancel one. If either was only seen as page text, it comes as **Check your reservations** and says you *may* have two. Sent once per slot; the extra slot is listed under `also` in `booked.json` | **urgent** |
| ⚠️ **Check your reservations** (recorded)   | after the click the only sign of a confirmation was text outside OpenTable's `/booking/` pages (such as a restaurant page, also one the form opened on), which may be a review. Recorded in `booked.json` as `unverified` and no longer watched; if there is no booking, delete the entry and restart | **urgent** |
| ⚠️ **Check your reservations**              | the booking button was pressed but the outcome is unclear (no confirmation, odd, broken or busy page, tab closed, browser restarted); it may be booked, and the target isn't checked for the rest of the hour | **urgent** |
| ⚠️ **Book … manually!**                     | a slot is open but booking failed before the booking button was pressed (checkbox, seating, slot taken, ...)          | **urgent** |
| 🚨 **Table open at …** (`alert`)            | an acceptable slot appeared                                                  | **urgent** |
| ✅ Rehearsal OK (`rehearse`)                | reached the booking form without booking                                     | low        |
| ⏳ tablewatch paused                        | the site showed its busy page (at most hourly)                               | default    |
| 🔑 **Sign in to …!**                        | the bot tab is signed out, or the site asks to sign in before the booking form (rehearse/book; asked again within 24 h, that slot gets a "Book … manually!" alert instead); paused until you sign in, repeats every 30 min | **urgent** |
| ✅ tablewatch signed in                     | you signed in; checking again                                                | low        |
| 🧹 tablewatch blocked: cleared data         | a [broken page](#broken-pages); data cleared, retrying in 2 / 5 min          | high       |
| 🚨 **tablewatch still blocked!**            | the 3rd broken page in a row, then every 4th (about every 2 h)               | **urgent** |
| ✅ tablewatch unblocked                     | a page loaded normally again after a reset                                   | low        |
| 🚨 **tablewatch can't read slots!**         | the times box shows with no readable slots twice in a row for a date (markup drift); at most every 6 h | high       |
| ✅ tablewatch reading slots again           | slots were read again after that alert                                       | low        |
| 💤 tablewatch stopped checking              | no activity from the bot tab for 10 min, or [longer with long pauses](#auto-recovery) (not after Stop) | high       |
| 🧹 tablewatch cleared data & restarted      | the extension [restarted the tab](#auto-recovery)                            | high       |
| ✅ tablewatch running again                 | the bot tab checked in after a restart                                       | low        |
| 🚨 **tablewatch didn't restart!**           | still nothing 3 min after the restart                                        | **urgent** |
| 🚨 **tablewatch can't restart itself!**     | 5 min after "stopped checking", no restart (browser closed, extension off, computer asleep, or it already tried in the last 30 min) | **urgent** |

Slot alerts have **Book this slot** (the slot's own link) and **Restaurant page** (the page at that date,
time and party size, in case the link expired) buttons. Each slot alerts once. Pressing **Stop** (or Start
in another tab) after the final button was pressed doesn't lose the outcome: it's still recorded or
alerted, and that target isn't checked until it's in (for at most an hour; after an unclear result, for the rest
of that hour). The extension keeps `booked` and `failed` events it couldn't deliver and resends
them, also across browser restarts, stale recovery and Start (Stop keeps only the `booked` ones); a 400/413
reply from the server drops a `failed` event (it can never succeed) but never a `booked` one.
The server keeps **Booked**, **Two bookings** and **Check your reservations** alerts in `data/alerts.json` until they are sent. If
no channel takes one, it tries again after about 1, 5, 15, 60 and 240 more minutes. A restart tries at once and goes on
with the waits that are left (at least the last one). A late alert says when it's from. A **Check your reservations** alert
sent after a booking was reported for the same target (at any time or date) says so: it may be about another click, so check you don't have two tables.
After a crash, or if a slow channel delivered it without answering in time, one may arrive more than once.

When a booking click ends unconfirmed with its page still open, the page's visible text is saved in `data/page-text/`, so
you can read what the site really said. It may hold personal details: only the server's user can read the files, only the
newest 5 are kept, and the text is never logged or put in an alert. Delete them whenever you like.

## Use it from Hermes

[Hermes Agent](https://hermes-agent.nousresearch.com) users can drive tablewatch from chat: "watch Carbone
for 2 on Feb 14, 6 to 9pm", "what is it watching?", "is the bot still checking?". Install the skill:

```bash
hermes skills install sufyan-motala/tablewatch/skills/tablewatch
```

Then tell Hermes where your tablewatch folder is. The skill edits `config.yaml`, validates it with
`tablewatch check`, restarts the server and reads `/status` and the logs. It works only when Hermes runs
on the same machine as the server (the server listens on localhost), and you still do the one-time
sign-in at <http://localhost:6080>. The skill never switches to `book` mode unless you ask for it in
that conversation, and keeps the pacing limits. Its rules are in [skills/tablewatch/SKILL.md](skills/tablewatch/SKILL.md).

## What it does when things go wrong

### Signed out

In `rehearse` and `book` mode, every restaurant page is checked for a visible "Sign in" button. If it's
there, the bot pauses (red bar, "Sign in to …!" alert) until you sign in in the bot tab, then carries on
within about 10 seconds. `alert` mode doesn't need a login.

### Broken pages

On an "Access Denied" or bot-challenge page, a site error page, a page still blank after 15 s, or the
site's busy page twice in a row (the first one only backs off 5 min), the bot clears the **last hour** of browsing data and waits **2, 5, 15,
then every 30 min** while pages stay broken (one good page resets that). If resets keep failing, the
site is probably objecting to the pace: raise `poll_interval_seconds` / `page_gap_seconds`. Clearing
cookies can sign you out, which the signed-out check then reports. Pressing Start ends the wait early: a
tab that goes quiet after that is reported after the usual 10 minutes, not 10 minutes after the wait
would have ended.

If the times box keeps showing up with no slots readable in it (twice in a row for the same date), the
site has probably changed its markup: you get a "can't read slots!" alert (at most every 6 hours) naming
the adapter in `extension/sites/` to fix, and the logs have the box's markup. A fully booked day (no times
box at all, or one with only disabled times or a "Notify me" button) never alerts.

### Auto-recovery

If the bot tab goes quiet for 10 minutes without Stop (hung, closed, computer asleep), the extension
clears the last hour of browsing data (cookies and site data, cache, downloads, autofill; history,
settings and Google sign-in are kept) and reloads the tab, or opens a new window. It then waits at least
30 minutes before doing that again. A half-done booking is dropped; the next round finds the slot again if
it's still open. If the whole browser restarts while watching, the bot resumes within seconds.

The tab is silent while it waits, so with pauses over 5 minutes (`poll_interval_seconds` + `jitter_seconds`,
`page_gap_seconds` or `retry_seconds`) "quiet" means the longest pause plus 5 minutes instead of 10.

## Release-time booking

Many restaurants open new dates at a fixed time ("Bookings open 60 days in advance at 9:00 a.m."):

```yaml
    release:
      days_ahead: 60     # at 09:00 today, the date 60 days from today opens
      at: "09:00"        # restaurant-local time
      retry_seconds: 30  # retry every 30 s (>= 20)...
      for_minutes: 5     # ...for 5 minutes
```

5 minutes before `at`, regular checks pause (a round still running stops there). At `at` + 2 s (`delay_seconds`, default 2, at most 3600) the bot loads the new date and books the best
slot; if nothing shows yet it retries every `retry_seconds` (default 30, minimum 20) until `for_minutes`
(default 5, 1–30) is up (about 10 page loads at the defaults, with a 2–4 s gap between pages), then goes
back to regular checks. A target can have only `release`, or also dates to catch
cancellations. The server logs the next window at startup.

To check `days_ahead`: before the release, the furthest bookable date should be `days_ahead - 1` days
out. If it's already `days_ahead` out, use `days_ahead + 1`. A saved card on your account helps: release
tables at popular restaurants usually need one. In your own Chrome, keep the bot window visible (hidden
tabs can run a minute late); the Docker browser is never throttled.

## Troubleshooting

| You see                                                  | Likely cause / fix                                                                         |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| localhost:6080 doesn't load                              | `docker compose ps`, `docker compose logs browser`. Port in use? Change the left side of `127.0.0.1:6080:6080` |
| The noVNC page loads but can't connect                   | Open it as `http://localhost:<port>` or `http://127.0.0.1:<port>`: any other address is refused, because the port has no password |
| No tablewatch bar on the page                            | Extension not loaded, the tab was open before it was, or the site's domain isn't in `extension/manifest.json` |
| `tablewatch extension unavailable ... reload this tab`   | The extension was reloaded after the page opened: reload the tab, press Start              |
| `can't reach http://127.0.0.1:8765`                      | The server isn't running (`docker compose ps`)                                             |
| `can't write to /data` and the server exits              | `./data` isn't owned by the server's user: set `TABLEWATCH_UID`/`TABLEWATCH_GID` in `.env` (Quick start step 1) |
| `no time slots on page` on a normal-looking page         | Fully booked, or the site changed its markup: fix its adapter in `extension/sites/`        |
| `0 slots shown` but the page shows times                 | Slot markup changed; the log line includes the markup                                      |
| `seating options [...] -> none acceptable`               | Add the offered seating to the target's `seating`                                          |
| `WRONG RESTAURANT? ...`                                  | It opened another restaurant's slot (a "you may also like" card) and skipped it without booking |
| `WRONG DAY OR TIME? ...`                                 | The booking form's URL gave another day or time than the slot it picked; skipped without booking      |
| `confirm button MISSING`                                 | Slot taken while loading, or the site changed its booking form                             |
| `NOT SIGNED IN` but you are                              | Something on the page reads "Sign in"; adjust the adapter's sign-in check                  |
| `script error ...` with a stack trace                    | A bug in the extension; the tab retries after 1 min                                        |
| Recovery didn't happen                                   | The worker's console: `chrome://extensions` → Developer mode → tablewatch → **service worker** |

- `LOG_LEVEL=DEBUG docker compose up -d` also logs every HTTP request.
- `curl -s -H 'X-Tablewatch: 1' 127.0.0.1:8765/status`: mode, bookings, last browser activity, and
  `target_activity` (below).
  - `target_activity.<target>.last_poll`: UTC time of that target's last `check` that read a real page
    (`null` since the server started: it isn't saved across restarts). Stale for one target while
    `browser_last_seen_seconds_ago` is small means the round skips it: it's booked, or in the quiet
    minutes before a release.
  - `target_activity.<target>.last_error`: `{at, message}` for the last `reset` (broken page, with its
    reason) or `failed` (booking failed) event, or `null`. It's cleared by that target's next
    successful poll, so a non-null value means the latest thing that happened to it was an error.
    Messages have URLs removed and are cut at 200 chars; the full text is in the logs. Script errors
    (`script error ...`) carry no target, so they appear only in `last_event` and the logs.
  - Only targets in your config appear; events naming other targets are ignored. `targets` is still
    the plain list of names.
- `docker compose run --rm server tablewatch check`: is `config.yaml` valid, and what will it watch?
  Run it after every edit, before `docker compose restart server`.
- `docker compose run --rm server tablewatch plan`: the current round of checks.

## Development

```bash
uv sync                  # Python 3.12+, creates .venv from uv.lock
uv run pytest -q
uv run tablewatch check --config config.yaml --data-dir data   # validate + summarise, no network
uv run tablewatch plan --config config.yaml --data-dir data
uv run tablewatch serve --config config.yaml --data-dir data   # the server without Docker (127.0.0.1:8765)
```

The extension JS has `node --test` suites under `extension/test/` (`npm ci` there first), including a
localhost end-to-end run of find → alert → rehearse against a fake site: see
[docs/e2e-local-harness.md](docs/e2e-local-harness.md).

| Path                    | What                                                                          |
| ----------------------- | ----------------------------------------------------------------------------- |
| `src/tablewatch/`       | the server: config, plan, events → logs/alerts, ledger, HTTP                  |
| `src/tablewatch/sites.py` | server side of each site: URL → site, restaurant page links                 |
| `extension/content.js`  | the site-neutral bot: rotation, timers, broken pages, sign-in pauses          |
| `extension/sites/*.js`  | one adapter per booking site: reading slots, the booking flow                 |
| `extension/lib.js`      | adapter registry, the adapter interface, shared helpers                       |
| `extension/background.js` | bot-tab tracking, server relay, recovery, resume after restarts             |
| `browser/`              | the Docker browser: Xvfb + openbox + x11vnc + noVNC + Chromium               |

`extension/` is mounted into the Docker browser: `docker compose restart browser` loads your changes.
Contributions welcome, especially new sites: [docs/adding-a-site.md](docs/adding-a-site.md).

## Credits and license

The in-browser approach is adapted from [Nohren/Open-Table-Bot](https://github.com/Nohren/Open-Table-Bot)
(ISC). tablewatch is MIT licensed, see [LICENSE](LICENSE).
