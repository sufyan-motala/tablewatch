// node --test extension/test/*.test.js
// background.js must never drop st.unsent (events content.js couldn't deliver yet, e.g. "booked")
// when it restarts the rotation: browser-restart resume, stale recovery and Start. Stop keeps only
// "booked" events (a "failed" resent long after Stop would raise a stale "book it now" alert).
const test = require("node:test");
const assert = require("node:assert/strict");
const { makeWorld } = require("./bgworld.js");
global.TW = undefined;
const TW = require("../lib.js");

const SITE = "https://www.opentable.ca";
const QUEUE = [
  // Shaped like content.js's reliableEvent() calls.
  { type: "booked", target: "foo", slot: "2099-01-02T19:00", href: "https://www.opentable.ca/booking/x" },
  { type: "failed", target: "bar", slot: "2099-01-03T20:00", href: "https://www.opentable.ca/booking/y", message: "booking failed" },
];
const BOOKED_ONLY = QUEUE.filter((e) => e.type === "booked");
const oldSt = (extra = {}) => ({
  armed: true, plan: { checks: [{ target: "foo" }] }, idx: 3, origin: SITE,
  pending: { target: "foo" }, unsent: structuredClone(QUEUE), ...extra,
});
const STALE = { stale: true, browser_last_seen_seconds_ago: 900, origins: [SITE] };

function assertFresh(st) {
  assert.equal(st.armed, true);
  assert.equal(st.plan, null);
  assert.equal(st.idx, -1);
  assert.match(st.origin, /^https:\/\/www\.opentable\./);
}

// ---------------------------------------------------------------- (1) browser restart resume
test("restart resume: relaunch keeps every queued unsent event (open site tab)", async () => {
  const w = makeWorld({
    storage: { bot: { tabId: 7, armed: true, st: oldSt() } },  // tab 7 no longer exists
    tabs: [{ id: 42, url: `${SITE}/r/foo` }],
  });
  await w.ready();
  assert.ok(w.timers.length >= 1, "resume is scheduled after startup");
  await w.runTimers();
  const bot = w.store.bot;
  assert.equal(bot.tabId, 42);
  assert.equal(bot.armed, true);
  assertFresh(bot.st);
  assert.equal(bot.st.origin, SITE);
  assert.deepEqual(bot.st.unsent, QUEUE);
  assert.ok(w.log.tabUpdates.some((u) => u.id === 42 && /tablewatch=resume/.test(u.url)));
  // content.js in the new bot tab gets the queue back via load
  const r = await w.send({ op: "load" }, 42);
  assert.equal(r.bot, true);
  assert.deepEqual(r.st.unsent, QUEUE);
});

test("restart resume: relaunch in a new window keeps every queued unsent event", async () => {
  const w = makeWorld({ storage: { bot: { tabId: 7, armed: true, st: oldSt() } }, tabs: [] });
  await w.ready();
  await w.runTimers();
  assert.equal(w.log.windowsCreated.length, 1);
  const bot = w.store.bot;
  assert.notEqual(bot.tabId, null);
  assertFresh(bot.st);
  assert.deepEqual(bot.st.unsent, QUEUE);
});

// ---------------------------------------------------------------- (2) stale recovery
test("stale recovery: relaunch keeps every queued unsent event (tab still open)", async () => {
  const w = makeWorld({
    storage: { bot: { tabId: 5, armed: true, st: oldSt() } },
    tabs: [{ id: 5, url: `${SITE}/r/foo` }],
    status: STALE,
  });
  await w.ready();
  await w.alarm();  // first stale check: wait
  await w.alarm();  // second: recover
  assert.ok(w.log.tabUpdates.some((u) => u.id === 5 && /tablewatch=resume/.test(u.url)), "bot tab reloaded");
  const bot = w.store.bot;
  assert.equal(bot.tabId, 5);
  assertFresh(bot.st);
  assert.deepEqual(bot.st.unsent, QUEUE);
});

test("stale recovery: relaunch in a new window (bot tab closed) keeps the queue", async () => {
  const w = makeWorld({
    storage: { bot: { tabId: 5, armed: true, st: oldSt() } },
    tabs: [{ id: 5, url: `${SITE}/r/foo` }],
    status: STALE,
  });
  await w.ready();
  await w.closeTab(5);
  await w.alarm();
  await w.alarm();
  assert.equal(w.log.windowsCreated.length, 1);
  assertFresh(w.store.bot.st);
  assert.deepEqual(w.store.bot.st.unsent, QUEUE);
});

// ---------------------------------------------------------------- (3) Start
test("Start from the bot tab returns and persists the previous queue", async () => {
  const w = makeWorld({ storage: { bot: { tabId: 5, armed: true, st: oldSt() } }, tabs: [{ id: 5, url: `${SITE}/` }] });
  await w.ready();
  const r = await w.send({ op: "start", origin: SITE }, 5);
  assert.equal(r.bot, true);
  assertFresh(r.st);
  assert.deepEqual(r.st.unsent, QUEUE);
  assert.deepEqual(w.store.bot.st.unsent, QUEUE);
});

