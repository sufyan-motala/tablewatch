// Stop and Start while a restaurant page is still being checked (up to 15s waiting for times, then the reports): the
// old check must not act on the new rotation. Runs the real content.js in jsdom against the real background.js.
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
const check = { target: "t", date: "2099-01-02", url: PAGE, earliest: "00:00", latest: "23:59", preferred: "19:00" };

// Opens the bot tab on the page for `c`, and holds it at `held`: "wait" (the wait for times) or a report type, or "clear" (the data reset
// after a broken page).
// The new rotation gets an empty plan, so it ends up waiting on one timer. Timers of a second or more never run.
function open(ctx, held, c, mode) {
  const waiting = [];
  const events = [];
  const plan = { mode, not_before: "", page_gap_ms: [60000, 60000], round_gap_ms: [60000, 60000], checks: [c] };
  const hold = () => new Promise((r) => waiting.push(r));
  const server = { planHeld: false };
  const world = makeWorld({
    storage: { bot: { tabId: 1, armed: true, st: { armed: true, plan, idx: 0, expect: 0, origin: ORIGIN, unsent: [] } } },
    tabs: [{ id: 1, url: PAGE }],
    server: async (p, body) => {
      if (p === "/plan") {
        if (server.planHeld) await new Promise(() => {});
        return { ...plan, checks: [] };
      }
      if (p === "/event") events.push(body.type);
      if (p === "/event" && body.type === held) await hold();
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
  const site = window.TW.siteFor(window.location);
  site.signedOut = () => false;
  const broken = held === "clear" || held === "reset";
  if (broken) site.readSlots = () => ({ found: false, slots: [] });
  window.TW.waitFor = async (fn) => {
    if (held === "wait") await hold();
    if (broken) window.document.title = "Something went wrong";
    return fn();
  };
  window.chrome = { runtime: { id: "x", getManifest: () => ({ version: "0" }), onMessage: { addListener() {} },
    sendMessage: async (m) => {
      if (m.op === held) await hold();
      return world.send(JSON.parse(JSON.stringify(m)), 1);
    } } };
  window.eval(CONTENT);
  const text = () => window.document.querySelector("#tablewatch-bar span")?.textContent || "";
  return {
    events, timers, text, server, isWaiting: () => waiting.length > 0,
    press: () => window.document.querySelector("#tablewatch-bar button").click(),
    release: async () => { waiting.splice(0).forEach((r) => r()); await sleep(50); },
  };
}

const redirected = { ...check, url: `${ORIGIN}/r/old-name` };
for (const [what, held, c, mode] of [
  ["the wait for times", "wait", check, "rehearse"],
  ["the redirect report", "log", redirected, "rehearse"],
  ["the check report", "check", check, "rehearse"],
  ["the found report", "found", check, "alert"],
  ["the data reset after a broken page", "clear", check, "rehearse"],
  ["the reset report after a broken page", "reset", check, "rehearse"],
]) {
  async function stopAndStart(ctx, planHeld) {
    const t = open(ctx, held, c, mode);
    await until(t.isWaiting, what);
    t.press();
    await until(() => /: stopped/.test(t.text()), "Stop");
    await until(() => t.events.includes("stopped"), "the stop report");
    t.server.planHeld = planHeld;
    t.press();
    return t;
  }
  const oldReports = (t) => t.events.filter((e) => ["error", "check", "found", "reset"].includes(e));

  test(`Stop and Start during ${what}, plan still loading: no error from the old check`, async (ctx) => {
    const t = await stopAndStart(ctx, true);
    await until(() => t.events.includes("hello"), "the new rotation");
    const before = oldReports(t);
    await t.release();
    assert.deepEqual(oldReports(t), before, "nothing new from the old check");
    assert.equal(t.timers.size, 0, "no timer from the old check");
  });

  test(`Stop and Start during ${what} leaves the new rotation's timer alone`, async (ctx) => {
    const t = await stopAndStart(ctx, false);
    await until(() => /next look in/.test(t.text()), "the new rotation");
    const [timer] = t.timers.keys();
    const before = oldReports(t);
    await t.release();
    assert.match(t.text(), /next look in/);
    assert.deepEqual([...t.timers.keys()], [timer], "only the new rotation's timer");
    assert.deepEqual(oldReports(t), before, "nothing new from the old check");
  });
}
