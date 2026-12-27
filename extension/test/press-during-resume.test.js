// node --test extension/test/*.test.js
// The resume after a browser restart opens a window (or takes a site tab) in a few steps. Start in another tab pressed
// meanwhile must win.
const test = require("node:test");
const assert = require("node:assert/strict");
const { makeWorld } = require("./bgworld.js");

const SITE = "https://www.opentable.ca";
const RESUME = `${SITE}/?tablewatch=resume`;

// The browser restarted while tab 5 was the armed bot: the resume is waiting on its startup timer.
async function restarted(tabs = [{ id: 6, url: "https://example.com/" }]) {
  const events = [];
  const w = makeWorld({
    storage: { bot: { tabId: 5, armed: true, st: { armed: true, plan: null, idx: -1, origin: SITE, unsent: [] } } },
    tabs,
    server: (path, body) => {
      events.push(body);
      return { ok: true };
    },
  });
  await w.ready();
  return { w, events };
}

const startWon = (w, events) => {
  assert.equal(w.store.bot.tabId, 6);
  assert.equal(w.store.bot.armed, true);
  assert.deepEqual(w.log.tabUpdates, []);
  assert.equal(w.log.windowsRemoved.length, w.log.windowsCreated.length);
  assert.deepEqual(events.filter((e) => e && /resuming/.test(e.message)), []);
};

for (const step of ["create window", "get inflight", "set bot"]) {
  test(`Start in another tab while the startup window opens ("${step}"): the bot stays there`, async () => {
    const { w, events } = await restarted();
    const release = w.hold(step);
    await w.runTimers();
    const started = w.send({ op: "start", origin: SITE }, 6);
    await w.ready();
    await release();
    await started;
    startWon(w, events);
  });
}

test("Start still being handled when the resume begins: no window is opened", async () => {
  const { w, events } = await restarted();
  const release = w.hold("get inflight");
  const started = w.send({ op: "start", origin: SITE }, 6);
  await w.ready();
  await w.runTimers();
  await release();
  await started;
  startWon(w, events);
  assert.deepEqual(w.log.windowsCreated, []);
});

test("nothing pressed: resumes in a new window", async () => {
  const { w, events } = await restarted();
  await w.runTimers();
  assert.equal(w.log.windowsCreated.length, 1);
  assert.deepEqual(w.log.tabUpdates, [{ id: 1000, url: RESUME }]);
  assert.equal(w.store.bot.armed, true);
  assert.equal(events.filter((e) => /resuming in a new window/.test(e.message)).length, 1);
});
