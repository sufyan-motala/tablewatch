// Stop and Start while an outcome is being saved: the report must still reach the server, and the new rotation
// must keep running. Real content.js in jsdom against the real background.js; stubbed server, no network.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { load } = require("./load.js");
const { makeWorld } = require("../bgworld.js");

const ORIGIN = "https://www.opentable.com";
const PAGE = `${ORIGIN}/r/t`;
const SLOT = "2099-01-02T19:00";
const CONTENT = fs.readFileSync(path.join(__dirname, "..", "..", "content.js"), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what) {
  for (const end = Date.now() + 5000; !fn(); await sleep(5)) assert.ok(Date.now() < end, `timed out waiting for ${what}`);
}
const check = { target: "t", date: "2099-01-02", url: PAGE, earliest: "00:00", latest: "23:59", preferred: "19:00" };
const plan = { mode: "rehearse", not_before: "", page_gap_ms: [60000, 60000], round_gap_ms: [60000, 60000], checks: [check] };

// Runs `outcome(bot)` once the check finds a table, and holds the first save it makes: before background.js
// gets it ("request"), or its answer on the way back ("answer").
function open(ctx, outcome, hold) {
  const events = [];
  let armed = false, release = null;
  const world = makeWorld({
    storage: { bot: { tabId: 1, armed: true, st: { armed: true, origin: ORIGIN, unsent: [], plan, idx: 0, expect: 0 } } },
    tabs: [{ id: 1, url: PAGE }],
    server: async (p, body) => {
      if (p === "/plan") return { ...plan, checks: [] };
      if (p === "/event") events.push(body);
      return { ok: true };
    },
  });
  const { window } = load("restaurant-open.html", PAGE);
  ctx.after(() => window.close());
  const site = window.TW.siteFor(window.location);
  site.signedOut = () => false;
  site.readSlots = () => ({ found: true, slots: [{ when: SLOT, href: PAGE }] });
  site.openSlot = (slot, bot) => { armed = true; return outcome(bot); };
  window.chrome = { runtime: { id: "x", getManifest: () => ({ version: "0" }), onMessage: { addListener() {} },
    sendMessage: async (m) => {
      const msg = JSON.parse(JSON.stringify(m));
      if (m.op !== "save" || !armed) return world.send(msg, 1);
      armed = false;
      const held = new Promise((r) => (release = r));
      if (hold === "request") { await held; return world.send(msg, 1); }
      const answer = await world.send(msg, 1);
      await held;
      return answer;
    } } };
  window.eval(CONTENT);
  const text = () => window.document.querySelector("#tablewatch-bar span")?.textContent || "";
  const press = () => window.document.querySelector("#tablewatch-bar button").click();
  const of = (type) => events.filter((e) => e.type === type);
  return {
    world, text, of, held: () => !!release, release: () => release(),
    stop: async () => { press(); await until(() => of("stopped").length, "Stop"); },
    start: async () => { press(); await until(() => of("hello").length && /next look in/.test(text()), "Start"); },
  };
}

for (const [what, outcome] of [
  ["a failed booking", (bot) => bot.failed("no table")],
  ["a page that broke before booking", (bot) => bot.handleBroken("blocked")],
]) for (const hold of ["request", "answer"]) {
  test(`Stop and Start during the save of ${what} (${hold} held): one "book it manually" report`, async (ctx) => {
    const t = open(ctx, outcome, hold);
    await until(t.held, "the save");
    await t.stop();
    await t.start();
    t.release();
    await until(() => t.of("failed").length, "the failed report");
    await sleep(50);
    const [ev, ...more] = t.of("failed");
    assert.equal(more.length, 0, "reported once");
    assert.equal(ev.target, "t");
    assert.equal(ev.slot, SLOT);
    assert.equal(ev.unknown, undefined, "never clicked, so not 'check your reservations'");
    assert.equal(ev.late, undefined);
    assert.match(t.text(), /next look in/, "the new rotation keeps running");
    assert.equal(t.of("reset").length, 0);
    assert.equal(t.world.store.bot.armed, true);
    assert.deepEqual(t.world.store.bot.st.unsent, [], "nothing left to resend");
    assert.deepEqual(t.world.store.inflight || [], [], "the target is not held");
  });
}

for (const hold of ["request", "answer"]) {
  test(`Stop and Start during the save of a booking (${hold} held): booked is reported`, async (ctx) => {
    const t = open(ctx, (bot) => bot.booked(PAGE), hold);
    await until(t.held, "the save");
    await t.stop();
    await t.start();
    t.release();
    await until(() => t.of("booked").length, "the booked report");
    await sleep(50);
    assert.equal(t.of("booked")[0].target, "t");
    assert.match(t.text(), /next look in/, "the new rotation keeps running");
    assert.deepEqual(t.world.store.owed || [], []);
  });
}

test("Stop, then the save arrives, then Start: the new rotation is not disarmed", async (ctx) => {
  const t = open(ctx, (bot) => bot.booked(PAGE), "answer");
  await until(t.held, "the save");
  await t.stop();
  t.release();
  await until(() => t.of("booked").length, "the booked report");
  await t.start();
  assert.match(t.text(), /next look in/);
});