test("Start from a different tab returns and persists the previous queue", async () => {
  const w = makeWorld({
    storage: { bot: { tabId: 5, armed: true, st: oldSt() } },
    tabs: [{ id: 5, url: `${SITE}/` }, { id: 9, url: "https://www.opentable.com/" }],
  });
  await w.ready();
  const r = await w.send({ op: "start", origin: "https://www.opentable.com" }, 9);
  assert.equal(r.bot, true);
  assertFresh(r.st);
  assert.equal(r.st.origin, "https://www.opentable.com");
  assert.deepEqual(r.st.unsent, QUEUE);
  assert.equal(w.store.bot.tabId, 9);
  assert.deepEqual(w.store.bot.st.unsent, QUEUE);
  assert.ok(w.log.tabMessages.some((m) => m.id === 5 && m.msg.op === "disarmed"), "old bot tab told to stop");
  assert.equal((await w.send({ op: "load" }, 5)).bot, false);
});

test("after Start, a carried booked event keeps its target out of the next plan", async () => {
  const w = makeWorld({ storage: { bot: { tabId: 5, armed: true, st: oldSt() } }, tabs: [{ id: 5, url: `${SITE}/` }] });
  await w.ready();
  const r = await w.send({ op: "start", origin: SITE }, 5);
  // What startRound() does with the server's next plan, which still lists "foo".
  const checks = [{ target: "foo" }, { target: "bar" }];
  assert.deepEqual(TW.withoutBooked(checks, r.st.unsent), [{ target: "bar" }]);
});

test("Start after the bot tab closed (tabId null) keeps the queue", async () => {
  const w = makeWorld({ storage: { bot: { tabId: 5, armed: true, st: oldSt() } }, tabs: [{ id: 5, url: `${SITE}/` }, { id: 9, url: `${SITE}/` }] });
  await w.ready();
  await w.closeTab(5);
  const r = await w.send({ op: "start", origin: SITE }, 9);
  assert.deepEqual(r.st.unsent, QUEUE);
});

// ---------------------------------------------------------------- (4) Stop
test("Stop with a non-empty queue disarms but the next Start gets its booked events back", async () => {
  const w = makeWorld({
    storage: { bot: { tabId: 5, armed: true, st: oldSt() } },
    tabs: [{ id: 5, url: `${SITE}/` }, { id: 9, url: `${SITE}/` }],
  });
  await w.ready();
  const s = await w.send({ op: "stop" }, 5);
  assert.equal(s.ok, true);
  for (const tab of [5, 9]) {
    const l = await w.send({ op: "load" }, tab);
    assert.equal(l.bot, false, `load from tab ${tab} after Stop`);
    assert.equal(l.st, null);
  }
  // A save from the old tab must not re-arm or change anything.
  assert.equal((await w.send({ op: "save", st: { armed: true, unsent: [] } }, 5)).bot, false);
  const r = await w.send({ op: "start", origin: SITE }, 9);
  assert.equal(r.bot, true);
  assertFresh(r.st);
  assert.deepEqual(r.st.unsent, BOOKED_ONLY);
  assert.deepEqual(w.store.bot.st.unsent, BOOKED_ONLY);
});

test("Stop with a non-empty queue: no resume after a browser restart, booked events still kept", async () => {
  const w1 = makeWorld({ storage: { bot: { tabId: 5, armed: true, st: oldSt() } }, tabs: [{ id: 5, url: `${SITE}/` }] });
  await w1.ready();
  await w1.send({ op: "stop" }, 5);
  // Browser restarts: same storage, old tab gone, a site tab open.
  const w2 = makeWorld({ storage: w1.store, tabs: [{ id: 77, url: `${SITE}/r/x` }], status: STALE });
  await w2.ready();
  await w2.runTimers();
  assert.equal(w2.log.windowsCreated.length, 0, "no new window");
  assert.equal(w2.log.tabUpdates.length, 0, "no tab navigated");
  assert.equal((await w2.send({ op: "load" }, 77)).bot, false);
  // Stale recovery doesn't run for a stopped bot either.
  await w2.alarm();
  await w2.alarm();
  await w2.alarm();
  assert.equal(w2.log.windowsCreated.length, 0);
  assert.equal(w2.log.tabUpdates.length, 0);
  assert.equal(w2.log.browsingData, 0, "no data clearing");
  assert.equal((await w2.send({ op: "load" }, 77)).bot, false);
  const r = await w2.send({ op: "start", origin: SITE }, 77);
  assert.deepEqual(r.st.unsent, BOOKED_ONLY);
});

test("Stop with only non-booked events queued leaves no bot", async () => {
  const st = oldSt({ unsent: QUEUE.filter((e) => e.type !== "booked") });
  const w = makeWorld({ storage: { bot: { tabId: 5, armed: true, st } }, tabs: [{ id: 5, url: `${SITE}/` }] });
  await w.ready();
  await w.send({ op: "stop" }, 5);
  assert.ok(!w.store.bot, `no bot after Stop: ${JSON.stringify(w.store.bot)}`);
});

