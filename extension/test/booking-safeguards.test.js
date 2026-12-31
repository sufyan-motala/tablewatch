// The safeguards around a booking: the hold check, the "Book manually" hold, the click record and the not-the-bot
// check before the final button. Runs the real lib.js + content.js against the real background.js, with a stub page
// and a stub site adapter (no jsdom). Nothing real is contacted or booked: the "click" is a counter.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { makeWorld, flush } = require("./bgworld.js");

const read = (f) => fs.readFileSync(path.join(__dirname, "..", f), "utf8");
const SCRIPT = [read("lib.js"), `TW.register(window.__site);`, read("content.js")];

const ORIGIN = "https://www.opentable.com";
const DATE = "2099-01-02";
const SLOT = `${DATE}T19:00`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what) {
  for (const end = Date.now() + 5000; !fn(); await sleep(5)) assert.ok(Date.now() < end, `timed out waiting for ${what}`);
}

const check = (date = DATE) => ({ target: "t", date, url: `${ORIGIN}/r/t`, earliest: "00:00", latest: "23:59", preferred: "19:00" });
const planOf = (...checks) => ({ mode: "book", not_before: "", page_gap_ms: [60000, 60000], round_gap_ms: [60000, 60000], checks });

// The bot tab (1) arriving on the restaurant page of check #idx. `reply` answers POST /event.
function setup({ plan = planOf(check()), st = {}, storage = {}, reply = () => ({ ok: true, alerted: true }) } = {}) {
  const events = [];
  const api = { events, reply };
  api.world = makeWorld({
    storage: { bot: { tabId: 1, armed: true, st: { armed: true, origin: ORIGIN, unsent: [], plan, idx: 0, expect: 0, ...st } }, ...storage },
    tabs: [{ id: 1, url: `${ORIGIN}/r/t` }, { id: 2, url: `${ORIGIN}/` }],
    server: (p, body) => {
      if (p === "/plan") return plan;
      events.push(body);
      return api.reply(body);
    },
  });
  return api;
}

// Loads the page in tab 1. The stub adapter keeps the `bot` it was given when a slot was opened.
function open(s, { date = DATE, hook } = {}) {
  const page = { opened: [], bot: null, label: null, button: null };
  const element = (tag) => {
    const el = { tag, style: {}, textContent: "", append() {}, get innerText() { return el.textContent; } };
    if (tag === "span") page.label = el;
    if (tag === "button") page.button = el;
    return el;
  };
  const site = {
    name: "opentable", label: "OpenTable", home: ORIGIN, matches: () => true, signedOut: () => false, restaurantNames: () => [],
    readSlots: () => ({ found: true, slots: [{ when: `${date}T19:00`, href: `${ORIGIN}/book` }] }),
    openSlot: (slot, bot) => { page.opened.push(slot.when); page.bot = bot; },
    routeBooking() {},
  };
  const deliver = async (m) => JSON.parse(JSON.stringify(await s.world.send(JSON.parse(JSON.stringify(m)), 1)));
  const ctx = vm.createContext({
    window: { __site: site },
    location: { href: `${ORIGIN}/r/t`, origin: ORIGIN, pathname: "/r/t", hostname: "www.opentable.com", assign() {} },
    document: { title: "Restaurant", readyState: "complete", activeElement: null, createElement: element,
      body: { innerText: "A restaurant page with plenty of text on it.", prepend() {} },
      querySelector: () => null, querySelectorAll: () => [] },
    chrome: { runtime: { id: "x", getManifest: () => ({ version: "0" }), onMessage: { addListener() {} },
      sendMessage: (m) => (hook ? hook(m, deliver) : deliver(m)) } },
    console: { log() {}, warn() {}, error() {} },
    URL, Date, Math, JSON,
    // Long waits (countdowns, retries) never fire: a test ends where the bot starts waiting.
    setTimeout: (fn, ms) => (ms >= 1000 ? 0 : setTimeout(fn, ms)),
    clearTimeout,
  });
  vm.runInContext(SCRIPT.join("\n;\n"), ctx);
  page.press = () => page.button.onclick();
  return page;
}

const has = (s, type) => s.events.some((e) => e.type === type);
const checked = (s) => until(() => has(s, "check"), "the check report");
// The bot has gone for a slot and the adapter is about to press the final button.
async function atTheButton(s, opts) {
  const page = open(s, opts);
  await until(() => page.bot, "the slot to be opened");
  return page;
}
const inflight = (s) => s.world.store.inflight || [];
const held = async (s, target = "t") => (await s.world.send({ op: "held", target }, 1)).held;
const post = (s, ev) => s.world.send({ op: "api", path: "/event", body: ev }, 1);
const failure = (extra = {}) => ({ type: "failed", target: "t", slot: SLOT, message: "x", mode: "book", ...extra });
const isClickSave = (m) => m.op === "save" && !!(m.st.pending && m.st.pending.clicked);

