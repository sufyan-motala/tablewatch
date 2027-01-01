// tablewatch extension, background worker. Site-neutral: the supported sites are the content-script
// matches in manifest.json.
//
// - Remembers which tab is the bot tab and its rotation state (content.js runs in every tab of a
//   supported site, but only the bot tab acts). State is in chrome.storage, so it survives navigation
//   between sites and their busy pages, and clearing site data.
// - Talks to the tablewatch server for content.js (pages can't reach 127.0.0.1 themselves).
// - Recovery: every minute it asks the server for /status. When the bot tab has been quiet for
//   10 min (longer if the configured pauses are; not after Stop) on two checks in a row, it clears the
//   last hour of cookies and
//   other site data, cached images and files, download history and autofill form data (browsing
//   history, site settings and hosted app data are kept), then reloads the bot tab, or opens a new
//   window if it was closed. It then waits at least 30 min before doing that again.
// - Resume: if the browser starts while the bot was running (not stopped), it carries on at once.

const SERVER = "http://127.0.0.1:8765";
// Content-script match patterns ("https://www.opentable.com/*") as regexes.
const SITE_PATTERNS = chrome.runtime.getManifest().content_scripts.flatMap((c) => c.matches)
  .map((p) => new RegExp("^" + p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$"));
const isSite = (url) => !!url && SITE_PATTERNS.some((re) => re.test(url));
const DEFAULT_ORIGIN = new URL(chrome.runtime.getManifest().content_scripts[0].matches[0].replace("*", "")).origin;
// Only a supported site's origin may become the resume page; anything else falls back.
const siteOrigin = (o) => {
  try { const u = new URL(o); return isSite(u.origin + "/") ? u.origin : null; } catch { return null; }
};
// What content.js may ask the server for: these and nothing else (path is appended to SERVER).
const API = { "GET /plan": true, "GET /status": true, "POST /event": true, "POST /page-text": true };
// A fresh rotation for the bot tab. Undelivered events (st.unsent: "booked", "failed", ...) carry
// over: content.js resends them, and while a "booked" is queued it keeps that target out of the plan
// (TW.withoutBooked). Dropping them would let book mode book the same target again.
const keptUnsent = (bot) => (bot && bot.st && Array.isArray(bot.st.unsent) ? bot.st.unsent : []);
const freshSt = (origin, prev) => ({ armed: true, plan: null, idx: -1, origin, unsent: keptUnsent(prev) });
const HOUR_MS = 60 * 60 * 1000;
const COOLDOWN_MS = 30 * 60 * 1000;
// Chrome's own dialog keeps Google cookies while you're signed in to Chrome; do the same.
const KEEP_SIGNED_IN = ["https://google.com", "https://accounts.google.com", "https://youtube.com"];

// ---------------------------------------------------------------- server
async function server(path, body) {
  let r;
  try {
    r = await fetch(SERVER + path, {
      method: body ? "POST" : "GET",
      headers: { "X-Tablewatch": "1", "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10000),
    });
  } catch (e) {
    throw Object.assign(new Error(`can't reach ${SERVER} (${e.message}) - is the container up? (docker compose ps)`),
                        { unreachable: e.name !== "TimeoutError" });
  }
  if (!r.ok) throw Object.assign(new Error(`tablewatch server HTTP ${r.status}`), { status: r.status });
  return r.json();
}
const report = (type, message, extra = {}) =>
  server("/event", { source: "extension", type, message, ...extra }).catch((e) => console.warn("[tablewatch]", e.message));

// ---------------------------------------------------------------- clicked bookings
// `inflight`: [{ tabId, pending, at }], final button pressed, outcome unknown. Kept apart from the bot
// state so it outlives Stop and Start: meanwhile the target is left out of every plan, and the tab that
// clicked can still report. `owed`: "booked" events from a tab that was no longer the bot, not yet on
// the server; their targets stay out of the plan too.
const INFLIGHT_MS = HOUR_MS;  // no outcome after this long (tab closed, ...): watch the target again
let ledgerP = Promise.resolve();
// One read-modify-write of storage[key] at a time.
function update(key, fn) {
  const p = ledgerP.then(async () => {
    const list = (await chrome.storage.local.get(key))[key] || [];
    const next = fn(list);
    if (next !== list) await chrome.storage.local.set({ [key]: next });
    return next;
  });
  ledgerP = p.catch(() => {});
  return p;
}
const expired = (e) => Date.now() - e.at > INFLIGHT_MS;
async function inflight() {
  let gone = [];
  const list = await update("inflight", (l) => {
    gone = l.filter(expired);
    return gone.length ? l.filter((e) => !expired(e)) : l;
  });
  for (const e of gone) if (!e.orphan) await unknownOutcome(e, "no confirmation was seen");
  return list;
}
const sameClick = (e, tabId, target) => e.tabId === tabId && e.pending.target === target;
const addInflight = (tabId, pending) => update("inflight", (l) =>
  [...l.filter((e) => !sameClick(e, tabId, pending.target)), { tabId, pending, at: Date.now() }]);
const clearInflight = (tabId, target) => update("inflight", (l) =>
  (l.some((e) => sameClick(e, tabId, target)) ? l.filter((e) => !sameClick(e, tabId, target)) : l));
// Clicks that can't be reported by their page any more: tell the user, and keep the target held. The tab
// id is forgotten, so a later tab or page that has it can't answer for the click.
async function orphan(which, why) {
  let lost = [];
  await update("inflight", (l) => {
    lost = l.filter((e) => !e.orphan && which(e));
    return lost.length ? l.map((e) => (lost.includes(e) ? { ...e, tabId: null, orphan: true } : e)) : l;
  });
  for (const e of lost) await unknownOutcome(e, why);
}
// Clicks whose "booked" the server has, sent by the page itself after "settle" failed. The server's ledger holds
// the target, so the entry can go. While storage refuses even that, this list drops the entry's alert, and every
// alarm tries again: it's in memory only, and Chrome stops an idle worker after 30 s.
const answered = new Set();
const clickKey = (p) => JSON.stringify([p.target, p.slot, p.clickedAt]);
const dropAnswered = (note = () => {}) => update("inflight", (l) => {
  l.forEach(note);
  const left = l.filter((e) => !answered.has(clickKey(e.pending)));
  return left.length < l.length ? left : l;
}).catch((e) => console.warn("[tablewatch]", e.message));
const noteAnswered = (tabId, ev) => dropAnswered((e) => {
  if (sameClick(e, tabId, ev.target) && e.pending.slot === ev.slot) answered.add(clickKey(e.pending));
});
// Queued like "booked" until the server has it: it may be a real booking the ledger doesn't know.
// Booked if its confirmation page was seen (as TW.confirmedLink) and only a refusal still waited for; unverified if
// it was text that may be something else (`p.byText`).
async function unknownOutcome({ pending: p }, why) {
  if (answered.has(clickKey(p))) return;
  const outcome = p.byUrl && !p.byUrl.refused ? { type: "booked", href: p.byUrl.href, terms: p.terms }
    : p.byText ? { type: "booked", href: p.byText.href, terms: p.terms, unverified: true }
    : { type: "failed", unknown: true, message: why, clicked_at: p.clickedAt };
  await update("owed", (l) => [...l, { ...outcome, late: true, target: p.target, slot: p.slot }]);
  flushOwed();
}
let flushing = null;
const POISON_STATUS = new Set([400, 413]);  // as TW.POISON_STATUS: malformed/too big, no retry fixes it
const UNSAVED_STATUS = 507;  // as TW.UNSAVED_STATUS: the server couldn't save a "booked" (disk full, ...)
function flushOwed() {
  flushing = flushing || (async () => {
    // Like TW.flushQueue: any other failure (server down or refusing) stops here, to retry later. A 400/413
    // drops the event (else it would block everything behind it, and hold its target forever), except
    // "booked": that one is never dropped; it stays queued (holding its target) and is skipped this flush,
    // also when the server couldn't save it (507).
    const skip = new Set();
    for (let ev; (ev = (await update("owed", (l) => l)).find((e) => !skip.has(JSON.stringify(e)))); ) {
      const sent = JSON.stringify(ev);
      try {
        await server("/event", ev);
      } catch (e) {
        const unsaved = ev.type === "booked" && e.status === UNSAVED_STATUS;
        if (!unsaved && !POISON_STATUS.has(e.status)) throw e;
        if (ev.type === "booked") {
          console.warn(`[tablewatch] server rejected a "booked" event (HTTP ${e.status}); keeping it queued:`, ev);
          skip.add(sent);
          continue;
        }
        console.warn(`[tablewatch] dropping event rejected by server (HTTP ${e.status}):`, ev);
      }
      await update("owed", (l) => l.filter((e) => JSON.stringify(e) !== sent));
    }
  })().catch((e) => console.warn("[tablewatch]", e.message)).finally(() => { flushing = null; });
  return flushing;
}
// The outcome of a booking, from a tab that isn't the bot (any more). `late`: not a sign of life.
// `clicked`: false only if the final button was never pressed; anything else may be a real booking.
async function settle(tabId, ev, clicked) {
  if (!ev || (ev.type !== "booked" && ev.type !== "failed")) return { ok: false, error: "not an outcome" };
  // Never clicked: no outcome to wait for, and the table may still be open ("book it manually"). Not queued, like
  // the events Stop drops: sent hours later it would be a stale alert.
  if (ev.type === "failed" && clicked === false) {
    await sendEvent({ ...ev, late: true }).catch((e) => console.warn("[tablewatch]", e.message));
    return { ok: true };
  }
  // A clicked "failed" from here is never "go book it": this tab wasn't being watched, so it may be booked.
  const late = { ...ev, late: true, ...(ev.type === "failed" && { unknown: true }) };
  // Queue before forgetting the click, so the target is never in neither list.
  if (ev.type === "booked") await update("owed", (l) => [...l, late]);
  await update("inflight", (l) => {
    // "booked" also clears an orphaned entry: the outcome turned up after all.
    if (ev.type === "booked") return l.filter((e) => !(e.pending.target === ev.target && (e.tabId === tabId || e.orphan)));
    // Unclear is not "not booked": keep holding the target, for the rest of the hour since the click.
    const old = l.find((e) => sameClick(e, tabId, ev.target));
    return [...l.filter((e) => e !== old),
            { tabId: null, orphan: true, pending: { target: ev.target, slot: ev.slot }, at: old ? old.at : Date.now() }];
  });
  // Queued too: an "unknown" alert stays true however late it arrives.
  if (ev.type === "failed") await update("owed", (l) => [...l, late]);
  await flushOwed();
  return { ok: true };
}
const heldTargets = async () => [...(await inflight()).map((e) => e.pending.target),
                                 ...(await update("owed", (l) => l)).map((e) => e.target)];
// `manual`: [{ target, slot, at }], "book it manually" alerts of the last hour. The user may be booking by hand,
// so nothing is booked for that target meanwhile, on any date: a target is booked once. Kept here so it
// outlives Stop and Start.
// Noted before sending: the alert may have gone out even if no answer comes back in time. Taken back if the
// server says it sent none (it alerts once per slot): else a slot that never works would hold the target forever.
// Also if the server is down or refuses: no alert, no hold. A queued one holds the target by itself
// (heldForUser), until it's sent or Stop drops it.
// Only book mode holds: a rehearsal's alert says nothing about a pause, also not after a switch to book mode.
const holds = (ev) => ev.type === "failed" && !ev.unknown && ev.mode !== "rehearse";
async function sendEvent(ev) {
  if (!ev || !holds(ev)) return server("/event", ev);
  const warn = (e) => console.warn("[tablewatch]", e.message);  // storage failing: the alert still has to go out
  const e = { target: ev.target, slot: ev.slot, at: Date.now() };
  await update("manual", (l) => [...l.filter((x) => !expired(x)), e]).catch(warn);
  const takeBack = () => update("manual", (l) => l.filter((x) => !(x.target === e.target && x.slot === e.slot && x.at === e.at))).catch(warn);
  try {
    const r = await server("/event", ev);
    if (r.alerted === false) await takeBack();
    return r;
  } catch (err) {
    if (err.unreachable || err.status) await takeBack();  // else (no or half an answer) it may have alerted
    throw err;
  }
}
// Also held while the alert is still waiting for the server.
async function heldForUser(bot, target) {
  return keptUnsent(bot).some((e) => holds(e) && e.target === target) ||
    (await update("manual", (l) => l)).some((e) => !expired(e) && e.target === target);
}
async function plan() {
  await flushOwed();
  // Before and after: a click may be resolved while /plan is in flight, and that answer predates it.
  const before = await heldTargets();
  const data = await server("/plan");
  const held = new Set([...before, ...await heldTargets()]);
  return held.size ? { ...data, checks: data.checks.filter((c) => !held.has(c.target)) } : data;
}

// ---------------------------------------------------------------- bot tab state
// { tabId, armed, st } - st is content.js's rotation state (plan, idx, pending booking, ...).
// Kept in memory and mirrored to storage.local, so writes from content.js apply in order.
let botP = (async () => {
  const { bot = null } = await chrome.storage.local.get("bot");
  // The bot tab is gone but we never saw it close: the browser restarted. Carry on right away.
  if (bot && bot.tabId != null && !(await chrome.tabs.get(bot.tabId).catch(() => null))) {
    bot.tabId = null;
    const before = presses;  // Start pressed from here on wins, also one still being handled when the timer fires
    if (bot.armed) setTimeout(() => resume(before).catch(console.error), 5000);  // after the startup tabs open
  }
  return bot;
})();
const getBot = () => botP;
let presses = 0;  // of Start and Stop, so a recovery can tell that one came in while it was busy
function setBot(bot) {
  botP = Promise.resolve(bot);
  return chrome.storage.local.set({ bot });
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  // Only our own content scripts (in a tab) talk to us; there's no externally_connectable.
  if (sender.id !== chrome.runtime.id || !sender.tab || !msg || typeof msg !== "object") {
    reply({ ok: false, error: "unexpected sender" });
    return false;
  }
  handle(msg, sender).then(reply, (e) => reply({ ok: false, error: String((e && e.message) || e) }));
  return true;  // reply asynchronously
});

async function handle(msg, sender) {
  const tabId = sender.tab && sender.tab.id;
  const bot = await getBot();
  const mine = !!bot && bot.armed && bot.tabId === tabId;
  switch (msg.op) {
    case "load": {
      if (mine) return { bot: true, st: bot.st };
      const e = (await inflight()).find((x) => x.tabId === tabId);
      return { bot: false, st: null, ...(e && { pending: e.pending }) };
    }
    case "save":
      if (mine) {
        const p = msg.st && msg.st.pending;
        // In this order a click is in `inflight` before anything can Stop, and leaves it only once
        // the outcome is in st.unsent.
        if (p && p.clicked) await addInflight(tabId, p);
        const now = await getBot();  // Stop or Start may have come in during that write
        if (!now || !now.armed || now.tabId !== tabId) return { bot: false };
        const was = now.st && now.st.pending;  // only the page that clicked resolves it, not a fresh rotation
        await setBot({ ...now, st: msg.st });
        if (!(p && p.clicked) && was && was.clicked) await clearInflight(tabId, was.target);
      } else if (msg.st && msg.st.pending) {  // stopped, still waiting for the outcome of its click
        const p = msg.st.pending;
        await update("inflight", (l) => (l.some((e) => sameClick(e, tabId, p.target))
          ? l.map((e) => (sameClick(e, tabId, p.target) ? { ...e, pending: p } : e)) : l));
      }
      return { bot: mine };
    case "unclick":  // recorded the click, then didn't press the button
      await clearInflight(tabId, msg.target);
      return { ok: true };
    case "held":
      return { ok: true, held: await heldForUser(bot, msg.target) };
    case "settle":
      return settle(tabId, msg.ev, msg.clicked);
    case "start": {
      presses += 1;
      if (bot && bot.tabId != null && bot.tabId !== tabId) {
        chrome.tabs.sendMessage(bot.tabId, { op: "disarmed" }).catch(() => {});
      }
      // A page still waiting for a confirmation doesn't send "start": anything left here lost its page.
      await orphan((e) => e.tabId === tabId, "the tab was restarted before the confirmation showed");
      // Read the bot again: the old tab may have saved a "booked" meanwhile.
      const st = freshSt(siteOrigin(msg.origin) || DEFAULT_ORIGIN, await getBot());
      await setBot({ tabId, armed: true, st });
      return { bot: true, st };
    }
    case "stop":
      // Keep undelivered "booked" events (disarmed) so the next Start resends them and skips their
      // targets. Other events go: a "failed" sent hours later would raise a stale "book it now" alert.
      if (mine) {
        presses += 1;
        const booked = keptUnsent(bot).filter((e) => e && e.type === "booked");
        await setBot(booked.length ? { tabId: null, armed: false, st: { unsent: booked } } : null);
      }
      return { ok: true };
    case "clear":  // the bot tab hit a broken page (Access Denied, error page, ...)
      return mine ? clearData() : { cleared: false, error: "not the bot tab" };
    case "api":
      if (!API[`${msg.body ? "POST" : "GET"} ${msg.path}`]) return { ok: false, error: `api ${msg.path} not allowed` };
      try {
        const data = msg.path === "/plan" ? await plan()
          : msg.path === "/event" ? await sendEvent(msg.body) : await server(msg.path, msg.body);
        if (msg.path === "/event" && msg.body.type === "booked") await noteAnswered(tabId, msg.body);
        return { ok: true, data };
      }
      catch (e) { return { ok: false, error: e.message, status: e.status }; }
    default:
      return { ok: false, error: `unknown op ${msg.op}` };
  }
}

// Tab ids are reused after a browser restart.
const RESTARTED = "the browser restarted before the confirmation showed";
chrome.runtime.onStartup.addListener(() => {
  orphan(() => true, RESTARTED).catch(console.error);
});
// Chromium doesn't fire onStartup for a --load-extension extension (browser/start.sh), so also look on every
// worker start for clicks whose tab is gone.
(async () => {
  const gone = [];
  for (const e of await update("inflight", (l) => l)) {
    if (!e.orphan && !(await chrome.tabs.get(e.tabId).catch(() => null))) gone.push(e.tabId);
  }
  if (gone.length) await orphan((e) => gone.includes(e.tabId), RESTARTED);
})().catch(console.error);
chrome.tabs.onRemoved.addListener(async (tabId) => {
  await orphan((e) => e.tabId === tabId, "the tab was closed before the confirmation showed");
  const bot = await getBot();
  if (!bot || bot.tabId !== tabId) return;
  await setBot({ ...bot, tabId: null });
  report("warn", "bot tab was closed while watching - it'll be reopened if it stays quiet (10 min or more) " +
                 "(press Stop on the bar first to stop for good)");
});
chrome.tabs.onReplaced.addListener(async (added, removed) => {
  await update("inflight", (l) => l.map((e) => (e.tabId === removed ? { ...e, tabId: added } : e)));
  const bot = await getBot();
  if (bot && bot.tabId === removed) await setBot({ ...bot, tabId: added });
});

// ---------------------------------------------------------------- recovery
chrome.alarms.get("check", (a) => a || chrome.alarms.create("check", { periodInMinutes: 1 }));
// Owed events also go out while the bot is stopped (no /plan is asked for then).
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name !== "check") return;
  dropAnswered().then(inflight).then(flushOwed).catch(console.error);
  check().catch(console.error);
});

