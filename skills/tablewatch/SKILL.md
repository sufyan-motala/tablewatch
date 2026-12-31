---
name: tablewatch
description: Use when watching restaurant tables with tablewatch. Never books unasked.
version: 1.0.0
license: MIT
platforms: [linux, macos]
metadata:
  hermes:
    tags: [restaurants, reservations, opentable, tablewatch, valentines]
    category: productivity
---

# tablewatch

[tablewatch](https://github.com/sufyan-motala/tablewatch) watches booking sites (OpenTable for now) for
open tables and alerts you or books one. This skill lets you run it from chat: add and remove
restaurants, check what it is doing, and read its logs. It does not replace the browser: tablewatch
runs as an extension in a signed-in Chromium that the user logs in to once.

## Find the install

Run everything from the tablewatch checkout (the folder with `docker-compose.yml` and `config.yaml`).
If you don't know where it is, ask the user once, or look: `find ~ -maxdepth 3 -name docker-compose.yml
-path '*tablewatch*'`. If there is no `config.yaml`, `cp config.example.yaml config.yaml` first.

## Safety rules (never break these)

1. **Never set `mode: book`** (in `config.yaml` or `TABLEWATCH_MODE` in `.env`) unless the user has just
   asked for it in this conversation. Booking is real and can charge a card or fee. Default to `rehearse`;
   `alert` is the safest. When the user asks for `book`, name the restaurants and dates it will book
   and get a clear yes first.
2. Never press a booking button yourself, and never open the booking site in your own browser.
3. Don't lower pacing: `poll_interval_seconds` stays >= 30, `retry_seconds` >= 20, and don't shrink
   `page_gap_seconds`. Faster checking gets the user's account blocked.
4. Don't print `.env` values, ntfy tokens or webhook URLs back into chat.
5. Only watch restaurants for the user's own reservations.
6. Don't weaken the OpenTable charge guard (`chargeNotice()` in `extension/sites/opentable.js`): in `book` mode it
   refuses to press Complete when the form mentions a deposit, prepayment, tickets, a charge or a total (English
   or French), or shows a card form next to an unexplained amount, and sends the link instead. Card holds,
   no-show / late-cancellation fees and "not charged today" / "no deposit required" don't stop it. It matches
   text and can miss unusual wording, so don't promise the user that `book` can never charge them.

## Check status

The server listens on `127.0.0.1:8765`. Every request but `/health` needs the header `X-Tablewatch: 1`:

```bash
curl -s -H 'X-Tablewatch: 1' http://127.0.0.1:8765/status
docker compose logs --tail 50 server
```

`/status` returns `mode`, `targets`, `booked` (the ledger), `browser_last_seen_seconds_ago`, `stale`
and `stopped`. Report it in plain words:

- `stale: true` (quiet for more than `stale_after_seconds`, without Stop or a back-off): the bot tab has stopped checking. Check
  `docker compose ps`; the user may need to press **Start watching in this tab** at
  <http://localhost:6080>.
- `stopped: true`: the user pressed Stop. Don't restart it for them.
- A "Sign in" alert or log line (signed out, or the site asked to sign in before the booking form): they must log in to the booking site in the browser at :6080.
- `booked` lists targets already booked; those are no longer watched. An entry with `also` (further slots reported booked for that target) means they may hold more than one table: tell them to check and cancel the extras. An entry with `unverified: true` may not
  be a real booking (its alert says "Check your reservations"): don't tell the user they have a table. They must
  check; if there is none, delete the entry from `data/booked.json` and restart (ask first).
- A "Check your reservations" alert for a target not listed in `booked`: the booking button was pressed but the outcome is unknown. They must
  check their reservations or email before booking by hand; if it's booked, remove the target now (the
  alert says from when it may be watched again). An alert that starts with "Delayed" was sent late: go by the time in it.
  If it says a booking for the target was also reported (the target is then in `booked`), they may have two tables: they must check, and cancel one if so.
- A "Book … manually!" alert: a slot is open but tablewatch couldn't book it (the button was not pressed).
  The user can book it from the link. In `book` mode nothing is booked for that target, on any date, for an
  hour after the alert (a slot that opens meanwhile gets an "Opening" alert only); then tablewatch goes on with its other slots. If the user books by hand, remove the target
  within that hour, or it may book a second table.
- A "can't read slots!" alert means the site's markup changed and the adapter in `extension/sites/` needs a
  code fix; config edits won't help. Tell the user. A "Booked …!" alert saying it couldn't save
  `booked.json` means the data directory isn't writable: tell the user to fix it right away.

`curl` only works if Hermes runs on the same machine as the server (it binds to localhost). If it
doesn't, say so and ask the user to run the commands, or to use `docker compose logs` over SSH.

## Add or change a target

1. Get what you need from the user: restaurant (its OpenTable page URL, up to but not including the
   `?`), party size, which dates, and the earliest/latest time. Ask only for what's missing.
2. Edit `config.yaml` under `targets:` following `config.example.yaml`. Dates are one of:
   `next_days` (rolling window, good for cancellations), `dates`, or `date_range`
   (+ optional `weekdays`). The `url` must start with `https://`. Times are restaurant-local; `preferred` must sit inside the window.
   Unknown keys, and a key given twice in the same block, are refused, so keep notes in `#` comments.
3. For restaurants that release new dates at a fixed time ("opens 60 days ahead at 9:00 a.m."), add a
   `release:` block (`days_ahead`, `at`, `retry_seconds`, `for_minutes`, optional `delay_seconds`:
   default 2, at most 3600). See the README section
   "Release-time booking" for how to check `days_ahead`.
4. Validate after every edit: `docker compose run --rm server tablewatch check` (or `uv run tablewatch
   check --config config.yaml --data-dir data` from the checkout). It exits 1 with a readable error
   for an invalid config; otherwise it prints the mode, each target's upcoming dates and next release
   window, what's already booked, and WARNINGS (dates all in the past, everything booked, no alerts,
   `book` mode). Fix and re-run until it's clean, and mention any warning you leave in place. It never
   touches the network or the ledger, and hides secrets, so its output is safe to show the user.
   `tablewatch plan` prints the raw JSON of the current round if you need more.
5. Apply: `docker compose restart server`. The config is read only at startup and mounted read-only in
   the container, so a restart is required.
6. Tell the user what changed and the current mode. If they have never run a rehearsal on that site,
   suggest one before `book`.

To remove a target, delete its entry and restart. To book a target again after it was booked, delete
its entry from `data/booked.json` and restart (ask first; that re-arms real booking in `book` mode).

## Valentine's Day and other release-day bookings

Popular restaurants open Valentine's Day dates 30 to 60 days ahead, usually at a fixed time. The best
setup is a `release:` block for the restaurant plus `dates: [YYYY-02-14]` (or a `date_range` around it),
a window like `earliest: "18:00"` / `latest: "21:00"`, and `mode: rehearse` until a rehearsal has shown
`REHEARSAL OK`. A saved card on the user's booking account helps. Phone alerts via ntfy or a webhook
matter more than anything else here: ask whether `ntfy_topic` or `webhook_url` is set, and if not, walk
them through README "Notifications" (`docker compose exec server tablewatch notify-test --all`).

## Reporting back

Keep it short: what is being watched (restaurant, dates, window), the mode, whether the bot is
currently checking, and the single next step the user needs to do (sign in, press Start, set up alerts).