test("Stop with a non-empty queue: stale recovery doesn't run (same session)", async () => {
  const w = makeWorld({ storage: { bot: { tabId: 5, armed: true, st: oldSt() } }, tabs: [{ id: 5, url: `${SITE}/` }], status: STALE });
  await w.ready();
  await w.send({ op: "stop" }, 5);
  await w.alarm();
  await w.alarm();
  await w.alarm();
  assert.equal(w.log.tabUpdates.length, 0);
  assert.equal(w.log.windowsCreated.length, 0);
  assert.equal(w.log.browsingData, 0);
});

test("Stop with an empty queue leaves no bot", async () => {
  for (const unsent of [[], undefined]) {
    const st = oldSt({ unsent });
    if (unsent === undefined) delete st.unsent;
    const w = makeWorld({ storage: { bot: { tabId: 5, armed: true, st } }, tabs: [{ id: 5, url: `${SITE}/` }] });
    await w.ready();
    await w.send({ op: "stop" }, 5);
    assert.ok(!w.store.bot, `no bot after Stop (unsent=${JSON.stringify(unsent)}): ${JSON.stringify(w.store.bot)}`);
    const r = await w.send({ op: "start", origin: SITE }, 5);
    assert.deepEqual(r.st.unsent ?? [], []);
  }
});

test("Stop from a non-bot tab changes nothing", async () => {
  const w = makeWorld({ storage: { bot: { tabId: 5, armed: true, st: oldSt() } }, tabs: [{ id: 5, url: `${SITE}/` }, { id: 9, url: `${SITE}/` }] });
  await w.ready();
  await w.send({ op: "stop" }, 9);
  const l = await w.send({ op: "load" }, 5);
  assert.equal(l.bot, true);
  assert.deepEqual(l.st.unsent, QUEUE);
});

// ---------------------------------------------------------------- (5) normal paths
test("fresh Start with no prior bot gives unsent [] and a fresh rotation", async () => {
  const w = makeWorld({ tabs: [{ id: 3, url: `${SITE}/` }] });
  await w.ready();
  assert.equal(w.timers.length, 0, "nothing to resume");
  const r = await w.send({ op: "start", origin: SITE }, 3);
  assert.equal(r.bot, true);
  assertFresh(r.st);
  assert.equal(r.st.origin, SITE);
  assert.deepEqual(r.st.unsent, []);
  assert.deepEqual(w.store.bot, { tabId: 3, armed: true, st: r.st });
  const l = await w.send({ op: "load" }, 3);
  assert.deepEqual(l, { bot: true, st: r.st });
});

test("Start with a non-site origin falls back to a site origin", async () => {
  const w = makeWorld({ tabs: [{ id: 3, url: `${SITE}/` }] });
  await w.ready();
  const r = await w.send({ op: "start", origin: "https://evil.example" }, 3);
  assertFresh(r.st);
  assert.deepEqual(r.st.unsent, []);
});

test("restart resume with no prior queue gives unsent []", async () => {
  const st = oldSt();
  delete st.unsent;
  const w = makeWorld({ storage: { bot: { tabId: 7, armed: true, st } }, tabs: [] });
  await w.ready();
  await w.runTimers();
  assertFresh(w.store.bot.st);
  assert.deepEqual(w.store.bot.st.unsent ?? [], []);
  assert.equal(w.store.bot.st.pending, undefined, "half-done booking dropped");
});

test("tests never reach the network beyond stubbed loopback", async () => {
  const w = makeWorld({ storage: { bot: { tabId: 7, armed: true, st: oldSt() } }, tabs: [] });
  await w.ready();
  await w.runTimers();
  for (const u of w.log.fetches) assert.match(u, /^http:\/\/127\.0\.0\.1:8765\//);
});

test("an owed booked the server couldn't save (507) stays queued, holds its target, and doesn't block the rest", async () => {
  let full = true;
  const got = [];
  const checks = [{ target: "foo" }, { target: "baz" }];
  const w = makeWorld({
    storage: { owed: [{ type: "booked", target: "foo", slot: "s", late: true },
                      { type: "failed", unknown: true, target: "bar", slot: "s", late: true }] },
    tabs: [{ id: 5, url: `${SITE}/` }],
    server: (path, body) => {
      if (path === "/plan") return { checks };
      if (body.type === "booked" && full) throw Object.assign(new Error("507"), { status: 507 });
      got.push(body.target);
      return { ok: true };
    },
  });
  await w.ready();
  const plan = await w.send({ op: "api", path: "/plan" }, 5);
  assert.deepEqual(plan.data.checks, [{ target: "baz" }]);
  assert.deepEqual(got, ["bar"]);
  assert.deepEqual(w.store.owed.map((e) => e.target), ["foo"]);
  full = false;
  await w.alarm();
  assert.deepEqual(got, ["bar", "foo"]);
  assert.deepEqual(w.store.owed, []);
});
