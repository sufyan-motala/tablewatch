// Helpers for the local end-to-end test. Everything here talks to 127.0.0.1 only:
//   - a fake OpenTable-like site (static pages),
//   - a webhook sink standing in for ntfy/Slack,
//   - the real tablewatch Python server (spawned),
//   - a tiny "browser": jsdom pages running the REAL lib.js + sites/opentable.js + content.js, plus the
//     REAL background.js in a node vm, all wired through stubbed chrome.* APIs.
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const vm = require("node:vm");
const { spawn } = require("node:child_process");
const { JSDOM, VirtualConsole } = require("jsdom");

const EXT = path.join(__dirname, "..", "..");
const REPO = path.join(EXT, "..");
const PAGES = path.join(__dirname, "pages");
const read = (p) => fs.readFileSync(p, "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The adapter only needs a hostname matching /(^|\.)opentable\./. This name is never resolved: the
// harness maps it to 127.0.0.1 itself (see Browser.navigate) and refuses every other host.
const FAKE_HOST = "opentable.localhost";

async function waitUntil(fn, ms, what) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await sleep(100);
  }
}

// ---------------------------------------------------------------- ports
const canListen = (port) => new Promise((resolve) => {
  const s = net.createServer();
  s.once("error", () => resolve(false));
  s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
});
async function freePort(from = 8791) {  // spare port for the tablewatch server (8765 is the real one)
  for (let p = from; p < from + 200; p++) if (await canListen(p)) return p;
  throw new Error(`no free port from ${from}`);
}

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
const close = (server) => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); });

// ---------------------------------------------------------------- fake site
function tomorrowIn(tz) {
  const d = new Date(Date.now() + 36e5 * 24);
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(d);  // YYYY-MM-DD
}

async function startFakeSite() {
  const state = { open: false, requests: [], completeHits: 0 };
  const page = (name, date) => read(path.join(PAGES, name)).replaceAll("{{DATE}}", date);
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    state.requests.push(`${req.method} ${u.pathname}${u.search}`);
    if (/^\/booking\/(complete|confirm)/.test(u.pathname)) state.completeHits++;  // must stay 0
    const date = (u.searchParams.get("dateTime") || u.searchParams.get("datetime") || "").slice(0, 10) || "2099-01-01";
    let body = null;
    if (u.pathname === "/") body = page("home.html", date);
    else if (u.pathname === "/r/some-restaurant-toronto") body = page(state.open ? "restaurant-open.html" : "restaurant-empty.html", date);
    else if (u.pathname === "/booking/details") body = page("booking-details.html", date);
    res.writeHead(body ? 200 : 404, { "Content-Type": "text/html; charset=utf-8" });
    res.end(body || "<h1>not found</h1>");
  });
  const port = await listen(server);
  return { port, state, close: () => close(server) };
}

// ---------------------------------------------------------------- webhook sink (the "phone")
async function startSink() {
  const got = [];
  const server = http.createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => { try { got.push(JSON.parse(b)); } catch { got.push({ raw: b }); } res.end("ok"); });
  });
  const port = await listen(server);
  return { port, url: `http://127.0.0.1:${port}/hook`, got, texts: () => got.map((g) => g.text || g.raw || ""), close: () => close(server) };
}

// ---------------------------------------------------------------- the real tablewatch server
const running = new Set();
const killAll = () => { for (const p of running) { try { process.kill(-p.pid, "SIGKILL"); } catch { /* gone */ } } };
process.on("exit", killAll);  // last resort if a test run is interrupted

function configYaml({ mode, dataDir, fakePort, webhook }) {
  return `settings:
  timezone: America/Toronto
  mode: ${mode}
  poll_interval_seconds: 30
  jitter_seconds: 0
  page_gap_seconds: [0, 0]
  data_dir: ${dataDir}
  ntfy_topic: null
  webhook_url: ${webhook}
targets:
  - name: e2e-fake-restaurant
    url: http://${FAKE_HOST}:${fakePort}/r/some-restaurant-toronto
    party_size: 2
    next_days: 1
    next_days_from: 1
    earliest: "17:00"
    latest: "21:00"
    preferred: "19:00"
    seating: [any]
`;
}

