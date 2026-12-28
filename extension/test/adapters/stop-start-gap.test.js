// Stop and Start while older async work (the plan fetch, a report) is still in flight: it must not act on the new
// rotation. Runs the real content.js in jsdom against the real background.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { load } = require("./load.js");
const { makeWorld } = require("../bgworld.js");

const ORIGIN = "https://www.opentable.com";
const PAGE = `${ORIGIN}/r/t`;
const BUSY = "https://cdn.otstatic.com/maintenance.html";
const CONTENT = fs.readFileSync(path.join(__dirname, "..", "..", "content.js"), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what) {
  for (const end = Date.now() + 5000; !fn(); await sleep(5)) assert.ok(Date.now() < end, `timed out waiting for ${what}`);
}
const check = { target: "t", date: "2099-01-02", url: PAGE, earliest: "00:00", latest: "23:59", preferred: "19:00" };
const plan = { mode: "rehearse", not_before: "", page_gap_ms: [60000, 60000], round_gap_ms: [60000, 60000], checks: [check] };
const owed = { type: "failed", target: "u", slot: "2099-01-02T19:00", href: PAGE, message: "x" };
const onPage = { plan, idx: 0, expect: 0 };  // the bot tab arriving on the page of the check

// Opens the bot tab with state `st` and holds it at `held`: a report type, "/plan" (the first one) or "wait" (for
// times). The new rotation gets an empty plan, so it ends up waiting on one timer. Timers of a second or more
// only run through fire().
function open(ctx, { held, st = onPage, url = PAGE, setup = () => {}, planFails = false }) {
  const waiting = [];
  const events = [];
  let plans = 0;
  const hold = () => new Promise((r) => waiting.push(r));
  const world = makeWorld({
    storage: { bot: { tabId: 1, armed: true, st: { armed: true, origin: ORIGIN, unsent: [], ...st } } },
    tabs: [{ id: 1, url }],
    server: async (p, body) => {
      if (p === "/plan") {
        const first = ++plans === 1;
        if (first && held === "/plan") {
          await hold();
          if (planFails) throw new Error("server down");
          return plan;
        }
        if (first && st.firstPlan) return st.firstPlan;
        return { ...plan, checks: [] };
      }
      if (p === "/event") {
        events.push(body.type);
        if (body.type === held && events.filter((e) => e === held).length === 1) await hold();
      }
      return { ok: true };
    },
  });
  const { window, virtualConsole } = load("restaurant-open.html", url);
  ctx.after(() => window.close());
  const timers = new Map();
  const realSet = window.setTimeout.bind(window), realClear = window.clearTimeout.bind(window);
  let id = 1e6;
  window.setTimeout = (fn, ms) => (ms >= 1000 ? (timers.set(++id, fn), id) : realSet(fn, ms));
  window.clearTimeout = (t) => { timers.delete(t); realClear(t); };
  const site = window.TW.siteFor(window.location);
  site.signedOut = () => false;
  site.readSlots = () => ({ found: true, slots: [{ when: "2099-01-02T19:00", href: PAGE }] });
  window.TW.waitFor = async (fn) => {
    if (held === "wait") await hold();
    return fn();
  };
  setup(site, window);
  window.chrome = { runtime: { id: "x", getManifest: () => ({ version: "0" }), onMessage: { addListener() {} },
    sendMessage: async (m) => {
      if (m.op === held && window.holdSave !== false) {
        if (window.holdSave) window.holdSave = false;  // armed by a test: hold that one save only
        await hold();
      }
      return world.send(JSON.parse(JSON.stringify(m)), 1);
    } } };
  window.eval(CONTENT);
  const text = () => window.document.querySelector("#tablewatch-bar span")?.textContent || "";
  return {
    events, timers, text, world, window, virtualConsole, isWaiting: () => waiting.length > 0,
    press: () => window.document.querySelector("#tablewatch-bar button").click(),
    release: async () => { waiting.splice(0).forEach((r) => r()); await sleep(50); },
    fire: async () => { const fns = [...timers.values()]; timers.clear(); fns.forEach((f) => f()); await sleep(50); },
  };
}

async function stopAndStart(t) {
  t.press();
  await until(() => /: stopped/.test(t.text()), "Stop");
  await until(() => t.events.includes("stopped"), "the stop report");
  t.press();
  await until(() => t.events.includes("hello"), "Start");
  await sleep(50);
}

