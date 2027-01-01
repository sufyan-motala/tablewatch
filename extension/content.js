// tablewatch extension, page side: the site-neutral bot. Runs on every page of a supported site, but
// only acts in the bot tab (where you pressed Start; background.js remembers which one). Each site's
// specifics live in its adapter (sites/*.js, interface in lib.js).
//
// Every step is reported to the tablewatch server -> `docker compose logs -f server`.

(async function () {
  "use strict";

  const VERSION = chrome.runtime.getManifest().version;
  const site = TW.siteFor(location);
  const BUSY_BACKOFF_MS = 5 * 60 * 1000;
  const SLOTS_WAIT_MS = 15000;
  // After a broken page: clear the last hour of browsing data, then wait this long before retrying.
  // Each further broken page in a row (no good page in between) waits longer.
  const RESET_BACKOFF_MIN = [2, 5, 15, 30];
  const LOGIN_POLL_MS = 10000;
  // Keeps the server from thinking the tab died. By the clock, not by counting polls: Chrome slows a
  // background tab's timers to one a minute.
  const LOGIN_REMINDER_MS = 5 * 60 * 1000;
  const SIGN_IN_AGAIN_MS = 24 * 60 * 60 * 1000;  // see bot.signIn()
  const log = TW.log;
  const onBusyPage = () => !!(site && site.isBusyPage && site.isBusyPage(location));

  // ---------------------------------------------------------------- background
  async function send(msg) {
    try {
      return await chrome.runtime.sendMessage(msg);
    } catch (e) {
      // Happens after the extension is reloaded: this page still runs the old copy.
      throw new Error(`tablewatch extension unavailable (${e.message}) - reload this tab`);
    }
  }
  async function api(path, body) {  // POST if there's a body
    const r = await send({ op: "api", path, body });
    if (!r.ok) throw new Error(r.error);
    return r.data;
  }
  // Resolves true if the server got the event, false if not (already logged).
  // Nothing is reported once this tab stopped being the bot: a check still in flight at Stop would otherwise
  // report after "stopped", and the server would take the tab for running again ("stopped checking" alert).
  function event(ev) { return isBot ? eventResult(ev).then((r) => r.ok) : Promise.resolve(false); }
  // Like event() but resolves { ok, status? } (status: the server's HTTP code, when it answered).
  async function eventResult(ev) {
    log(ev.type, ev);
    const r = await send({ op: "api", path: "/event", body: { url: location.href, ...ev } }).catch((e) => ({ ok: false, error: e.message }));
    if (!r.ok) log("event failed:", r.error);
    return r;
  }
  // Events that must not be lost (booked: the server ledger stops a double booking; failed: triggers
  // the manual-book alert). Saved in st.unsent before sending, removed only once the server has them.
  // The server ignores a repeated "booked" for a booked target, so resending is safe.
  const MAX_UNSENT = 50;
  // A "failed" is only sent this way if the final button was never pressed (unclearClick has the others).
  // False: this tab isn't the bot any more (Stop, or Start in another tab), so there's no rotation to
  // keep the event in: background.js takes it over.
  async function reliableEvent(ev) {
    if (isBot) {
      const mine = st;
      st.unsent = TW.capUnsent(st.unsent || [], ev, MAX_UNSENT);  // bounded if the server stays down
      const r = await save();
      if (!isBot && starting) await starting.catch(() => {});  // Start pressed, not answered yet
      const restarted = isBot && st !== mine;  // Stop and Start during the save: `ev` is in the old queue
      // The new rotation reports a "failed": it retries until the server has it, background.js tries once.
      // A "booked" goes to background.js, which also releases the click.
      if (restarted && ev.type === "failed") return reliableEvent(ev);
      if (!restarted && (!r || r.bot) && isBot) {  // Stop may have been pressed during the save
        await flushUnsent();
        return true;
      }
      if (isBot && !restarted) disarm("idle (the bot moved to another tab)");
    }
    log(ev.type, ev);
    const r = await send({ op: "settle", clicked: ev.type !== "failed", ev: { url: location.href, ...ev } });
    // background.js couldn't store it (disk full, ...): straight to the server, the last place that can keep it.
    if (!r.ok) {
      log("settle failed:", r.error);
      await eventResult({ ...ev, late: true });
    }
    return false;
  }
  // A failed send keeps the event for the next flush; only a 400/413 (no retry will fix it) drops it,
  // else it would block everything behind it ("booked" is never dropped). One flush at a time (TW.flushQueue).
  const outbox = { queue: () => (st.unsent = st.unsent || []), send: eventResult, save: () => save(),
                   warn: (...a) => console.warn("[tablewatch]", ...a) };
  const flushUnsent = () => TW.flushQueue(outbox);

  // ---------------------------------------------------------------- state
  // `st` is the rotation state of the bot tab, kept by background.js across page loads.
  let isBot = false;
  let starting = null;  // the Start in progress: resolves once isBot and st are the new rotation's
  let st = {};
  try {
    const r = await send({ op: "load" });
    isBot = r.bot;
    // r.pending: this tab clicked the final button and was stopped before the outcome showed.
    st = r.pending ? { pending: r.pending } : r.st || {};
  } catch (e) { log(e.message); }
  // Stopped while a click's outcome is awaited: background.js keeps what the adapter noted on `pending`.
  const save = () => (isBot || awaiting() ? send({ op: "save", st }).catch((e) => log(e.message)) : Promise.resolve());
  if (isBot && site && !onBusyPage() && st.origin !== location.origin) { st.origin = location.origin; save(); }
  const resumeUrl = () => `${st.origin || site.home}/?tablewatch=resume`;
  // Save state before leaving the page; never navigate once this tab stopped being the bot.
  async function go(url) {
    if (!isBot) return;
    const mine = st;
    await save();
    if (isBot && st === mine) location.assign(url);
  }

  // ---------------------------------------------------------------- ui
  const bar = document.createElement("div");
  bar.id = "tablewatch-bar";
  bar.style.cssText = "position:sticky;top:0;z-index:2147483647;padding:6px 12px;font:600 14px system-ui;" +
    "display:flex;gap:12px;align-items:center;justify-content:center;color:#111";
  const label = document.createElement("span");
  const btn = document.createElement("button");
  btn.style.cssText = "font:600 13px system-ui;padding:2px 10px;cursor:pointer";
  bar.append(label, btn);
  const armed = () => isBot && st.armed;
  function ui(text, color) {
    const mode = armed() && st.plan ? ` [${st.plan.mode}]` : "";
    label.textContent = `🤖 tablewatch${mode}: ${text}`;
    bar.style.background = color || (armed() ? "#7CFC00" : "#ddd");
    btn.textContent = armed() ? "Stop" : "Start watching in this tab";
  }
  // The final button was clicked and the outcome isn't in yet. Kept through Stop: the booking may be real.
  const awaiting = () => !!(st.pending && st.pending.clicked);
  function disarm(why) {
    const pending = awaiting() ? st.pending : null;
    isBot = false; st = pending ? { pending } : {}; clearTimeout(timer);
    ui(pending ? `${why} - still waiting for the booking confirmation` : why);
  }
  btn.onclick = async () => {
    try {
      if (armed()) {
        // Not the bot from here on, so an outcome arriving now is sent as `late` and can't undo Stop.
        disarm("stopped");
        await send({ op: "stop" });
        await eventResult({ type: "stopped" });
        return;
      }
      // Starting would leave this page, and with it the confirmation.
      if (awaiting()) return ui("still waiting for the booking confirmation - press Start after it shows");
      starting = (async () => {
        const r = await send({ op: "start", origin: onBusyPage() ? site.home : location.origin });
        isBot = true; st = r.st;
      })();
      try { await starting; } finally { starting = null; }
      event({ type: "hello", version: VERSION, ua: navigator.userAgent });
      guard(startRound)();
    } catch (e) {
      ui(e.message, "#ffb3b3");
    }
  };
  // Pressing Start in another tab moves the bot there.
  chrome.runtime.onMessage.addListener((msg, sender) => {
    if (sender.id === chrome.runtime.id && msg && msg.op === "disarmed") disarm("idle (the bot moved to another tab)");
  });
  (document.body || document.documentElement).prepend(bar);

  let timer = null;
  function later(ms, why, fn, color) {
    clearTimeout(timer);
    const until = Date.now() + ms;
    const tick = () => {
      if (!isBot) return;
      const left = Math.max(0, Math.round((until - Date.now()) / 1000));
      ui(`${why} ${Math.floor(left / 60)}m ${left % 60}s`, color);
      if (left > 0) timer = setTimeout(tick, 1000); else guard(fn)();
    };
    tick();
  }
  const rand = ([lo, hi]) => lo + Math.random() * (hi - lo);
  // Report any exception to the server instead of dying silently, then keep the rotation alive.
  const guard = (fn) => async (...a) => {
    const mine = st;
    const replaced = () => !isBot || st !== mine;
    try { return await fn(...a); } catch (e) {
      if (replaced()) return;  // stopped or restarted mid-step: nothing of this rotation left to report or retry
      await event({ type: "error", message: String(e && e.message || e), stack: e && e.stack });
      if (replaced()) return;
      ui(`error: ${e.message} - retrying in 1m`, "#ffb3b3");
      setTimeout(() => { if (!replaced()) go(resumeUrl()); }, 60000);
    }
  };

  // ---------------------------------------------------------------- rotation
  // Never sleep past the next release window; be there the moment it opens.
  const untilWake = (p, ms) => (p && p.wake_at ? Math.max(0, Math.min(ms, p.wake_at - Date.now())) : ms);

  async function startRound() {
    // Stop (and maybe Start) during any await below: leave the new rotation alone.
    const mine = st;
    const replaced = () => !isBot || st !== mine;
    await flushUnsent();
    if (replaced()) return;
    try {
      const plan = await api("/plan");
      if (replaced()) return;
      st.plan = plan;
      // The server doesn't know yet about a booking still in st.unsent: never check that target again.
      // Dates with a failed slot go last: their other slots may fail the same way, and each failure holds the
      // target for an hour, on every date.
      st.plan.checks = TW.failedLast(TW.withoutBooked(st.plan.checks, st.unsent), st.failedDates);
    } catch (e) {
      if (replaced()) return;
      console.error("[tablewatch] /plan failed:", e);
      return later(60000, `${e.message} - retrying in`, startRound, "#ffb3b3");
    }
    st.idx = -1; save();
    if (!st.plan.checks.length) {
      // Waiting for a release window (or everything is booked). Check back at most every 5 min, so
      // config changes get picked up and the server knows the tab is still alive.
      const wait = untilWake(st.plan, 5 * 60000);
      const why = st.plan.wake_at ? `waiting for release at ${new Date(st.plan.wake_at).toLocaleTimeString()}`
                                  : "nothing to check (all booked?)";
      await event({ type: "idle", message: why });
      if (replaced()) return;
      return later(wait, `${why} - next look in`, startRound);
    }
    await event({ type: "round", checks: st.plan.checks.length, mode: st.plan.mode, version: VERSION,
                  release: !!st.plan.release });
    if (replaced()) return;
    nextCheck(true);
  }

  function nextCheck(immediate) {
    st.idx += 1; save();
    const p = st.plan;
    if (!p || st.idx >= p.checks.length) {
      return later(untilWake(p, rand(p ? p.round_gap_ms : [60000, 120000])),
                   p && p.release ? "release window: retrying in" : "round done, next round in", startRound);
    }
    const c = p.checks[st.idx];
    // A long round must not run into a release: once the quiet minutes before it start, drop the rest of
    // the round and ask for a new plan. (A release-window plan has no quiet time: give way at wake_at.)
    const gap = immediate ? 0 : rand(p.page_gap_ms);
    const stop = p.quiet_at || p.wake_at;
    if (!immediate && stop && Date.now() + gap >= stop) {
      return later(gap, "release coming up - next look in", startRound);
    }
    // Remember we're expecting check #idx, so a redirect to a different path still gets scanned.
    const goCheck = () => { st.expect = st.idx; return go(c.url); };
    if (immediate) return goCheck();
    later(gap, `next: ${c.target} ${c.date} (${st.idx + 1}/${p.checks.length}) in`, goCheck);
  }

  // ---------------------------------------------------------------- restaurant page
  async function scanRestaurant(c) {
    // Stop (and maybe Start) during any await below: `st` is then a new rotation this check must not touch.
    const mine = st;
    const replaced = () => !isBot || st !== mine;
    ui(`checking ${c.target} ${c.date}...`);
    // Times often render after the page (they're fetched separately): look until some show up.
    let r = { found: false, slots: [] };
    await TW.waitFor(() => (r = site.readSlots(c)).slots.length > 0, SLOTS_WAIT_MS);
    if (replaced()) return;  // stopped, restarted or moved to another tab while waiting

    if (st.plan.mode !== "alert" && !brokenPage(true) && site.signedOut()) return loginRequired(c);

    const broken = r.found ? null : brokenPage(true);
    if (!broken) forgetTried(c, r.slots);  // no slots box at all is how a fully booked day shows
    // In the window, not yet passed, closest to preferred first; slots already tried last.
    const slots = TW.triedLast(TW.filterSlots(r.slots, c, st.plan.not_before), (st.tried || {})[c.target]);
    const held = slots.length > 0 && st.plan.mode === "book" && (waitsForOtherDate(c) || await heldForUser(c));
    if (replaced()) return;
    if (held) c.held = true;
    const best = held ? null : slots[0];
    await event({
      type: "check", target: c.target, date: c.date, title: document.title, broken, boxes: r.boxes,
      container_found: r.found, shown: r.slots.length,
      shown_times: r.slots.map((s) => s.when), acceptable: slots.map((s) => s.when),
      slot: best ? best.when : "", href: best ? (best.href || location.href) : undefined, html: r.html,
      held: held || undefined,  // the server alerts about new slots, as nothing here will book them
    });
    if (replaced()) return;
    if (broken) return handleBroken(broken);
    if (st.breaks || st.busy) { st.breaks = 0; st.busy = 0; save(); }  // a normal page: not blocked any more

    if (held) {
      await event({ type: "log", message: `${c.target} ${c.date}: not booking, you may be booking by hand ` +
                                          "(for an hour after a \"Book manually\" alert)" });
      if (replaced()) return;
    }
    if (!best) return nextCheck(false);
    if (st.plan.mode === "alert") {
      await event({ type: "found", target: c.target, slot: best.when, href: best.href || location.href });
      if (replaced()) return;
      return nextCheck(false);
    }
    st.pending = { target: c.target, slot: best.when, href: best.href || location.href, clicked: false,
                   mode: st.plan.mode, restaurants: site.restaurantNames() };
    ui(`opening booking page ${c.target} ${best.when}...`, "#ffd700");
    return site.openSlot(best, bot);
  }

  // A "Book manually" alert went out for this target within the hour: the user may be booking by hand right
  // now, so booking any slot of it, on any date, could be a second reservation. Asked right before going for a
  // slot; background.js keeps the hold, so Stop and Start don't lose it.
  async function heldForUser(c) {
    const r = await send({ op: "held", target: c.target });
    if (!r.ok) throw new Error(r.error);  // can't tell -> don't book
    return r.held;
  }

  // The hold ended during this round, after it kept another date's slot from being booked: a date with a failed
  // slot waits for the next round, which gives that other date the first try.
  const waitsForOtherDate = (c) => !!((st.failedDates || {})[c.target] || {})[c.date] &&
    st.plan.checks.some((o) => o.held && o.target === c.target);

  // Slots that couldn't be booked, kept in st.tried as { target: { when: { at, failed } } }.
  // Without this the slot closest to `preferred` would be picked again every round for as long as it's
  // offered, and other acceptable ones never tried. A skip counts for an hour: the cause may have been temporary.
  // `failed` (the user got an alert) counts until the slot's time has passed: the target is held for an hour
  // (heldForUser), so an hour's mark would be gone just when it's needed. Kept when the slot goes: one that's
  // missing at a look now and then would go first again after each hold, fail, and renew the hold.
  // st.failedDates, { target: { date: at } }, has each date's last failure, kept likewise.
  const TRIED_MS = 60 * 60 * 1000;
  function markTried(p, failed = false) {
    st.tried = st.tried || {};
    st.tried[p.target] = { ...st.tried[p.target], [p.slot]: { at: Date.now(), failed } };
    if (!failed) return;
    st.failedDates = st.failedDates || {};
    st.failedDates[p.target] = { ...st.failedDates[p.target], [p.slot.slice(0, 10)]: Date.now() };
  }
  // A skipped slot no longer offered was taken: if it comes back, it's a new chance.
  function forgetTried(c, offered) {
    const tried = (st.tried || {})[c.target] || {};
    for (const when of Object.keys(tried)) {
      const gone = when.slice(0, 10) === c.date && !offered.some((s) => s.when === when);
      if (when < st.plan.not_before || (!tried[when].failed && (gone || Date.now() - tried[when].at > TRIED_MS))) delete tried[when];
    }
  }

  // ---------------------------------------------------------------- booking outcomes
  // What adapters' booking flows (openSlot, routeBooking) can use. `pending` is the slot being booked:
  // { target, slot, href, restaurants, clicked, ... }; adapters may add fields and save().
  const bot = {
    get pending() { return st.pending; },
    get mode() { return st.plan.mode; },
    get check() { return st.plan && st.plan.checks[st.idx]; },
    get active() { return isBot; },  // false once stopped or moved to another tab
    event, save, go, ui, route, brokenPage, handleBroken,
    failed: bookingFailed,
    // Call right before pressing the site's final booking button. Records the click (so it's never
    // pressed twice, and Stop can't lose the outcome); false = this tab isn't the bot now, don't press.
    async confirming() {
      const p = st.pending;
      if (!isBot || !p) return false;
      p.clicked = true;
      p.clickedAt = Date.now();  // tells the server this click from a later one on the same slot
      const r = await send({ op: "save", st }).catch((e) => ({ bot: false, error: e.message }));
      if (r.bot && isBot) return true;
      await bot.unconfirm();
      disarm(isBot ? "idle (the bot moved to another tab)" : "stopped");
      return false;
    },
    // confirming() returned true, but the button wasn't pressed after all: forget the click, so bot.failed()
    // sends "book it manually" and the target isn't held.
    async unconfirm() {
      const p = st.pending;
      if (!p) return;
      p.clicked = false;
      await send({ op: "unclick", target: p.target }).catch((e) => log(e.message));
    },
    // Drop the slot without a "book manually" alert (wrong restaurant, ...).
    skip() {
      if (!st.pending) return;  // restarted during the adapter's last report
      markTried(st.pending);
      st.pending = null; save(); nextCheck(false);
    },
    // The site wants a sign-in before going on (not clicked yet): pause until signed in, then look again.
    // Nothing wrong with the slot, so no "book manually" alert. Only once a day: if the site asks again although
    // you look signed in, pausing doesn't help, and every round would send "signed in" and try the same slot again.
    signIn() {
      if (!st.pending) return;
      if (Date.now() - (st.signInAt || 0) < SIGN_IN_AGAIN_MS) {
        return bookingFailed(`${site.label} keeps asking to sign in before the booking form`);
      }
      st.signInAt = Date.now();
      const c = bot.check;
      st.pending = null;
      return loginRequired(c, true);
    },
    // rehearse mode: reached the last step and stopped before confirming.
    async rehearsed() {
      const p = st.pending, mine = st;
      if (!p) return;  // restarted during the adapter's last report
      await event({ type: "rehearsed", target: p.target, slot: p.slot, href: p.href });
      if (!isBot || st !== mine) return;
      st.pending = null; save();
      ui(`rehearsal OK for ${p.target} ${p.slot} - not booking`, "#00e5ff");
      nextCheck(false);
    },
    // The site confirmed the booking (`href`: the confirmation page).
    async booked(href) {
      const p = st.pending, now = st;
      if (!p) return;
      const mine = await reportBooked(href);
      if (isBot && st !== now) return;  // restarted meanwhile: the new rotation owns the page
      if (p.unverified) ui(`${p.target} ${p.slot} may be booked - check your reservations`, "#ffb3b3");
      else ui(`BOOKED ${p.target} ${p.slot} 🎉`, "#00e5ff");
      // Plan from the server now excludes this target; keep going for the rest.
      const done = p.unverified ? "check your reservations!" : "booked!";
      if (mine) later(15000, `${done} continuing with other targets in`, startRound, p.unverified ? "#ffb3b3" : undefined);
    },
  };

  // False: this tab isn't the bot any more (reliableEvent).
  function reportBooked(href) {
    const p = st.pending;
    st.pending = null;
    return reliableEvent({ type: "booked", target: p.target, slot: p.slot, href, terms: p.terms,
                           unverified: p.unverified || undefined });
  }

  // Booked, or maybe: don't look at the target's other dates later in this round either.
  function dropOtherDates(target) {
    if (st.plan) st.plan.checks = st.plan.checks.filter((c, i) => i <= st.idx || c.target !== target);
  }

  // The page's text, for the server to save after an unconfirmed click (POST /page-text), so the owner can read what
  // the site really said. Kept out of the event, which is logged and queued. Never throws, and nobody waits for it.
  const PAGE_TEXT_MAX = 40000;  // chars; always fits the server's body limit
  function pageText() {
    try { return String(document.body.innerText || "").slice(0, PAGE_TEXT_MAX); } catch { return ""; }
  }

  // The final button was pressed and this page can't tell whether it went through: never "book it manually".
  // background.js holds the target and queues the "check your reservations" alert. Keeps `pending` if that
  // fails, so the next page load tries again.
  // Not unclear if the adapter already saw its confirmation page and only waited for a refusal (TW.confirmedLink),
  // or text that may be one (`p.byText`): booked, but unverified.
  async function unclearClick(message) {
    const p = st.pending;
    const link = TW.confirmedLink(p) || (p.byText && p.byText.href);
    if (link) {
      p.unverified = !TW.confirmedLink(p);
      dropOtherDates(p.target);  // before the report, which saves `st`
      return void (await reportBooked(link));
    }
    const text = pageText();  // now: the page may change during the report
    const r = await send({ op: "settle", ev: { type: "failed", target: p.target, slot: p.slot, href: p.href,
                                               url: location.href, message, clicked_at: p.clickedAt } });
    if (!r.ok) throw new Error(r.error);
    dropOtherDates(p.target);
    st.pending = null;
    if (text) send({ op: "api", path: "/page-text", body: { text } }).catch(() => {});
  }

  // Give up on the slot. Before the click the server sends a "book it manually" alert with the link.
  async function bookingFailed(message) {
    const p = st.pending;
    if (!p) return;
    if (p.clicked) {
      await unclearClick(message);
      if (isBot) return nextCheck(false);
      return ui(`booking not confirmed for ${p.target} ${p.slot} - check your reservations`, "#ffb3b3");
    }
    markTried(p, true);
    st.pending = null;
    const mine = st;
    const sent = await reliableEvent({ type: "failed", target: p.target, slot: p.slot, href: p.href, message, mode: p.mode });
    if (isBot && st !== mine) return;  // restarted meanwhile: the new rotation owns the page
    if (sent) return nextCheck(false);
    ui(`couldn't book ${p.target} ${p.slot} - it may still be open, book it yourself`, "#ffb3b3");
  }

  // ---------------------------------------------------------------- broken pages
  // Pages a browsing-data reset may fix: "Access Denied" (Akamai, with an errors.edgesuite.net
  // reference), bot challenges, error pages, blank pages. (Chrome's own network-error pages can't be
  // scripted; the stale-tab recovery in background.js covers those.)
  const RE_BLOCKED = /access denied|pardon our interruption|request (was )?blocked|are you a (robot|human)|verify (that )?you are (a )?human|unusual (traffic|activity)/i;
  const RE_ERROR = /something went wrong|page (isn['’]t|is not) working|internal server error|bad gateway|service unavailable|gateway time-?out|too many requests|an error (has )?occurred/i;
  function brokenPage(full) {
    const title = document.title || "";
    const h1 = ((document.querySelector("h1") || {}).innerText || "").trim();
    const head = `${title} ${h1}`;
    const body = ((document.body && document.body.innerText) || "").replace(bar.innerText, "").trim();
    const what = (h1 || title).slice(0, 80);
    if (RE_BLOCKED.test(head) || /errors\.edgesuite\.net/.test(body.slice(0, 3000))) return `blocked (${what || "Access Denied"})`;
    if (!full) return null;  // the checks below need the page to have finished rendering
    if (RE_ERROR.test(head)) return `error page (${what})`;
    if (body.length < 30) return "blank page";
    return null;
  }

  async function handleBroken(reason) {
    const mine = st;  // replaced by Stop/Start during an await below: leave the new rotation alone
    const c = st.plan && st.plan.checks && st.plan.checks[st.idx];
    if (awaiting()) await unclearClick(`the page broke afterwards: ${reason}`);
    if (st !== mine) return;
    if (st.pending) {
      const p = st.pending;
      markTried(p, true);
      st.pending = null;
      await reliableEvent({ type: "failed", target: p.target, slot: p.slot, href: p.href,
                    message: `page broke before booking: ${reason}`, mode: p.mode });
    }
    if (st !== mine) return;
    st.breaks = (st.breaks || 0) + 1;
    st.busy = 0;
    const backoff = RESET_BACKOFF_MIN[Math.min(st.breaks, RESET_BACKOFF_MIN.length) - 1];
    ui(`${reason} - clearing browsing data...`, "#ffb3b3");
    const r = await send({ op: "clear" }).catch((e) => ({ cleared: false, error: e.message }));
    if (st !== mine) return;
    st.plan = null; st.idx = -1; st.expect = null;  // start a fresh round afterwards
    await save();
    await event({ type: "reset", reason, attempt: st.breaks, backoff_minutes: backoff, cleared: !!r.cleared,
                  error: r.error, target: c ? c.target : undefined, date: c ? c.date : undefined });
    if (st !== mine) return;
    later(backoff * 60000, `${reason} - cleared browsing data (#${st.breaks}), retrying in`,
          () => go(resumeUrl()), "#ffb3b3");
  }

  // ---------------------------------------------------------------- signed in?
  // Booking needs your login. Checked on every restaurant page in rehearse/book mode; when the site
  // shows you signed out, the bot pauses until you sign in in the bot tab.
  // Mid-login (sign-in page or dialog open, typing): don't conclude anything, don't navigate away.
  // A page we check is a restaurant's, whatever its name (/r/design-inn).
  const onCheckedPage = () => ((st.plan && st.plan.checks) || []).some((c) => new URL(c.url).pathname === location.pathname);
  const loggingIn = () => (/authenticate|login|sign-?in|register/i.test(location.pathname) && !onCheckedPage()) ||
    [...document.querySelectorAll("[role='dialog'], [aria-modal='true'], dialog[open]")].some(TW.visible) ||
    (document.activeElement && /^(input|textarea|select)$/i.test(document.activeElement.tagName));

  // `booking`: asked for on the way to a slot (bot.signIn). An open slot is waiting, so the server always alerts,
  // even if it sent a sign-in alert just before. Kept in `st` until the server has it.
  async function loginRequired(c, booking = false) {
    const mine = st;
    st.loginForSlot = booking || undefined;
    st.login = true; st.expect = null; save();
    await reportLogin({ target: c && c.target, date: c && c.date });
    // Stopped (and maybe started again) during the send: waiting now would cancel the new rotation's timer.
    if (isBot && st === mine) waitForLogin();
  }
  // st.login becomes the time the server was last told, kept across page loads. A failed send leaves it, so
  // the next poll tries again.
  async function reportLogin(ev) {
    const mine = st;  // Stop or a new Start replaces it
    const ok = await event({ type: "login_required", site: site.name, booking: st.loginForSlot, ...ev });
    if (ok && isBot && st === mine) { st.login = Date.now(); delete st.loginForSlot; save(); }
  }
  function waitForLogin() {
    clearTimeout(timer);
    ui(`NOT SIGNED IN to ${site.label} - sign in on this page; tablewatch continues by itself`, "#ff6b6b");
    const mine = st;
    const replaced = () => !isBot || st !== mine;
    const poll = async () => {
      if (replaced() || !st.login) return;
      if (!loggingIn() && document.readyState === "complete" && !site.signedOut()) {
        st.login = false; save();
        await event({ type: "login_ok", site: site.name });
        if (replaced()) return;  // a new Start runs its own round
        return guard(startRound)();
      }
      if (Date.now() - st.login >= LOGIN_REMINDER_MS) await reportLogin({ reminder: true });
      if (replaced()) return;
      timer = setTimeout(poll, LOGIN_POLL_MS);
    };
    timer = setTimeout(poll, LOGIN_POLL_MS);
  }

  // ---------------------------------------------------------------- router
  async function route() {
    if (!site) return ui("no site adapter for this page");
    if (!armed()) return st.pending ? site.routeBooking(bot) : ui("idle");
    if (onBusyPage()) {  // the site's "busy" / kicked-out page
      const mine = st;
      // Report a clicked booking now: after the back-off there is nothing left to read it from.
      if (awaiting()) await unclearClick(`${site.label} showed its busy page afterwards`);
      if (st !== mine) return;
      st.expect = null;
      st.busy = (st.busy || 0) + 1;
      save();
      // Back off the first time; busy again right after backing off -> reset browsing data.
      if (st.busy >= 2) return handleBroken(`${site.label} busy page again after backing off`);
      await event({ type: "blocked", site: site.name });
      if (st !== mine) return;
      return later(BUSY_BACKOFF_MS, `${site.label} busy page, retrying in`, () => go(resumeUrl()));
    }

    const broken = brokenPage(false);
    if (broken) return handleBroken(broken);
    if (st.login) return waitForLogin();
    if (st.pending) return site.routeBooking(bot);

    const c = st.plan && st.plan.checks[st.idx];
    if (c && st.expect === st.idx) {
      st.expect = null; save();
      if (location.pathname !== new URL(c.url).pathname) {
        const mine = st;
        await event({ type: "log", message: `${c.target}: ${c.url} redirected to ${location.href}` });
        if (st !== mine) return;  // stopped or restarted during the report
      }
      return scanRestaurant(c);
    }
    // Anywhere else (resume URL, homepage, a hiccup): carry on with the rotation.
    return startRound();
  }

  guard(route)();
})();