async function startServer({ mode, dataDir, fakePort, webhook, workDir }) {
  if (mode !== "alert" && mode !== "rehearse") throw new Error(`refusing to run the e2e server in mode ${mode}`);
  const port = await freePort();
  const cfg = path.join(workDir, `config-${mode}.yaml`);
  fs.writeFileSync(cfg, configYaml({ mode, dataDir, fakePort, webhook }));
  const env = { ...process.env, LOG_LEVEL: "INFO" };
  for (const k of ["TABLEWATCH_MODE", "NTFY_TOPIC", "NTFY_TOKEN", "TABLEWATCH_CONFIG"]) delete env[k];  // config file decides
  const child = spawn("uv", ["run", "--offline", "python", "-m", "tablewatch", "serve", "--config", cfg,
    "--data-dir", dataDir, "--host", "127.0.0.1", "--port", String(port)],
  { cwd: REPO, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });  // own process group: kill uv + python together
  running.add(child);
  const lines = [];
  let exited = null;
  const onData = (c) => lines.push(...String(c).split("\n").filter(Boolean));
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  child.on("exit", (code, sig) => { exited = { code, sig }; running.delete(child); });
  const srv = {
    port, mode, lines, child,
    log: () => lines.join("\n"),
    get(p) { return httpJson(port, p); },
    async stop() {
      if (exited) return;
      try { process.kill(-child.pid, "SIGTERM"); } catch { /* gone */ }
      try { await waitUntil(() => exited, 4000, "server exit"); } catch { try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ } await waitUntil(() => exited, 4000, "server kill"); }
    },
  };
  try {
    await waitUntil(async () => {
      if (exited) throw new Error(`server exited early (${JSON.stringify(exited)}):\n${srv.log()}`);
      return httpJson(port, "/health").then((j) => j.ok, () => false);
    }, 20000, "/health");
  } catch (e) { await srv.stop(); throw e; }
  return srv;
}

// Same headers background.js sends. (No Origin, like curl.)
async function httpJson(port, p) {
  const r = await fetch(`http://127.0.0.1:${port}${p}`, { headers: { "X-Tablewatch": "1" } });
  return r.json();
}

// ---------------------------------------------------------------- the "browser"
// background.js runs unmodified in a vm, except its hard-coded SERVER constant (the real extension
// talks to 127.0.0.1:8765) is pointed at the spare port. content.js runs unmodified in jsdom except
// `location.assign(` -> `window.__twNavigate(` : jsdom can't navigate, so the harness does it.
function loadBackground(serverPort, manifest) {
  const store = {};
  let onMessage = null;
  const chrome = {
    runtime: { id: "tablewatch-e2e", getManifest: () => manifest, onMessage: { addListener: (fn) => { onMessage = fn; } } },
    storage: { local: {
      async get(keys) {
        const ks = typeof keys === "string" ? [keys] : keys;
        return Object.fromEntries(ks.filter((k) => k in store).map((k) => [k, JSON.parse(JSON.stringify(store[k]))]));
      },
      async set(o) { for (const [k, v] of Object.entries(o)) store[k] = JSON.parse(JSON.stringify(v)); },
    } },
    tabs: { get: async () => ({ id: 1, url: "" }), update: async () => ({}), query: async () => [], sendMessage: async () => {},
            onRemoved: { addListener() {} }, onReplaced: { addListener() {} } },
    alarms: { get: (_n, cb) => cb(undefined), create() {}, onAlarm: { addListener() {} } },  // no 1-minute recovery timer
    windows: { create: async () => ({ tabs: [{ id: 1 }] }) },
    browsingData: { remove: async () => { throw new Error("browsingData is not available in the e2e harness"); } },
  };
  const src = read(path.join(EXT, "background.js"));
  const needle = 'const SERVER = "http://127.0.0.1:8765";';
  if (!src.includes(needle)) throw new Error("background.js no longer has the SERVER line the e2e harness patches");
  vm.runInNewContext(src.replace(needle, `const SERVER = "http://127.0.0.1:${serverPort}";`),
    { chrome, fetch, AbortSignal, URL, console, setTimeout, clearTimeout, Promise, JSON });
  return {
    store,
    send: (msg) => new Promise((resolve) => {  // what chrome.runtime.sendMessage does from a tab
      const keep = onMessage(JSON.parse(JSON.stringify(msg)), { id: "tablewatch-e2e", tab: { id: 1 } }, (r) => resolve(JSON.parse(JSON.stringify(r))));
      if (keep !== true) resolve(undefined);
    }),
  };
}