const throws = (site) => { site.readSlots = () => { throw new Error("boom"); }; };
const opens = (fn) => (site) => { site.openSlot = (slot, bot) => fn(bot); };
const reportThen = (type, fn) => opens(async (bot) => { await bot.event({ type }); return fn(bot); });

// Holds the first state save made by `fn`.
const saving = (fn) => (site, window) => {
  window.holdSave = false;
  site.openSlot = (slot, bot) => { window.holdSave = true; return fn(bot); };
};

for (const [what, opts] of [
  ["the flush of unsent events", { held: "failed", st: { unsent: [owed] } }],
  ["the plan fetch", { held: "/plan", st: {} }],
  ["a plan fetch that fails", { held: "/plan", st: {}, planFails: true }],
  ["the idle report", { held: "idle", st: { firstPlan: { ...plan, checks: [] } } }],
  ["the round report", { held: "round", st: { firstPlan: plan } }],
  ["the busy-page report", { held: "blocked", url: BUSY }],
  ["a step that then throws", { held: "wait", setup: throws }],
  ["the error report", { held: "error", setup: throws }],
  ["the rehearsal report", { held: "rehearsed", setup: opens((bot) => bot.rehearsed()) }],
  ["an adapter report before the rehearsal", { held: "booking_page", setup: reportThen("booking_page", (b) => b.rehearsed()) }],
  ["an adapter report before a skip", { held: "warn", setup: reportThen("warn", (b) => b.skip()) }],
  ["the save of a booking", { held: "save", setup: saving((bot) => bot.booked(PAGE)) }],
  ["the save of a failed booking", { held: "save", setup: saving((bot) => bot.failed("no table")) }],
]) {
  test(`Stop and Start during ${what} leaves the new rotation alone`, async (ctx) => {
    const t = open(ctx, opts);
    await until(t.isWaiting, what);
    const count = (type) => t.events.filter((e) => e === type).length;
    await stopAndStart(t);
    const before = ["error", "round", "rehearsed", "reset"].map(count);
    const waiting = [...t.timers.keys()];  // set already, unless the new rotation waits on the old flush
    await t.release();
    await until(() => /next look in/.test(t.text()), `the new rotation (bar: ${t.text()})`);
    if (waiting.length) assert.deepEqual([...t.timers.keys()], waiting, "the new rotation's own timer");
    assert.equal(t.timers.size, 1, "only the new rotation's timer");
    assert.equal(count("idle"), opts.held === "idle" ? 2 : 1, "one idle from the new rotation");
    assert.deepEqual(["error", "round", "rehearsed", "reset"].map(count), before, "nothing new from the old work");
    // -1: the new rotation is waiting with an empty plan. The held saves are by steps already on check 0.
    if (opts.held !== "save") assert.equal(t.world.store.bot.st.idx, -1, "the new rotation's position is untouched");
  });
}

// jsdom can't navigate; it reports each attempt on its virtual console instead.
function navigations(t) {
  const seen = [];
  t.virtualConsole.on("jsdomError", (e) => { if (/navigation/.test(e.message)) seen.push(e); });
  return seen;
}

test("Stop and Start in the minute after an error: the old retry does not navigate", async (ctx) => {
  const t = open(ctx, { setup: throws });
  const seen = navigations(t);
  await until(() => /retrying in 1m/.test(t.text()), "the error");
  const [retry] = t.timers.values();
  await stopAndStart(t);
  await until(() => /next look in/.test(t.text()), "the new rotation");
  retry();
  await sleep(50);
  assert.equal(seen.length, 0);
});

test("the retry after an error still navigates when nothing replaced it", async (ctx) => {
  const t = open(ctx, { setup: throws });
  const seen = navigations(t);
  await until(() => /retrying in 1m/.test(t.text()), "the error");
  await t.fire();
  assert.equal(seen.length, 1);
});

for (const stop of [true, false]) test(`${stop ? "Stop" : "no Stop"} while the state is saved before a page change: ${stop ? "no " : ""}navigation`, async (ctx) => {
  const t = open(ctx, { held: "save", st: { firstPlan: { ...plan, checks: [{ ...check, url: `${ORIGIN}/r/other` }] } } });
  const seen = navigations(t);
  // every save is held: once the round is reported the step is waiting in go()
  await until(() => t.events.includes("round"), "the round");
  await sleep(100);
  if (stop) {
    t.press();
    await until(() => /: stopped/.test(t.text()), "Stop");
  }
  await t.release();
  assert.equal(seen.length, stop ? 0 : 1);
});
