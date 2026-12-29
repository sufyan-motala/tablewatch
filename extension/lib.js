// tablewatch: the site-adapter registry and helpers shared by sites/*.js and content.js.
// manifest.json loads lib.js, then the site's adapter, then content.js, into one shared scope.
//
// A site adapter teaches the generic bot (content.js) one booking site:
//
//   TW.register({
//     name: "opentable",               // same as the site's entry in src/tablewatch/sites.py
//     label: "OpenTable",              // for people
//     home: "https://www.opentable.com",  // a page the bot can resume from
//     matches(loc)      -> bool        // pages this adapter handles (list them in manifest.json too)
//     isBusyPage(loc)   -> bool        // optional: the site's "too busy, try later" page
//     readSlots(check)  -> { found, slots: [{ when: "YYYY-MM-DDTHH:MM", href, el }], boxes?, html? }
//                                      // one look at the restaurant page; content.js polls it
//     signedOut()       -> bool        // shows "Sign in": the bot pauses (rehearse/book mode)
//     restaurantNames() -> [string]    // on the restaurant page, to check the booking page later
//     openSlot(slot, bot)              // start booking: navigate to slot.href or click slot.el
//     routeBooking(bot)                // each page load (or view change) while bot.pending is set
//   });
//
// `bot` is what content.js gives booking flows (see `const bot` there). docs/adding-a-site.md has more.