class Browser {
  constructor({ serverPort, fakePort }) {
    this.fakePort = fakePort;
    this.manifest = JSON.parse(read(path.join(EXT, "manifest.json")));
    this.bg = loadBackground(serverPort, this.manifest);
    this.window = null;
    this.visited = [];       // every URL "loaded"
    this.completeClicks = 0; // clicks on the booking form's Complete button (must stay 0)
    this.consoleErrors = [];
    this.pageErrors = [];
  }

  // Load `url` (http://opentable.localhost:<fakePort>/...) as a fresh page. The HTML comes from
  // 127.0.0.1:<fakePort>; any other host is refused, so nothing can reach a live site.
  async navigate(url) {
    const u = new URL(url);
    if (!(u.hostname === FAKE_HOST || u.hostname === "127.0.0.1") || Number(u.port) !== this.fakePort) {
      throw new Error(`harness refuses to load ${url}: only the local fake site is allowed`);
    }
    if (this.window) { this.window.close(); this.window = null; }  // like leaving the page: its timers die
    const html = await (await fetch(`http://127.0.0.1:${this.fakePort}${u.pathname}${u.search}`)).text();
    this.visited.push(url);

    const vc = new VirtualConsole();
    vc.on("jsdomError", (e) => this.pageErrors.push(String(e.message || e)));
    vc.on("error", (...a) => this.consoleErrors.push(a.join(" ")));
    const dom = new JSDOM(html, { url, runScripts: "outside-only", virtualConsole: vc });
    const w = dom.window;
    const P = w.HTMLElement.prototype;  // jsdom has no layout
    if (!Object.getOwnPropertyDescriptor(P, "innerText")) Object.defineProperty(P, "innerText", { get() { return this.textContent; }, configurable: true });
    Object.defineProperty(P, "offsetWidth", { get() { return 1; }, configurable: true });

    // The trap: nothing may click the final booking button. Capture phase, so nothing can hide it.
    for (const b of w.document.querySelectorAll("[data-test='complete-reservation-button']")) {
      b.addEventListener("click", (ev) => { this.completeClicks++; ev.preventDefault(); }, true);
    }
    w.__twNavigate = (to) => setImmediate(() => this.navigate(new URL(to, url).href).catch((e) => this.pageErrors.push(`navigate: ${e.message}`)));
    w.chrome = {
      runtime: { id: "tablewatch-e2e", getManifest: () => this.manifest, sendMessage: (m) => this.bg.send(m), onMessage: { addListener() {} } },
    };
    w.eval(read(path.join(EXT, "lib.js")) + "\nwindow.TW = TW;");  // as the manifest does: lib, adapter, content
    w.eval(read(path.join(EXT, "sites", "opentable.js")));
    const content = read(path.join(EXT, "content.js"));
    if (!content.includes("location.assign(")) throw new Error("content.js no longer calls location.assign(; update the e2e harness");
    w.eval(content.replaceAll("location.assign(", "window.__twNavigate("));
    this.window = w;
    return w;
  }

  // Press the bar's Start button, like the user does in the bot tab.
  async start() {
    await waitUntil(() => this.window.document.querySelector("#tablewatch-bar button"), 3000, "tablewatch bar");
    this.window.document.querySelector("#tablewatch-bar button").click();
  }
  barText() { const b = this.window && this.window.document.querySelector("#tablewatch-bar span"); return b ? b.textContent : ""; }
  get path() { return this.window ? this.window.location.pathname : null; }
  close() { if (this.window) { this.window.close(); this.window = null; } }
}

module.exports = { FAKE_HOST, sleep, waitUntil, freePort, tomorrowIn, startFakeSite, startSink, startServer, Browser };