async function check() {
  const before = presses;
  let status;
  try { status = await server("/status"); } catch { return; }  // server down: nothing we can fix
  const bot = await getBot();
  const { streak = 0, lastRecovery = 0 } = await chrome.storage.local.get(["streak", "lastRecovery"]);
  if (!status.stale || !bot || !bot.armed) return chrome.storage.local.set({ streak: 0 });
  // Wait for a second stale check: just after the Mac wakes, the tab's own timers may catch up by themselves.
  if (streak < 1) return chrome.storage.local.set({ streak: streak + 1 });
  if (Date.now() - lastRecovery < COOLDOWN_MS) return;
  await chrome.storage.local.set({ streak: 0, lastRecovery: Date.now() });
  await recover(status, before);
}

// Like Chrome's "Delete browsing data" for the last hour with these boxes ticked: cookies and other
// site data, cached images and files, download history, autofill form data.
async function clearData() {
  const since = Date.now() - HOUR_MS;
  try {
    await chrome.browsingData.remove({ since, excludeOrigins: KEEP_SIGNED_IN }, {
      cookies: true, localStorage: true, indexedDB: true, cacheStorage: true, serviceWorkers: true,
      fileSystems: true, cache: true,
    });
    await chrome.browsingData.remove({ since }, { downloads: true, formData: true });
    return { cleared: true };
  } catch (e) {
    return { cleared: false, error: e.message };
  }
}

