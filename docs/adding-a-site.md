# Adding a booking site

A site is two small pieces: a **server entry** (which URLs are this site, and how to link to a
restaurant page for a party size and date/time) and an **extension adapter** (how to read a restaurant
page's time slots and walk through the booking). Everything else is shared: the plan, rotation and
timing, back-off on blocks, the signed-out pause, recovery, alerts and the bookings ledger.

`extension/sites/opentable.js` is the reference adapter.

## 1. Server: `src/tablewatch/sites.py`

```python
def _example_url(url: str, party_size: int, when: str) -> str:
    # when: "YYYY-MM-DDTHH:MM", or "" for just the restaurant page
    q = {"seats": party_size, **({"date": when[:10]} if when else {})}
    return f"{url}?{urlencode(q)}"

SITES = [
    # Anchor both ends so lookalikes such as "example.com.evil.example" don't match.
    Site("opentable", "OpenTable",
         re.compile(r"^(?:[a-z0-9-]+\.)*opentable\.(?:com|ca|co\.uk|com\.au|ie|de|nl|es|it|jp|com\.mx|hk|sg|ae)$"),
         _opentable_url),
    Site("example", "Example", re.compile(r"^(?:[a-z0-9-]+\.)*example\.com$"), _example_url),
]
```

The URL should open the restaurant's page already showing that date (and ideally time and party size),
so the extension can read the slots without filling in a form. Add a test to `tests/test_server.py`.

## 2. Extension: `extension/sites/<name>.js`

```js
(() => {
  TW.register({
    name: "example",                     // same as in sites.py
    label: "Example",
    home: "https://www.example.com",     // a page the bot can resume from
    matches: (loc) => /^(?:[a-z0-9-]+\.)*example\.com$/.test(loc.hostname),
    isBusyPage: (loc) => false,          // optional: the site's "too busy" page

    // One look at the restaurant page for check.date. content.js calls it every 400 ms until slots
    // appear (or 15 s pass), then filters them by the target's window and picks the best.
    readSlots(check) {
      const box = document.querySelector(".time-slots");
      const slots = box ? [...box.querySelectorAll("button")]
        .filter((el) => !TW.isDisabled(el))
        .map((el) => ({ when: TW.parseTime(el.innerText, check.date), el, href: el.href || null }))
        .filter((s) => s.when) : [];
      // html: only when the box shows nothing readable; the server alerts on it as markup drift, so leave it
      // out for the site's own "fully booked" look (e.g. only disabled times).
      return { found: !!box, slots, html: box && !slots.length ? box.outerHTML.slice(0, 3000) : undefined };
    },

    signedOut: () => !!document.querySelector("a[href*='login']"),  // a visible "Sign in"
    restaurantNames: () => [TW.norm((document.querySelector("h1") || {}).innerText)],

    // Start booking: go to the slot's link, or click it.
    openSlot(slot, bot) { return slot.href ? bot.go(slot.href) : slot.el.click(); },

    // Called on each page load while a booking is pending (and by you, via bot.route(), after an
    // in-page view change). Work out which step this page is, and do it.
    async routeBooking(bot) {
      const p = bot.pending;
      if (location.pathname === "/checkout") {
        if (p.clicked) return bot.failed("still on the checkout after confirming");
        const button = await TW.waitFor(() => document.querySelector("button.confirm"), 20000);
        if (!button) return bot.failed("checkout didn't load");
        await bot.event({ type: "booking_page", target: p.target, slot: p.slot, button: true });
        if (bot.mode === "rehearse") return bot.rehearsed();
        if (!(await bot.confirming())) return;  // records the click: never confirm twice
        button.click();
        return;                        // the confirmation page load calls routeBooking again
      }
      if (location.pathname.startsWith("/confirmation")) return bot.booked(location.href);
      return bot.failed(`unexpected page ${location.pathname}`);
    },
  });
})();
```

Then add the site to `extension/manifest.json`, as its own content-script entry:

```json
{ "matches": ["https://www.example.com/*"], "js": ["lib.js", "sites/example.js", "content.js"], "run_at": "document_end" }
```

### The `bot` toolkit

| | |
|---|---|
| `bot.pending` | the slot being booked: `{ target, slot, href, restaurants, clicked, ... }`. Add your own fields, then `bot.save()` |
| `bot.mode` | `"rehearse"` or `"book"` (`alert` never gets this far) |
| `bot.check` | the current check: `{ target, site, date, url, party_size, earliest, latest, preferred, seating }` |
| `bot.active` | false once the user pressed Stop or moved the bot to another tab: don't click anything then |
| `bot.confirming()` | await it right before pressing the final booking button; `false`: don't press it. After `true`, `bot.booked`/`bot.failed` still report if the user presses Stop |
| `bot.unconfirm()` | `bot.confirming()` returned true but you did **not** press the button (the form changed meanwhile): await it, then `bot.failed` |
| `bot.event(ev)` | log to the server (`booking_page`, `seating`, `warn` and `log` events are understood) |
| `bot.save()` / `bot.go(url)` | persist state / save and navigate |
| `bot.ui(text, color)` | the status bar |
| `bot.route()` | handle the current page again, e.g. after a single-page-app view change |
| `bot.brokenPage(full)` / `bot.handleBroken(reason)` | detect / handle a block or error page |
| `bot.failed(message)` | give up on this slot: before `bot.confirming()` the user gets a "Book … manually!" alert with the link; after it, "Check your reservations" and the target is held. Before the click, `book` mode then books nothing for that target, on any date, for an hour (the user may be booking by hand), and the slot goes behind the date's other acceptable ones |
| `bot.skip()` | drop the slot quietly (e.g. the booking page is for a different restaurant); it goes behind the date's other acceptable ones for up to an hour |
| `bot.signIn()` | the site wants a sign-in before the booking form: pause until the user signed in, then look again. Asked again within 24 hours, it's `bot.failed()` |
| `bot.rehearsed()` | rehearse mode reached the final button |
| `bot.booked(href)` | the site confirmed it: recorded, the target stops being watched. Set `bot.pending.unverified` first if the sign could be something else: still recorded, but the user is told to check |

## Rules every adapter must keep

- **Never confirm twice.** Call `bot.confirming()` right *before* clicking the final button (it sets
  `pending.clicked` and stores it; click only if it returns true), and treat landing on the form again with `clicked` set as a failure.
- **Unclear is not failed.** After the click, `bot.failed` doesn't tell the user to book: the target is held for
  the rest of the hour and they're asked to check their reservations.
- **A refusal is not a confirmation, and hides none.** "You already have a reservation confirmed at this time" holds the
  words of one: don't count that sentence (`RE_REFUSED` in `opentable.js`). But no other line may overrule a separate
  confirmation: a real booking called unclear is watched again after the hour and can be booked twice. A refusal can render
  after the URL changed, so a confirmation URL without the text counts only after a short hold (`URL_HOLD_MS`).
  Keep it in `pending.byUrl` (`{ at, href }`, plus `refused: true` once a refusal shows) and save: if the page is lost or
  replaced meanwhile, the booking is still reported as booked.
- **In `rehearse` mode, stop before the final button** (`bot.rehearsed()`).
- **Make sure it's the right restaurant** before confirming (`restaurantNames()` vs the booking page),
  so a "you may also like" slot is never booked. When in doubt, `bot.skip()`.
- **Make sure it's the right day and time** too, where the booking page's URL gives them: a slot read from its text alone
  got the date that was asked for, not the one the page showed.
- **Only tick boxes the booking requires** (terms, cancellation policy), never marketing opt-ins.
- **Fail loudly.** Anything unexpected → `bot.failed(...)` with a message saying what was seen; before the click
  the user gets the link and can book by hand.
- **Don't auto-book a form that charges now.** In `book` mode, read the form right before the final click (again after
  `bot.confirming()`, which takes a moment) and `bot.failed(...)` if it mentions a deposit, prepayment, tickets or a charge (see `chargeNotice()` in
  `opentable.js`). Reassurance ("no deposit required") only cancels itself, never the rest of its sentence.
  Skip only the site's own top-level header and footer; one inside a dialog or the form can hold the total.
  A card form alone, or a fee only for no-shows / late cancellations, is a normal hold and must still book.
- **Don't add speed.** Pace is set centrally (`poll_interval_seconds` ≥ 30); don't add extra page loads
  or retries.

## Testing a new site

1. `uv run pytest -q`, and `node --check` on your JS files.
2. Use a target with plenty of availability. Run `alert` mode first (`TABLEWATCH_MODE=alert docker compose
   up -d --build`): check the `N slots shown [...]` log lines match the page.
3. Then `rehearse`: you should get `REHEARSAL OK`. Only then try `book`, with a booking you're happy to
   keep or cancel.
