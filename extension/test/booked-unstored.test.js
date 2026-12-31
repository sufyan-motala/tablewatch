// The storage write fails, but the "booked" report reaches the server: closing the tab afterwards must not
// send "check your reservations". Real background.js with stubbed chrome.* (bgworld.js).
const test = require("node:test");
const assert = require("node:assert/strict");
const { makeWorld, flush } = require("./bgworld.js");

const SLOT = "2099-01-02T19:00";
const click = (slot = SLOT, clickedAt = Date.now()) => ({ tabId: 2, at: Date.now(),
  pending: { target: "t", slot, clicked: true, clickedAt } });
const booked = { type: "booked", target: "t", slot: SLOT, late: true };

function setup({ entry = click(), reply = () => ({ ok: true }) } = {}) {
  const events = [];
  const world = makeWorld({
    storage: { inflight: [entry] }, tabs: [{ id: 2, url: "https://www.opentable.com/" }],
    server: (p, body) => {
      if (p === "/plan") return { checks: [{ target: "t" }] };
      if (body) events.push(body);  // not GET /status
      return reply(body);
    },
  });
  return { world, events };
}

// What content.js does when it isn't the bot: "settle", and if that fails, straight to the server.
async function report(world) {
  await world.ready();
  world.failSets("disk full");
  const r = await world.send({ op: "settle", clicked: true, ev: booked }, 2);
  assert.equal(r.ok, false);
  await world.send({ op: "api", path: "/event", body: booked }, 2);
  world.failSets(null);  // room again by the time the tab is closed
}
const plan = async (world) => (await world.send({ op: "api", path: "/plan" }, 1)).data.checks;

test("booked reached the server, click not removable: closing the tab sends nothing more", async () => {
  const { world, events } = setup();
  await report(world);
  await world.closeTab(2);
  await flush();
  assert.deepEqual(events.map((e) => e.type), ["booked"]);
  assert.deepEqual(await plan(world), [], "the target is still held");
});

test("nor when the hour runs out with the tab still open", async () => {
  const { world, events } = setup();
  await report(world);
  world.store.inflight[0].at -= 2 * 60 * 60 * 1000;
  await world.alarm();
  assert.deepEqual(events.map((e) => e.type), ["booked"]);
});

for (const status of [500, 507]) {
  test(`booked not accepted by the server (${status}): closing the tab still alerts`, async () => {
    const { world, events } = setup({ reply: (ev) => {
      if (ev.type === "booked") throw Object.assign(new Error("no"), { status });
      return { ok: true };
    } });
    await report(world);
    await world.closeTab(2);
    assert.equal(events.at(-1).type, "failed");
  });
}

test("a click on another slot than the one reported still alerts", async () => {
  const { world, events } = setup({ entry: click("2099-01-02T20:00") });
  await report(world);
  await world.closeTab(2);
  assert.equal(events.at(-1).type, "failed");
});

test("a later click on the same slot still alerts", async () => {
  const { world, events } = setup();
  await report(world);
  const again = click(SLOT, Date.now() + 1);
  await world.send({ op: "save", st: { pending: again.pending } }, 2);  // the stopped tab's note on its new click
  await world.closeTab(2);
  assert.equal(events.at(-1).type, "failed");
});