// ---------------------------------------------------------------- the hold check

test("control: with no hold, the slot is opened", async () => {
  const s = setup();
  await atTheButton(s);
});

test("hold check answered with an error: nothing is opened, the error is reported", async () => {
  const s = setup();
  const page = open(s, { hook: (m, deliver) => (m.op === "held" ? { ok: false, error: "storage broke" } : deliver(m)) });
  await until(() => has(s, "error"), "the error report");
  assert.deepEqual(page.opened, []);
});

test("hold check that can't read the holds: nothing is opened", async () => {
  const s = setup();
  Object.defineProperty(s.world.store, "manual", { enumerable: true, configurable: true, get() { throw new Error("disk"); } });
  const page = open(s);
  await until(() => has(s, "error"), "the error report");
  assert.deepEqual(page.opened, []);
});

// ---------------------------------------------------------------- the "Book manually" hold

test("a held target: the slot is offered to the server as held, and not opened", async () => {
  const s = setup({ storage: { manual: [{ target: "t", slot: SLOT, at: Date.now() }] } });
  const page = open(s);
  await checked(s);
  await sleep(20);
  const report = s.events.find((e) => e.type === "check");
  assert.equal(report.held, true);
  assert.equal(report.slot, "");
  assert.deepEqual(page.opened, []);
});

test("a hold that ends mid-round: the date with a failed slot still waits for the next round", async () => {
  const later = "2099-01-03";
  const s = setup({ plan: planOf(check(), check(later)), st: { failedDates: { t: { [later]: Date.now() } } },
                    storage: { manual: [{ target: "t", slot: SLOT, at: Date.now() }] } });
  open(s);
  await checked(s);
  await flush();
  s.world.store.manual.length = 0;
  Object.assign(s.world.store.bot.st, { idx: 1, expect: 1 });
  await s.world.send({ op: "save", st: s.world.store.bot.st }, 1);
  s.events.length = 0;
  const page = open(s, { date: later });
  await checked(s);
  await sleep(20);
  assert.deepEqual(page.opened, []);
});

test("an alerted failure holds its target only", async () => {
  const s = setup();
  await post(s, failure());
  assert.equal(await held(s), true);
  assert.equal(await held(s, "u"), false);
});

test("events that are not a 'Book manually' failure hold nothing", async () => {
  for (const ev of [{ type: "found", target: "t", slot: SLOT }, failure({ unknown: true }), failure({ mode: "rehearse" })]) {
    const s = setup();
    await post(s, ev);
    assert.equal(await held(s), false, JSON.stringify(ev));
  }
});

test("a repeat that alerts nobody takes back its own hold, not an earlier one", async () => {
  const s = setup({ reply: () => ({ ok: true, alerted: false }) });
  await post(s, failure());
  assert.equal(await held(s), false);
  s.reply = () => ({ ok: true, alerted: true });
  await post(s, failure());
  s.reply = () => ({ ok: true, alerted: false });
  await post(s, failure({ slot: `${DATE}T20:00` }));
  assert.equal(await held(s), true);
});

test("an answer that doesn't say whether it alerted keeps the hold", async () => {
  const s = setup({ reply: () => ({ ok: true }) });
  await post(s, failure());
  assert.equal(await held(s), true);
});

for (const [what, error, stays] of [
  ["a server that is down", new Error("refused"), false],
  ["an HTTP error", Object.assign(new Error("no"), { status: 500 }), false],
  ["no answer in time (it may have alerted)", Object.assign(new Error("slow"), { name: "TimeoutError" }), true],
]) {
  test(`${what}: the hold ${stays ? "stays" : "is taken back"}`, async () => {
    const s = setup({ reply: () => { throw error; } });
    await post(s, failure());
    assert.equal(await held(s), stays);
  });
}

test("storage refusing writes doesn't stop the alert", async () => {
  const s = setup();
  s.world.failSets("disk full");
  await post(s, failure());
  assert.equal(s.events.length, 1);
});

test("a failure still queued in the tab holds its target, and no other", async () => {
  const s = setup({ st: { unsent: [failure()] } });
  assert.equal(await held(s), true);
  assert.equal(await held(s, "u"), false);
});

