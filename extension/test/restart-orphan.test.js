// A browser restart with a clicked booking still unconfirmed. Chromium never fires runtime.onStartup for a
// --load-extension extension (browser/start.sh), so nothing here fires it either.
const test = require("node:test");
const assert = require("node:assert/strict");
const { makeWorld, flush } = require("./bgworld.js");

const entry = () => ({ tabId: 7, at: Date.now(),
  pending: { target: "a", slot: "2099-01-01T19:00", clicked: true, clickedAt: Date.now() } });
function server(events) {
  return (path, body) => { if (path === "/event") events.push(body); return { ok: true }; };
}

test("the clicking tab is gone at worker start: 'check your reservations' goes out without onStartup", async () => {
  const events = [];
  const w = makeWorld({ storage: { inflight: [entry()] }, tabs: [{ id: 99, url: "about:blank" }], server: server(events) });
  await flush(50);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "failed");
  assert.equal(events[0].unknown, true);
  assert.equal(events[0].target, "a");
  assert.equal(w.store.inflight[0].orphan, true, "the target stays held");
});

test("a worker that merely woke up leaves a click in a live tab alone", async () => {
  const events = [];
  const w = makeWorld({ storage: { inflight: [entry()] }, tabs: [{ id: 7, url: "about:blank" }], server: server(events) });
  await flush(50);
  assert.equal(events.length, 0);
  assert.equal(w.store.inflight[0].tabId, 7);
});
