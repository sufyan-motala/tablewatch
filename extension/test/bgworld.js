// Tiny loader for the REAL extension/background.js in a node vm with stubbed chrome.* APIs (no jsdom,
// no network). Set TABLEWATCH_BG_FILE to load another copy of background.js (e.g. an older version).
// fetch is stubbed: by default every call fails; tests may pass `status` to answer GET /status only.
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const EXT = path.join(__dirname, "..");
const BG_FILE = process.env.TABLEWATCH_BG_FILE || path.join(EXT, "background.js");
const MANIFEST = JSON.parse(fs.readFileSync(path.join(EXT, "manifest.json"), "utf8"));
const EXT_ID = "tablewatch-test-ext";
const clone = (v) => (v === undefined ? undefined : structuredClone(v));
const flush = async (n = 20) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

// storage: initial chrome.storage.local contents; tabs: [{id, url}] open at worker start.
// server: optional (pathname, body) => json, standing in for the tablewatch server (throw = it's down;
// throw an error with a `status` = it replies with that HTTP error).
function makeWorld({ storage = {}, tabs = [], status = null, server = null } = {}) {
  const store = clone(storage);
  const openTabs = new Map(tabs.map((t) => [t.id, { ...t }]));
  let nextTab = 1000;
  let setError = null;
  let clearing = null;  // while set, browsingData.remove waits for it
  const held = new Map();  // "get inflight", "set bot", "create window": calls that wait for the promise
  const log = { windowsCreated: [], windowsRemoved: [], tabUpdates: [], tabMessages: [], fetches: [], browsingData: 0 };
  const timers = [];
  const listeners = { message: [], removed: [], replaced: [], alarm: [], startup: [] };
  const alarms = new Map();

  const chrome = {
    runtime: {
      id: EXT_ID,
      getManifest: () => clone(MANIFEST),
      onMessage: { addListener: (f) => listeners.message.push(f) },
      onStartup: { addListener: (f) => listeners.startup.push(f) },
    },
    storage: {
      local: {
        get: async (keys) => {
          const ks = keys == null ? Object.keys(store) : Array.isArray(keys) ? keys : [keys];
          for (const k of ks) await held.get(`get ${k}`);
          const out = {};
          for (const k of ks) if (k in store) out[k] = clone(store[k]);
          return out;
        },
        set: async (obj) => { if (setError) throw new Error(setError); for (const k of Object.keys(obj)) await held.get(`set ${k}`); for (const [k, v] of Object.entries(obj)) store[k] = clone(v); },
        remove: async (keys) => { for (const k of [].concat(keys)) delete store[k]; },
      },
    },
    tabs: {
      get: async (id) => {
        if (!openTabs.has(id)) throw new Error(`No tab with id: ${id}`);
        return { ...openTabs.get(id) };
      },
      query: async () => [...openTabs.values()].map((t) => ({ ...t })),
      update: async (id, props) => {
        log.tabUpdates.push({ id, ...props });
        if (openTabs.has(id) && props.url) openTabs.get(id).url = props.url;
        return { ...(openTabs.get(id) || { id }) };
      },
      sendMessage: async (id, msg) => { log.tabMessages.push({ id, msg }); },
      onRemoved: { addListener: (f) => listeners.removed.push(f) },
      onReplaced: { addListener: (f) => listeners.replaced.push(f) },
    },
    windows: {
      create: async (opts) => {
        const id = nextTab++;
        openTabs.set(id, { id, url: opts.url });
        log.windowsCreated.push(opts);
        await held.get("create window");
        return { id: id + 50000, tabs: [{ id, url: opts.url }] };
      },
      remove: async (id) => { log.windowsRemoved.push(id); openTabs.delete(id - 50000); },
    },
    alarms: {
      get: (name, cb) => cb(alarms.get(name)),
      create: (name, info) => alarms.set(name, { name, ...info }),
      onAlarm: { addListener: (f) => listeners.alarm.push(f) },
    },
    browsingData: { remove: async () => { log.browsingData++; await clearing; } },
  };

  const fetch = async (input, init) => {
    const u = new URL(typeof input === "string" ? input : input.url);
    log.fetches.push(u.href);
    if (u.hostname !== "127.0.0.1") throw new Error(`test refuses to fetch ${u.href}`);
    if (server) {
      let data;
      try {
        data = await server(u.pathname, init && init.body ? JSON.parse(init.body) : undefined);
      } catch (e) {
        if (!e.status) throw e;  // an HTTP error reply rather than the server being down
        return { ok: false, status: e.status, json: async () => ({}) };
      }
      return { ok: true, status: 200, json: async () => clone(data) };
    }
    if (status && u.pathname === "/status") {
      return { ok: true, status: 200, json: async () => clone(status) };
    }
    throw new Error("network disabled in tests");
  };

  const ctx = vm.createContext({
    chrome, fetch, console: { log() {}, warn() {}, error() {}, info() {} },
    URL, AbortSignal, Promise, JSON, Date, Math, Error, Object, Array, String, Number, RegExp, Set, Map,
    structuredClone,
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: () => {},
  });
  vm.runInContext(fs.readFileSync(BG_FILE, "utf8"), ctx, { filename: BG_FILE });

  const world = {
    store, openTabs, log, timers, listeners,
    // Send a content-script message from tab `tabId` and resolve with the reply.
    send: (msg, tabId) => new Promise((resolve) => {
      const sender = { id: EXT_ID, tab: { id: tabId, url: openTabs.get(tabId)?.url } };
      // JSON round trip: the reply's objects come from the vm's realm (deepStrictEqual checks prototypes).
      const async = listeners.message[0](msg, sender, (r) => resolve(r === undefined ? r : JSON.parse(JSON.stringify(r))));
      if (!async) resolve(undefined);
    }),
    // Fire every pending setTimeout callback (the 5 s startup resume) and let it finish.
    runTimers: async () => { const t = timers.splice(0); for (const { fn } of t) fn(); await flush(); },
    alarm: async (name = "check") => { for (const f of listeners.alarm) f({ name }); await flush(); },
    closeTab: async (id) => { openTabs.delete(id); for (const f of listeners.removed) f(id, {}); await flush(); },
    replaceTab: async (added, removed) => {
      openTabs.set(added, { ...openTabs.get(removed), id: added });
      openTabs.delete(removed);
      for (const f of listeners.replaced) f(added, removed);
      await flush();
    },
    // From now on chrome.storage refuses writes.
    failSets: (message) => { setError = message; },
    // From now on clearing browsing data takes until the returned function is called.
    holdClearing: () => {
      let done;
      clearing = new Promise((r) => { done = r; });
      return async () => { clearing = null; done(); await flush(); };
    },
    // From now on calls named `what` (see `held`) wait until the returned function is called.
    hold: (what) => {
      let done;
      held.set(what, new Promise((r) => { done = r; }));
      return async () => { held.delete(what); done(); await flush(); };
    },
    ready: () => flush(),
  };
  return world;
}

module.exports = { makeWorld, flush, BG_FILE };
