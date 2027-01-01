// The page's text is kept (POST /page-text) when a booking click ends unconfirmed, and only then. It must never
// change, delay or break the report. Real lib.js + content.js + background.js, stub page and adapter.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { makeWorld, flush } = require("./bgworld.js");

const read = (f) => fs.readFileSync(path.join(__dirname, "..", f), "utf8");
const SCRIPT = [read("lib.js"), "TW.register(window.__site);", read("content.js")].join("\n;\n");
const ORIGIN = "https://www.opentable.com";
const SLOT = "2099-01-02T19:00";
const REFUSAL = "Sorry, Jane, this table was just taken. Pick another time.";

// The bot tab on a page after going for a slot. `save`: what the server does with POST /page-text.
async function setup({ save = () => ({ ok: true }), event = () => ({ ok: true, alerted: true }), clicked = true } = {}) {
  const calls = [], body = { innerText: REFUSAL, prepend() {} };
  const pending = { target: "t", slot: SLOT, href: `${ORIGIN}/book`, mode: "book", clicked: false };
  const plan = { mode: "book", not_before: "", page_gap_ms: [60000, 60000], round_gap_ms: [60000, 60000], checks: [] };
  const world = makeWorld({
    storage: { bot: { tabId: 1, armed: true, st: { armed: true, origin: ORIGIN, unsent: [], plan, idx: 0, pending } } },
    tabs: [{ id: 1, url: `${ORIGIN}/booking/details` }],
    server: (p, sent) => {
      calls.push({ path: p, body: sent });
      return p === "/page-text" ? save() : p === "/event" ? event() : plan;
    },
  });
  let bot = null;
  const element = () => ({ style: {}, textContent: "", append() {}, get innerText() { return this.textContent; } });
  const ctx = vm.createContext({
    window: { __site: { name: "opentable", label: "OpenTable", home: ORIGIN, matches: () => true, signedOut: () => false,
                        routeBooking: (b) => { bot = b; } } },
    location: { href: `${ORIGIN}/booking/details?token=abc`, origin: ORIGIN, pathname: "/booking/details", assign() {} },
    document: { title: "Booking", readyState: "complete", createElement: element, body,
                querySelector: () => null, querySelectorAll: () => [] },
    chrome: { runtime: { id: "x", getManifest: () => ({ version: "0" }), onMessage: { addListener() {} },
      sendMessage: async (m) => JSON.parse(JSON.stringify(await world.send(JSON.parse(JSON.stringify(m)), 1))) } },
    console: { log() {}, warn() {}, error() {} },
    URL, Date, Math, JSON, clearTimeout,
    setTimeout: (fn, ms) => (ms >= 1000 ? 0 : setTimeout(fn, ms)),
  });
  vm.runInContext(SCRIPT, ctx);
  await flush();
  if (clicked) assert.equal(await bot.confirming(), true);
  const texts = () => calls.filter((c) => c.path === "/page-text").map((c) => c.body);
  const events = (type) => calls.filter((c) => c.path === "/event" && c.body.type === type).map((c) => c.body);
  return { world, bot, body, calls, texts, events };
}

test("an unconfirmed click: the text is saved after the report, which doesn't hold it", async () => {
  const s = await setup();
  await s.bot.failed("unclear");
  await flush();
  assert.deepEqual(s.texts(), [{ text: REFUSAL }]);
  assert.equal(s.events("failed").length, 1);
  assert.equal(s.events("failed")[0].unknown, true);
  const order = s.calls.map((c) => c.path);
  assert.ok(order.indexOf("/event") < order.indexOf("/page-text"));
  assert.ok(!JSON.stringify(s.calls.filter((c) => c.path === "/event")).includes("Jane"));
  assert.ok(!JSON.stringify(s.world.store).includes("Jane"), "nor is it kept in the browser's storage");
});

test("the text is the page's at the time of the report, also if the page changes meanwhile", async () => {
  let s;
  s = await setup({ event: () => { s.body.innerText = "another page"; return { ok: true }; } });
  await s.bot.failed("unclear");
  await flush();
  assert.deepEqual(s.texts(), [{ text: REFUSAL }]);
});

test("a long page is cut", async () => {
  const s = await setup();
  s.body.innerText = "x".repeat(1e6);
  await s.bot.failed("unclear");
  await flush();
  assert.equal(s.texts()[0].text.length, 40000);
});

test("never clicked, or booked: nothing is saved", async () => {
  const unclicked = await setup({ clicked: false });
  await unclicked.bot.failed("no button");
  const booked = await setup();
  await booked.bot.booked(`${ORIGIN}/booking/view/1`);
  await flush();
  assert.equal(unclicked.events("failed").length, 1);
  assert.equal(booked.events("booked").length, 1);
  assert.deepEqual([...unclicked.texts(), ...booked.texts()], []);
});

for (const [what, save] of [
  ["never answers", () => new Promise(() => {})],
  ["is refused", () => { throw Object.assign(new Error("no"), { status: 500 }); }],
]) {
  test(`a save that ${what} changes nothing about the report or what follows`, async () => {
    const s = await setup({ save });
    await s.bot.failed("unclear");  // resolves: nothing waits for the save
    await flush();
    assert.equal(s.texts().length, 1);
    assert.equal(s.events("failed").length, 1);
    assert.equal(s.events("error").length, 0);
    assert.equal(s.bot.pending, null);
    assert.equal(s.world.store.inflight.length, 1, "the target stays held");
  });
}

test("a page that can't be read is still reported", async () => {
  const s = await setup();
  Object.defineProperty(s.body, "innerText", { get() { throw new Error("detached"); } });
  await s.bot.failed("unclear");
  await flush();
  assert.equal(s.events("failed").length, 1);
  assert.equal(s.events("error").length, 0);
  assert.deepEqual(s.texts(), []);
});
