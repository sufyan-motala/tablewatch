// Targets with a clicked booking must stay out of /plan, or book mode can book them twice.
const test = require("node:test");
const assert = require("node:assert/strict");
const { makeWorld, flush } = require("./bgworld.js");

const entry = () => ({ tabId: 7, at: Date.now(),
  pending: { target: "a", slot: "2099-01-01T19:00", clicked: true, clickedAt: Date.now() } });
const plan = () => ({ checks: [{ target: "a" }, { target: "b" }] });
const planned = async (w) => (await w.send({ op: "api", path: "/plan" }, 7)).data.checks.map((c) => c.target);

test("a click resolved while /plan is in flight still keeps the target out of that answer", async () => {
  let w;
  w = makeWorld({ storage: { inflight: [entry()] }, tabs: [{ id: 7, url: "about:blank" }], server: async (path) => {
    if (path !== "/plan") return { ok: true };
    await w.send({ op: "unclick", target: "a" }, 7);
    return plan();  // computed before the server heard the outcome
  } });
  await flush(50);
  assert.deepEqual(await planned(w), ["b"]);
});

test("an unclear outcome from a stopped tab keeps holding the target after the server has the alert", async () => {
  const w = makeWorld({ storage: { inflight: [entry()] }, tabs: [{ id: 7, url: "about:blank" }],
    server: (path) => (path === "/plan" ? plan() : { ok: true }) });
  await flush(50);
  await w.send({ op: "settle", ev: { type: "failed", target: "a", slot: "2099-01-01T19:00" } }, 7);
  await flush(50);
  assert.deepEqual(w.store.owed, []);
  assert.deepEqual(await planned(w), ["b"]);
});
