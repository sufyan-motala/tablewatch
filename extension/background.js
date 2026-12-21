// tablewatch extension, background worker. Site-neutral: the supported sites are the content-script
// matches in manifest.json.
//
// - Remembers which tab is the bot tab and its rotation state (content.js runs in every tab of a
//   supported site, but only the bot tab acts). State is in chrome.storage, so it survives navigation
//   between sites and their busy pages, and clearing site data.
// - Talks to the tablewatch server for content.js (pages can't reach 127.0.0.1 themselves).
// - Recovery: every minute it asks the server for /status. When the bot tab has been quiet for
//   10 min (and you didn't press Stop) on two checks in a row, it clears the last hour of cookies and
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
const API = { "GET /plan": true, "GET /status": true, "POST /event": true };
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
    throw new Error(`can't reach ${SERVER} (${e.message}) - is the container up? (docker compose ps)`);
  }
  if (!r.ok) throw Object.assign(new Error(`tablewatch server HTTP ${r.status}`), { status: r.status });
  return r.json();
}
const report = (type, message, extra = {}) =>
  server("/event", { source: "extension", type, message, ...extra }).catch((e) => console.warn("[tablewatch]", e.message));

// ---------------------------------------------------------------- bot tab state
// { tabId, armed, st } - st is content.js's rotation state (plan, idx, pending booking, ...).
// Kept in memory and mirrored to storage.local, so writes from content.js apply in order.
let botP = (async () => {
  const { bot = null } = await chrome.storage.local.get("bot");
  // The bot tab is gone but we never saw it close: the browser restarted. Carry on right away.
  if (bot && bot.tabId != null && !(await chrome.tabs.get(bot.tabId).catch(() => null))) {
    bot.tabId = null;
    if (bot.armed) setTimeout(() => resume().catch(console.error), 5000);  // after the startup tabs open
  }
  return bot;
})();
const getBot = () => botP;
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
    case "load":
      return { bot: mine, st: mine ? bot.st : null };
    case "save":
      if (mine) await setBot({ ...bot, st: msg.st });
      return { bot: mine };
    case "start": {
      if (bot && bot.tabId != null && bot.tabId !== tabId) {
        chrome.tabs.sendMessage(bot.tabId, { op: "disarmed" }).catch(() => {});
      }
      const st = freshSt(siteOrigin(msg.origin) || DEFAULT_ORIGIN, bot);
      await setBot({ tabId, armed: true, st });
      return { bot: true, st };
    }
    case "stop":
      // Keep undelivered "booked" events (disarmed) so the next Start resends them and skips their
      // targets. Other events go: a "failed" sent hours later would raise a stale "book it now" alert.
      if (mine) {
        const booked = keptUnsent(bot).filter((e) => e && e.type === "booked");
        await setBot(booked.length ? { tabId: null, armed: false, st: { unsent: booked } } : null);
      }
      return { ok: true };
    case "clear":  // the bot tab hit a broken page (Access Denied, error page, ...)
      return mine ? clearData() : { cleared: false, error: "not the bot tab" };
    case "api":
      if (!API[`${msg.body ? "POST" : "GET"} ${msg.path}`]) return { ok: false, error: `api ${msg.path} not allowed` };
      try { return { ok: true, data: await server(msg.path, msg.body) }; }
      catch (e) { return { ok: false, error: e.message, status: e.status }; }
    default:
      return { ok: false, error: `unknown op ${msg.op}` };
  }
}

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const bot = await getBot();
  if (!bot || bot.tabId !== tabId) return;
  await setBot({ ...bot, tabId: null });
  report("warn", "bot tab was closed while watching - it'll be reopened if nothing happens for 10 min " +
                 "(press Stop on the bar first to stop for good)");
});
chrome.tabs.onReplaced.addListener(async (added, removed) => {
  const bot = await getBot();
  if (bot && bot.tabId === removed) await setBot({ ...bot, tabId: added });
});

// ---------------------------------------------------------------- recovery
chrome.alarms.get("check", (a) => a || chrome.alarms.create("check", { periodInMinutes: 1 }));
chrome.alarms.onAlarm.addListener((a) => { if (a.name === "check") check().catch(console.error); });

async function check() {
  let status;
  try { status = await server("/status"); } catch { return; }  // server down: nothing we can fix
  const bot = await getBot();
  const { streak = 0, lastRecovery = 0 } = await chrome.storage.local.get(["streak", "lastRecovery"]);
  if (!status.stale || !bot || !bot.armed) return chrome.storage.local.set({ streak: 0 });
  // Wait for a second stale check: just after the Mac wakes, the tab's own timers may catch up by themselves.
  if (streak < 1) return chrome.storage.local.set({ streak: streak + 1 });
  if (Date.now() - lastRecovery < COOLDOWN_MS) return;
  await chrome.storage.local.set({ streak: 0, lastRecovery: Date.now() });
  await recover(status, bot);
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

async function recover(status, bot) {
  const quiet = Math.round((status.browser_last_seen_seconds_ago || 0) / 60);
  const r = await clearData();
  const cleared = r.cleared
    ? "cleared the last hour of browsing data (cookies & site data, cache, downloads, autofill)"
    : `clearing browsing data FAILED (${r.error})`;
  const tab = bot.tabId != null ? await chrome.tabs.get(bot.tabId).catch(() => null) : null;
  const url = await relaunch(bot, tab, status.origins && status.origins[0]);
  // The server sends the ntfy alerts: this one, then "running again" or "didn't restart".
  report("recovered", `bot tab quiet for ${quiet} min: ${cleared}, then ` +
                      `${tab ? `reloaded the bot tab (was ${tab.url})` : "opened a new bot window"} -> ${url}`,
         { quiet_minutes: quiet, cleared: r.cleared, reloaded: tab ? "tab" : "window" });
}

// Make `tab` the bot tab with a fresh rotation (a half-done booking is dropped, undelivered events are
// kept) and load the resume page, or open a new window if there's no tab: a window of its own avoids
// background-tab throttling.
// The tab is registered before the page loads, so content.js knows it's the bot when it starts.
async function relaunch(bot, tab, fallbackOrigin) {
  const origin = siteOrigin(bot.st && bot.st.origin) || siteOrigin(fallbackOrigin) || DEFAULT_ORIGIN;
  const url = `${origin}/?tablewatch=resume`;
  const tabId = tab ? tab.id : (await chrome.windows.create({ url: "about:blank" })).tabs[0].id;
  await setBot({ tabId, armed: true, st: freshSt(origin, bot) });
  await chrome.tabs.update(tabId, { url });
  return url;
}

// The browser restarted while the bot was running: carry on in a site's tab (or a new window)
// instead of waiting for the 10-minute stale recovery.
async function resume() {
  const bot = await getBot();
  if (!bot || !bot.armed || bot.tabId != null) return;  // stopped, or Start was pressed meanwhile
  const tab = (await chrome.tabs.query({})).find((t) => isSite(t.url || t.pendingUrl));
  const url = await relaunch(bot, tab);
  report("warn", `browser started while watching - resuming in ${tab ? "an open site tab" : "a new window"}: ${url}`);
}
