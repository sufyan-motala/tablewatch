// node --test extension/test
const test = require("node:test");
const assert = require("node:assert");
global.TW = undefined;
const TW = require("../lib.js");
global.TW = TW;

const mk = (events, send) => {
  const st = { unsent: events.slice() };
  let saves = 0;
  return { st, ctx: { queue: () => st.unsent, send, save: async () => { saves++; }, warn: () => {} }, saves: () => saves };
};

test("4xx poison event is dropped and later events still go out", async () => {
  const sent = [];
  const { st, ctx } = mk([{ id: 1 }, { id: 2 }], async (ev) => { sent.push(ev.id); return ev.id === 1 ? { ok: false, status: 422 } : { ok: true }; });
  let warned = 0; ctx.warn = () => warned++;
  await TW.flushQueue(ctx);
  assert.deepStrictEqual(sent, [1, 2]);
  assert.deepStrictEqual(st.unsent, []);
  assert.strictEqual(warned, 1);
});

test("5xx and network failures keep the event queued", async () => {
  for (const fail of [{ ok: false, status: 503 }, { ok: false }]) {
    const sent = [];
    const { st, ctx } = mk([{ id: 1 }, { id: 2 }], async (ev) => { sent.push(ev.id); return fail; });
    await TW.flushQueue(ctx);
    assert.deepStrictEqual(sent, [1]);
    assert.deepStrictEqual(st.unsent.map((e) => e.id), [1, 2]);
  }
});

test("concurrent flushes send each event once", async () => {
  const sent = [];
  let release;
  const gate = new Promise((r) => (release = r));
  const { st, ctx } = mk([{ id: 1 }], async (ev) => { sent.push(ev.id); await gate; return { ok: true }; });
  const a = TW.flushQueue(ctx);
  st.unsent.push({ id: 2 });  // queued while the first flush is in flight
  const b = TW.flushQueue(ctx);
  release();
  await Promise.all([a, b]);
  assert.deepStrictEqual(sent, [1, 2]);
  assert.deepStrictEqual(st.unsent, []);
  assert.strictEqual(ctx.flushing, null);
});