const TW = {
  sites: [],
  register(site) { TW.sites.push(site); },
  siteFor(loc) { return TW.sites.find((s) => s.matches(loc)) || null; },

  log: (...a) => console.log("[tablewatch]", ...a),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  // Poll `fn` every 400 ms until it returns something truthy; null after `ms`.
  async waitFor(fn, ms) {
    const end = Date.now() + ms;
    while (Date.now() < end) { const v = fn(); if (v) return v; await TW.sleep(400); }
    return null;
  },
  // The confirmation page of the pending booking `p`, if an adapter saw one by its URL (`p.byUrl`: { at, href }) and no
  // refusal since (`refused: true`); else null. It outlives its page: whatever loads next, the table is booked.
  confirmedLink: (p) => (p.byUrl && !p.byUrl.refused ? p.byUrl.href : null),
  mins(hhmm) { const [h, m] = hhmm.split(":").map(Number); return h * 60 + m; },
  // A time in text: "7:30 PM", "7:30 p.m.", or 24h "19:30" / "19 h 30" -> "YYYY-MM-DDTHH:MM" on `date`.
  parseTime(text, date) {
    let m = text.match(/(\d{1,2}):(\d{2})\s*([ap])\.?\s*m\b\.?/i);
    let h;
    if (m) h = (parseInt(m[1], 10) % 12) + (m[3].toLowerCase() === "p" ? 12 : 0);
    else if ((m = text.match(/\b([01]?\d|2[0-3])\s*(?::|h)\s*(\d{2})\b/i))) h = parseInt(m[1], 10);
    else return null;
    return `${date}T${String(h).padStart(2, "0")}:${m[2]}`;
  },
  // Slots worth acting on: on `c.date`, not before `notBefore` ("YYYY-MM-DDTHH:MM"), inside the
  // check's earliest..latest, closest to `c.preferred` first (stable for ties).
  filterSlots(slots, c, notBefore) {
    const at = (s) => TW.mins(s.when.slice(11));
    return slots
      .filter((s) => s.when.slice(0, 10) === c.date && s.when >= notBefore &&
                     at(s) >= TW.mins(c.earliest) && at(s) <= TW.mins(c.latest))
      .sort((a, b) => Math.abs(at(a) - TW.mins(c.preferred)) - Math.abs(at(b) - TW.mins(c.preferred)));
  },
  // `slots` with the ones already tried last, longest ago first. `tried`: { when: { at: epoch ms } }.
  triedLast(slots, tried = {}) {
    const at = (s) => (tried[s.when] || { at: 0 }).at;
    return [...slots].sort((a, b) => at(a) - at(b));  // stable: untried slots keep their order
  },
  // `checks` with the dates where a slot failed last, longest ago first. `failedDates`: { target: { date: epoch ms } }.
  failedLast(checks, failedDates = {}) {
    const at = (c) => (failedDates[c.target] || {})[c.date] || 0;
    return [...checks].sort((a, b) => at(a) - at(b));  // stable: the others keep their order
  },
  // For comparing names: lowercase ASCII words (accents dropped, so "Rôtisserie" -> "rotisserie").
  norm: (x) => (x || "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim(),
  isDisabled: (el) => el.disabled || el.getAttribute("aria-disabled") === "true",
  visible: (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length),
  // Add `ev` to the unsent-event queue `list` and trim it to `max`: drop the oldest non-"booked" events
  // first (a lost "booked" could allow a double booking); only if all are "booked" drop the oldest.
  // Returns a new array.
  capUnsent(list, ev, max = 50) {
    const out = [...list, ev];
    while (out.length > max) {
      const i = out.findIndex((e) => e.type !== "booked");
      out.splice(i === -1 ? 0 : i, 1);
    }
    return out;
  },
  // Plan checks minus targets with a "booked" event still in the unsent queue (the server would
  // replan them until it gets the event: a double booking in book mode).
  withoutBooked(checks, unsent) {
    const booked = new Set((unsent || []).filter((e) => e.type === "booked").map((e) => e.target));
    return checks.filter((c) => !booked.has(c.target));
  },
  inBar: (el) => !!el.closest("#tablewatch-bar"),  // the bot's own bar, not the site's UI
};

// Does a page heading name the same restaurant as `name`? Fails closed: after normalising (accents and
// punctuation dropped, apostrophes removed, "&" -> "and", a leading "the" dropped) the whole-word tokens
// must be EQUAL. No prefix/substring matching, so "Casa Bella" never matches "Casa Bella Nova" or
// "Casa Nova" and "Bar" never matches "Barolo". Variants (city suffix, ...) come from the caller
// offering several candidate names; see TW.stripSuffix.
TW.nameTokens = (x) => {
  const t = TW.norm(String(x || "").replace(/['\u2019`\u2018]/g, "").replace(/&/g, " and ")).split(" ").filter(Boolean);
  if (t[0] === "the") t.shift();
  return t;
};
TW.nameMatches = (heading, name) => {
  const a = TW.nameTokens(heading), b = TW.nameTokens(name);
  return a.join(" ").length >= 3 && a.join(" ") === b.join(" ");
};
// `name` without a trailing `suffix` (e.g. the city from the page title): "casa bella toronto" - "Toronto"
// -> "casa bella". null if it doesn't end with it or nothing would be left.
TW.stripSuffix = (name, suffix) => {
  const n = TW.nameTokens(name), s = TW.nameTokens(suffix);
  if (!s.length || n.length <= s.length || !s.every((w, i) => w === n[n.length - s.length + i])) return null;
  return n.slice(0, n.length - s.length).join(" ");
};

// Flush the unsent-event queue in order. `ctx`: { queue() -> array (live; may be replaced between calls),
// send(ev) -> Promise<{ok, status?}> (never rejects), save(), warn? }. Only 400/413 (malformed/too big: no
// retry will fix it) count as poison; anything else that fails (network, 5xx, 403 auth/config, 404, 408,
// 429...) keeps the event and stops, to retry next flush. A poison event is dropped with a warning (else
// it would block everything behind it), except "booked": that one stays queued (it keeps the withoutBooked
// guard against a double booking) and is skipped for the rest of this flush, loudly. So is a "booked" the
// server couldn't save (507: disk full, ...), until it can. Only one flush runs
// at a time: a concurrent call joins the running one, which re-reads the queue each step, so it also
// sends anything queued meanwhile.
TW.POISON_STATUS = new Set([400, 413]);
TW.UNSAVED_STATUS = 507;
TW.flushQueue = function (ctx) {
  if (ctx.flushing) return ctx.flushing;
  // Without a send to wait for, `finally` below would run before `ctx.flushing` is assigned, leaving it set
  // for good: no later flush on this page would send anything.
  if (!ctx.queue().length) return Promise.resolve();
  const warn = ctx.warn || console.warn;
  ctx.flushing = (async () => {
    const held = new Set();  // poison "booked" events kept but skipped this flush
    try {
      for (;;) {
        const ev = ctx.queue().find((e) => !held.has(e));
        if (!ev) return;
        const r = await ctx.send(ev);
        const unsaved = ev.type === "booked" && r.status === TW.UNSAVED_STATUS;
        if (!r.ok && !unsaved && !TW.POISON_STATUS.has(r.status)) return;
        if (!r.ok && ev.type === "booked") {
          warn(`server rejected a "booked" event (HTTP ${r.status}); keeping it queued:`, ev);
          held.add(ev);
          continue;
        }
        if (!r.ok) warn(`dropping event rejected by server (HTTP ${r.status}):`, ev);
        const q = ctx.queue();  // re-read: the queue may have been replaced (capUnsent) during the send
        const i = q.indexOf(ev);
        if (i >= 0) q.splice(i, 1);
        await ctx.save();
      }
    } finally { ctx.flushing = null; }
  })();
  return ctx.flushing;
};

// Lets `node --test` load this file; in the browser `module` is undefined.
if (typeof module !== "undefined") module.exports = TW;