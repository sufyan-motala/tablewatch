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

// The target URL has to pass the server's real validation (src/tablewatch/sites.py: https:// and an
// OpenTable host), so the fake site is addressed as https://<FAKE_HOST>/... . That name is NEVER
// resolved or contacted: the harness's "browser" maps exactly this origin to the local fake site on
// 127.0.0.1 (see Browser.navigate) and hard-refuses every other host. Every network path in this
// process is guarded too (guardedFetch below): only 127.0.0.1 is reachable.
const FAKE_HOST = "tablewatch-e2e.opentable.com";
const FAKE_ORIGIN = `https://${FAKE_HOST}`;

// ---------------------------------------------------------------- network guard
// Every fetch the harness (or background.js in its vm) makes goes through this: loopback only, and
// optionally only the given ports. Anything else throws and is recorded in `blocked`.
const blocked = [];
const realFetch = globalThis.fetch;
function guardedFetch(allowPorts) {
  return (input, init) => {
    const u = new URL(typeof input === "string" ? input : input.url);
    const ok = u.protocol === "http:" && u.hostname === "127.0.0.1" && (!allowPorts || allowPorts().includes(Number(u.port)));
    if (!ok) {
      blocked.push(u.href);
      return Promise.reject(new Error(`e2e harness refuses to fetch ${u.href}: only the local servers are allowed`));
    }
    return realFetch(input, init);
  };
}
globalThis.fetch = guardedFetch();  // the test file's own fetches too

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
// Spare port for the tablewatch server: 18810-18819 (never 8765, the real one). The fake site and the
// webhook sink take ephemeral ports from the OS.
const SERVER_PORTS = [18810, 18819];
async function freePort([from, to] = SERVER_PORTS) {
  const n = to - from + 1, start = Math.floor(Math.random() * n);  // random start: parallel runs spread out
  for (let i = 0; i < n; i++) { const p = from + ((start + i) % n); if (await canListen(p)) return p; }
  throw new Error(`no free port in ${from}-${to} for the e2e tablewatch server`);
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

function configYaml({ mode, dataDir, webhook }) {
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
    url: ${FAKE_ORIGIN}/r/some-restaurant-toronto
    party_size: 2
    next_days: 1
    next_days_from: 1
    earliest: "17:00"
    latest: "21:00"
    preferred: "19:00"
    seating: [any]
`;
}

async function startServerOnce({ mode, dataDir, webhook, workDir }) {
  if (mode !== "alert" && mode !== "rehearse") throw new Error(`refusing to run the e2e server in mode ${mode}`);
  if (!/^http:\/\/127\.0\.0\.1:\d+\//.test(webhook)) throw new Error(`refusing a non-local webhook ${webhook}`);
  const port = await freePort();
  const cfg = path.join(workDir, `config-${mode}.yaml`);
  fs.writeFileSync(cfg, configYaml({ mode, dataDir, webhook }));
  const env = { ...process.env, LOG_LEVEL: "INFO" };
  for (const k of Object.keys(env)) if (/^(TABLEWATCH_|NTFY_|WEBHOOK)/.test(k)) delete env[k];  // config file decides
  const child = spawn("uv", ["run", "--offline", "python", "-m", "tablewatch", "serve", "--config", cfg,
    "--data-dir", dataDir, "--host", "127.0.0.1", "--port", String(port)],
  { cwd: REPO, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });  // own process group: kill uv + python together
  running.add(child);
  const lines = [];
  let exited = null;
  const onData = (c) => lines.push(...String(c).split("\n").filter(Boolean));
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  // "close", not "exit": fires after stdout/stderr are drained, so the log (e.g. a bind error) is complete.
  child.on("close", (code, sig) => { exited = { code, sig }; running.delete(child); });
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
  // Ready = OUR child logged that it bound the port (it does so after bind), then /health answers. Just
  // polling /health could reach another run's server if two runs raced for the same port.
  const bound = `tablewatch server on http://127.0.0.1:${port} `;
  try {
    await waitUntil(async () => {
      if (exited) throw Object.assign(new Error(`server exited early (${JSON.stringify(exited)}):\n${srv.log()}`), { exited: true });
      return lines.some((l) => l.includes(bound)) && httpJson(port, "/health").then((j) => j.ok, () => false);
    }, 60000, `the server to bind ${port} and answer /health`);
  } catch (e) { await srv.stop(); throw e; }
  return srv;
}

// The port check and the server's bind aren't atomic: if another process takes the port in between,
// the server exits with "Address already in use" and we try the next free one.
async function startServer(opts, attempts = 10) {
  for (let i = 1; ; i++) {
    try { return await startServerOnce(opts); } catch (e) {
      if (!(e.exited && /Address already in use/i.test(e.message)) || i >= attempts) throw e;
      await sleep(200 + Math.random() * 500);
    }
  }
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
    runtime: { id: "tablewatch-e2e", getManifest: () => manifest, onMessage: { addListener: (fn) => { onMessage = fn; } }, onStartup: { addListener() {} } },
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
    { chrome, fetch: guardedFetch(() => [serverPort]), AbortSignal, URL, console, setTimeout, clearTimeout, Promise, JSON });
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
    this.refused = [];       // page loads refused because they weren't the fake origin (must stay empty)
  }

  // Load `url` (https://<FAKE_HOST>/...) as a fresh page. The HTML comes from 127.0.0.1:<fakePort>;
  // any other origin (another host, http://, an explicit port) is refused, so nothing can reach a live site.
  async navigate(url) {
    const u = new URL(url);
    if (u.origin !== FAKE_ORIGIN) {
      this.refused.push(url);
      throw new Error(`harness refuses to load ${url}: only ${FAKE_ORIGIN} (the local fake site) is allowed`);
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
    // No network from the page: jsdom's XHR/WebSocket would really connect, so replace them before any
    // script runs. (jsdom loads no subresources here and can't submit forms or follow links.)
    const refuse = (what) => function () { blocked.push(`${what} from ${url}`); throw new Error(`e2e harness: ${what} is not allowed`); };
    for (const k of ["fetch", "XMLHttpRequest", "WebSocket", "EventSource"]) w[k] = refuse(k);
    w.navigator.sendBeacon = refuse("sendBeacon");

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

module.exports = { FAKE_HOST, FAKE_ORIGIN, SERVER_PORTS, blocked, sleep, waitUntil, freePort, tomorrowIn, startFakeSite, startSink, startServer, Browser };
