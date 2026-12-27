// node --test extension/test/*.test.js
// The stale recovery clears browsing data before it restarts the bot tab, which can take a while. Stop, or Start in
// another tab, pressed meanwhile must win: restarting anyway would watch (and in book mode book) after Stop.
const test = require("node:test");
const assert = require("node:assert/strict");
const { makeWorld } = require("./bgworld.js");

const SITE = "https://www.opentable.ca";
const STALE = { stale: true, browser_last_seen_seconds_ago: 900, origins: [SITE] };
const RESUME = `${SITE}/?tablewatch=resume`;

// A stale bot in tab 5 whose recovery is still clearing browsing data.
async function recovering() {
  const events = [];
  const w = makeWorld({
    storage: { bot: { tabId: 5, armed: true, st: { armed: true, plan: null, idx: -1, origin: SITE, unsent: [] } }, streak: 1 },
    tabs: [{ id: 5, url: `${SITE}/r/foo` }, { id: 6, url: `${SITE}/r/bar` }],
    server: (path, body) => {
      if (path === "/status") return STALE;
      events.push(body);
      return { ok: true };
    },
  });
  await w.ready();
  const finishClearing = w.holdClearing();
  await w.alarm();
  assert.equal(w.log.browsingData, 1, "the recovery is clearing data");
  return { w, events, finishClearing };
}

test("Stop while the recovery clears data: the bot stays stopped", async () => {
  const { w, events, finishClearing } = await recovering();
  await w.send({ op: "stop" }, 5);
  await finishClearing();
  assert.equal(w.store.bot, null);
  assert.deepEqual(w.log.tabUpdates, []);
  assert.deepEqual(w.log.windowsCreated, []);
  assert.equal((await w.send({ op: "load" }, 5)).bot, false);
  // "recovered" would make the server wait for the tab, then alert "tablewatch didn't restart!".
  assert.deepEqual(events.filter((e) => e.type === "recovered"), []);
});

test("Stop with an undelivered \"booked\": stays stopped and keeps the event", async () => {
  const { w, finishClearing } = await recovering();
  const booked = { type: "booked", target: "foo", slot: "2099-01-02T19:00" };
  await w.send({ op: "save", st: { armed: true, plan: null, idx: -1, origin: SITE, unsent: [booked] } }, 5);
  await w.send({ op: "stop" }, 5);
  await finishClearing();
  assert.equal(w.store.bot.armed, false);
  assert.deepEqual(w.store.bot.st.unsent, [booked]);
  assert.deepEqual(w.log.tabUpdates, []);
});

test("Start in another tab while the recovery clears data: the bot stays there", async () => {
  const { w, events, finishClearing } = await recovering();
  await w.send({ op: "start", origin: SITE }, 6);
  await finishClearing();
  assert.equal(w.store.bot.tabId, 6);
  assert.equal(w.store.bot.armed, true);
  assert.deepEqual(w.log.tabUpdates, []);
  assert.deepEqual(events.filter((e) => e.type === "recovered"), []);
});

test("nothing pressed: the tab is reloaded, also after a slow clear", async () => {
  const { w, events, finishClearing } = await recovering();
  await finishClearing();
  assert.deepEqual(w.log.tabUpdates, [{ id: 5, url: RESUME }]);
  assert.equal(w.store.bot.armed, true);
  assert.equal(events.filter((e) => e.type === "recovered").length, 1);
});

test("the tab is closed while the recovery clears data: a new window opens", async () => {
  const { w, finishClearing } = await recovering();
  await w.closeTab(5);
  await finishClearing();
  assert.equal(w.log.windowsCreated.length, 1);
  assert.equal(w.store.bot.armed, true);
});

test("Chrome replaces the tab while the recovery clears data: the new one is reloaded", async () => {
  const { w, finishClearing } = await recovering();
  await w.replaceTab(77, 5);
  await finishClearing();
  assert.deepEqual(w.log.tabUpdates, [{ id: 77, url: RESUME }]);
  assert.deepEqual(w.log.windowsCreated, []);
  assert.equal(w.store.bot.tabId, 77);
});

test("Stop and Start in the same tab while the recovery clears data: the new rotation isn't reloaded", async () => {
  const { w, events, finishClearing } = await recovering();
  await w.send({ op: "stop" }, 5);
  await w.send({ op: "start", origin: SITE }, 5);
  await finishClearing();
  assert.equal(w.store.bot.tabId, 5);
  assert.equal(w.store.bot.armed, true);
  assert.deepEqual(w.log.tabUpdates, []);
  assert.deepEqual(events.filter((e) => e.type === "recovered"), []);
});

// The restart itself takes a few steps too (storage writes, opening a window): a press during those also wins.
const notRestarted = (w, events) => {
  assert.deepEqual(w.log.tabUpdates, []);
  assert.deepEqual(events.filter((e) => e.type === "recovered"), []);
  assert.equal(events.filter((e) => e.type === "warn" && /not restarting/.test(e.message)).length, 1);
};

for (const step of ["get inflight", "set bot"]) {
  test(`Stop during the restart ("${step}"): the bot stays stopped`, async () => {
    const { w, events, finishClearing } = await recovering();
    const release = w.hold(step);
    await finishClearing();
    const stopped = w.send({ op: "stop" }, 5);
    await w.ready();
    await release();
    await stopped;
    assert.equal(w.store.bot, null);
    assert.equal((await w.send({ op: "load" }, 5)).bot, false);
    notRestarted(w, events);
  });
}

for (const step of ["create window", "get inflight", "set bot"]) {
  test(`Start in another tab while a new window opens ("${step}"): the bot stays there, the window is closed`, async () => {
    const { w, events, finishClearing } = await recovering();
    await w.closeTab(5);
    events.length = 0;  // "bot tab was closed"
    const release = w.hold(step);
    await finishClearing();
    const started = w.send({ op: "start", origin: SITE }, 6);
    await w.ready();
    await release();
    await started;
    assert.equal(w.store.bot.tabId, 6);
    assert.equal(w.store.bot.armed, true);
    assert.equal(w.log.windowsCreated.length, 1);
    assert.equal(w.log.windowsRemoved.length, 1);
    notRestarted(w, events);
  });
}