test("a hold ends after an hour", async () => {
  const s = setup({ storage: { manual: [{ target: "t", slot: SLOT, at: Date.now() - 61 * 60 * 1000 }] } });
  assert.equal(await held(s), false);
});

test("a never-clicked failure from a tab that is no longer the bot holds its target", async () => {
  const s = setup();
  await s.world.send({ op: "settle", clicked: false, ev: failure() }, 2);
  assert.equal(await held(s), true);
});

// ---------------------------------------------------------------- the click record

test("confirming() records the click, once, before it says to press", async () => {
  const s = setup();
  const page = await atTheButton(s);
  assert.equal(await page.bot.confirming(), true);
  assert.equal(inflight(s).length, 1);
  assert.equal(inflight(s)[0].pending.clicked, true);
  assert.ok(Number.isInteger(inflight(s)[0].pending.clickedAt));
  await page.bot.save();
  await page.bot.save();
  assert.equal(inflight(s).length, 1, "later saves keep one record");
});

test("the click can't be recorded (background unreachable): don't press", async () => {
  const s = setup();
  const page = await atTheButton(s, { hook: (m, deliver) => {
    if (isClickSave(m)) throw new Error("gone");
    return deliver(m);
  } });
  assert.equal(await page.bot.confirming(), false);
  assert.deepEqual(inflight(s), []);
});

test("unconfirm() removes the record at once, and the failure is then 'Book manually'", async () => {
  const s = setup();
  const page = await atTheButton(s);
  await page.bot.confirming();
  await page.bot.unconfirm();
  assert.deepEqual(inflight(s), []);
  assert.equal(page.bot.pending.clicked, false);
  await page.bot.failed("x");
  const report = s.events.find((e) => e.type === "failed");
  assert.ok(report && !report.unknown);
});

test("an unclear result carries the click time", async () => {
  const s = setup();
  const page = await atTheButton(s);
  await page.bot.confirming();
  const { clickedAt } = page.bot.pending;
  await page.bot.failed("x");
  await until(() => has(s, "failed"), "the report");
  const report = s.events.find((e) => e.type === "failed");
  assert.equal(report.unknown, true);
  assert.equal(report.clicked_at, clickedAt);
});

test("a reported booking releases the record", async () => {
  const s = setup();
  const page = await atTheButton(s);
  await page.bot.confirming();
  await page.bot.booked(`${ORIGIN}/booking/view/1`);
  assert.deepEqual(inflight(s), []);
});

test("Stop after the click: what the adapter notes afterwards still reaches the record", async () => {
  const s = setup();
  const page = await atTheButton(s);
  await page.bot.confirming();
  await page.press();
  page.bot.pending.byUrl = { at: 1, href: `${ORIGIN}/booking/view/1` };
  await page.bot.save();
  assert.equal(inflight(s)[0].pending.byUrl.href, `${ORIGIN}/booking/view/1`);
});

// ---------------------------------------------------------------- not the bot at the button

// confirming() must say no, leave no record behind, and leave the tab not the bot.
async function refused(s, page) {
  assert.equal(await page.bot.confirming(), false);
  await flush();
  assert.deepEqual(inflight(s), []);
  assert.doesNotMatch(page.label.textContent, /still waiting/);
  assert.equal(page.button.textContent, "Start watching in this tab");
}

test("the bot moved to another tab, this one not told yet: don't press", async () => {
  const s = setup();
  const page = await atTheButton(s, { hook: async (m, deliver) => {
    if (isClickSave(m)) await s.world.send({ op: "start", origin: ORIGIN }, 2);
    return deliver(m);
  } });
  await refused(s, page);
});

test("Stop pressed after the background recorded the click, before the page heard: don't press", async () => {
  const s = setup();
  let page;
  page = await atTheButton(s, { hook: async (m, deliver) => {
    const r = await deliver(m);
    if (isClickSave(m)) await page.press();
    return r;
  } });
  await refused(s, page);
});

test("asked again on a stopped tab that already clicked: no, and the record stays", async () => {
  const s = setup();
  const page = await atTheButton(s);
  await page.bot.confirming();
  await page.press();
  assert.equal(await page.bot.confirming(), false);
  assert.equal(inflight(s).length, 1);
});

test("Stop while the click is being written: the save is refused and the bot stays stopped", async () => {
  const s = setup();
  const release = s.world.hold("set inflight");
  const st = { ...s.world.store.bot.st, pending: { target: "t", slot: SLOT, clicked: true } };
  const save = s.world.send({ op: "save", st }, 1);
  await flush();
  await s.world.send({ op: "stop" }, 1);
  await release();
  assert.equal((await save).bot, false);
  assert.equal(s.world.store.bot, null);
});