async function recover(status, before) {
  const quiet = Math.round((status.browser_last_seen_seconds_ago || 0) / 60);
  const r = await clearData();
  const cleared = r.cleared
    ? "cleared the last hour of browsing data (cookies & site data, cache, downloads, autofill)"
    : `clearing browsing data FAILED (${r.error})`;
  const bot = await getBot();  // read after the clear: the tab may have been closed or replaced meanwhile
  const tab = bot && bot.tabId != null ? await chrome.tabs.get(bot.tabId).catch(() => null) : null;
  // Clearing can take a while. Stop or Start pressed since then wins: restarting would undo it.
  const url = bot && presses === before
    ? await relaunch(bot, tab, status.origins && status.origins[0], () => presses !== before) : null;
  if (!url) {
    return report("warn", `bot tab quiet for ${quiet} min: ${cleared}, but Stop or Start was pressed meanwhile - not restarting it`);
  }
  // The server sends the ntfy alerts: this one, then "running again" or "didn't restart".
  report("recovered", `bot tab quiet for ${quiet} min: ${cleared}, then ` +
                      `${tab ? `reloaded the bot tab (was ${tab.url})` : "opened a new bot window"} -> ${url}`,
         { quiet_minutes: quiet, cleared: r.cleared, reloaded: tab ? "tab" : "window" });
}

