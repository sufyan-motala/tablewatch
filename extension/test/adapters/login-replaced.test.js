// Stop, or Stop and Start, while a login report is still on its way to the server: the old wait for a sign-in must
// not take over the page from what came after it. Runs the real content.js in jsdom against the real background.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { load } = require("./load.js");
const { makeWorld } = require("../bgworld.js");

const ORIGIN = "https://www.opentable.com";
const PAGE = `${ORIGIN}/r/t`;
const CONTENT = fs.readFileSync(path.join(__dirname, "..", "..", "content.js"), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what) {
  for (const end = Date.now() + 5000; !fn(); await sleep(5)) assert.ok(Date.now() < end, `timed out waiting for ${what}`);
}

// Opens the bot tab with state `st`. Reports of type `held` don't return until release(). Timers of a second or
// more only run through fire().
function open(ctx, st, held) {
  const waiting = [];
  const events = [];
  const world = makeWorld({
    storage: { bot: { tabId: 1, armed: true, st: { armed: true, origin: ORIGIN, unsent: [], ...st } } },
    tabs: [{ id: 1, url: PAGE }],
    server: async (p, body) => {
      if (p === "/plan") return { mode: "rehearse", page_gap_ms: [60000, 60000], round_gap_ms: [60000, 60000], checks: [] };
      if (p === "/event") events.push(body.type);
      if (p === "/event" && body.type === held) await new Promise((r) => waiting.push(r));
      return { ok: true };
    },
  });
  const { window } = load("restaurant-open.html", PAGE);
  ctx.after(() => window.close());
  const timers = new Map();
  const realSet = window.setTimeout.bind(window), realClear = window.clearTimeout.bind(window);
  let id = 1e6;
  window.setTimeout = (fn, ms) => (ms >= 1000 ? (timers.set(++id, fn), id) : realSet(fn, ms));
  window.clearTimeout = (t) => { timers.delete(t); realClear(t); };
  const page = { signedOut: true };
  window.TW.siteFor(window.location).signedOut = () => page.signedOut;
  window.chrome = { runtime: { id: "x", getManifest: () => ({ version: "0" }), onMessage: { addListener() {} },
    sendMessage: (m) => world.send(JSON.parse(JSON.stringify(m)), 1) } };
  window.eval(CONTENT);
  const text = () => window.document.querySelector("#tablewatch-bar span")?.textContent || "";
  return Object.assign(page, { window,
    events, timers, text, isWaiting: () => waiting.length > 0,
    press: () => window.document.querySelector("#tablewatch-bar button").click(),
    release: async () => { waiting.splice(0).forEach((r) => r()); await sleep(50); },
    fire: async () => { const fns = [...timers.values()]; timers.clear(); fns.forEach((f) => f()); await sleep(20); },
  });
}

const check = { target: "t", date: "2099-01-02", url: PAGE };
const plan = { mode: "rehearse", page_gap_ms: [60000, 60000], round_gap_ms: [60000, 60000], checks: [check] };
const longAgo = () => Date.now() - 60 * 60000;
const reports = [
  ["the first login report", "login_required", () => ({ plan, idx: 0, expect: 0 }), async () => {}],
  ["a login reminder", "login_required", () => ({ plan, idx: 0, login: longAgo() }), (t) => t.fire()],
  ["the signed-in report", "login_ok", () => ({ plan, idx: 0, login: Date.now() }), (t) => { t.signedOut = false; return t.fire(); }],
];

for (const [what, type, st, begin] of reports) {
  async function pending(ctx) {
    const t = open(ctx, st(), type);
    if (st().login) await until(() => t.timers.size && t.window.document.readyState === "complete", "the login poll");
    await begin(t);
    await until(t.isWaiting, what);
    t.press();
    await until(() => /: stopped/.test(t.text()), "Stop");
    return t;
  }

  test(`Stop during ${what} leaves the tab stopped`, async (ctx) => {
    const t = await pending(ctx);
    await t.release();
    assert.match(t.text(), /: stopped/);
    await t.fire();
    assert.match(t.text(), /: stopped/);
  });

  test(`Stop and Start during ${what} leaves the new rotation running, once`, async (ctx) => {
    const t = await pending(ctx);
    await until(() => t.events.includes("stopped"), "the stop report");
    t.press();
    await until(() => /next look in/.test(t.text()), "the new rotation");
    const [timer] = t.timers.keys();
    await t.release();
    assert.match(t.text(), /next look in/);
    assert.deepEqual([...t.timers.keys()], [timer], "only the new rotation's timer");
    assert.equal(t.events.filter((e) => e === "idle").length, 1, "one round started");
  });
}