// Make `tab` the bot tab with a fresh rotation (a half-done booking is dropped, undelivered events are
// kept) and load the resume page, or open a new window if there's no tab: a window of its own avoids
// background-tab throttling.
// The tab is registered before the page loads, so content.js knows it's the bot when it starts.
// `pressed` (optional): true once Stop or Start was pressed. That wins: returns null, and closes the new window.
async function relaunch(bot, tab, fallbackOrigin, pressed = () => false) {
  const origin = siteOrigin(bot.st && bot.st.origin) || siteOrigin(fallbackOrigin) || DEFAULT_ORIGIN;
  const url = `${origin}/?tablewatch=resume`;
  const win = tab ? null : await chrome.windows.create({ url: "about:blank" });
  const tabId = tab ? tab.id : win.tabs[0].id;
  const giveUp = async () => {
    if (win) await chrome.windows.remove(win.id).catch(() => {});  // closed by hand already
    return null;
  };
  await orphan((e) => e.tabId === tabId, "the bot tab was reloaded before the confirmation showed");
  const now = await getBot();
  if (pressed()) return giveUp();  // nothing may be awaited between this and setBot
  await setBot({ tabId, armed: true, st: freshSt(origin, now) });
  if (pressed()) return giveUp();  // pressed during that write: its own setBot comes after ours
  await chrome.tabs.update(tabId, { url });
  return url;
}

// The browser restarted while the bot was running: carry on in a site's tab (or a new window)
// instead of waiting for the stale recovery.
async function resume(before = presses) {
  const bot = await getBot();
  if (!bot || !bot.armed || bot.tabId != null || presses !== before) return;  // stopped, or Start was pressed meanwhile
  const tab = (await chrome.tabs.query({})).find((t) => isSite(t.url || t.pendingUrl));
  const url = await relaunch(bot, tab, undefined, () => presses !== before);
  if (url) report("warn", `browser started while watching - resuming in ${tab ? "an open site tab" : "a new window"}: ${url}`);
}
