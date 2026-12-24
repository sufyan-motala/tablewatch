// A slot that can't be booked (wrong seating, ...) stays the closest to `preferred` for as long as the site
// offers it. The next look must go for another acceptable slot, not fail on the same one until that is gone.
// Runs the real content.js in jsdom against the real background.js. Stubbed server, no network.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { load } = require("./load.js");
const { makeWorld } = require("../bgworld.js");

const ORIGIN = "https://www.opentable.com";
const PAGE = `${ORIGIN}/r/some-restaurant-toronto`;
const CONTENT = fs.readFileSync(path.join(__dirname, "..", "..", "content.js"), "utf8")
  .replaceAll("location.assign(", "window.__twNavigate(");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 8000) {
  for (const end = Date.now() + ms; !fn(); await sleep(20)) assert.ok(Date.now() < end, `timed out waiting for ${what}`);
}

const checkOf = (date) => ({ target: "t", date, url: PAGE, earliest: "17:00", latest: "21:00", preferred: "19:00", seating: ["standard"] });

function setup(ctx) {
  const plan = { mode: "book", not_before: "2026-12-01T00:00", page_gap_ms: [60000, 60000], round_gap_ms: [60000, 60000],
                 checks: [checkOf("2026-12-20")] };
  const events = [];
  const world = makeWorld({
    storage: { bot: { tabId: 1, armed: true, st: { armed: true, plan, idx: 0, expect: 0, origin: ORIGIN, unsent: [] } } },
    tabs: [{ id: 1, url: PAGE }],
    server: (p, body) => { if (p === "/event") events.push(body); return p === "/plan" ? plan : { ok: true }; },
  });
  const st = () => world.store.bot.st;
  function open(fixture, url, prepare = () => {}) {
    const { window } = load(fixture, url);
    ctx.after(() => window.close());
    prepare(window.document);
    const realWait = window.TW.waitFor;
    window.TW.waitFor = (fn, ms) => realWait(fn, Math.min(ms, 500));
    const navigations = [];
    window.__twNavigate = (to) => navigations.push(to);
    window.chrome = { runtime: { id: "x", getManifest: () => ({ version: "0" }), onMessage: { addListener() {} },
      sendMessage: (m) => world.send(JSON.parse(JSON.stringify(m)), 1) } };
    window.eval(CONTENT);
    return { window, navigations };
  }
  // The next round's look at the restaurant page: resolves to the slot it goes for.
  async function look(times) {
    await world.send({ op: "save", st: { ...structuredClone(st()), plan: structuredClone(plan), idx: 0, expect: 0 } }, 1);
    const t = open("restaurant-open.html", PAGE, (d) => {
      const signIn = d.querySelector("header a"); if (signIn) signIn.remove();
      d.querySelector("[data-test='time-slots']").innerHTML = times.map((x) =>
        `<a href="${ORIGIN}/booking/seating-options?datetime=2026-12-20T${encodeURIComponent(x)}">${x}</a>`).join("");
    });
    await until(() => t.navigations.length, "the slot to be opened");
    t.window.close();
    return st().pending.slot.slice(11);
  }
  // The seating page has nothing the target accepts.
  async function noSeating() {
    const n = events.filter((e) => e.type === "failed").length;
    const t = open("seating-options.html", `${ORIGIN}/booking/seating-options`, (d) => {
      d.getElementById("standard").remove();
    });
    await until(() => events.filter((e) => e.type === "failed").length > n && !st().pending, "the failed report");
    await sleep(50);
    t.window.close();
  }
  return { look, noSeating, open, events, st, world };
}

test("a slot that failed gives way to the next best one, and is tried again after the others", async (ctx) => {
  const s = setup(ctx);
  assert.equal(await s.look(["18:30", "19:00", "20:00"]), "19:00");
  await s.noSeating();
  assert.equal(await s.look(["18:30", "19:00", "20:00"]), "18:30");
  await s.noSeating();
  assert.equal(await s.look(["18:30", "19:00", "20:00"]), "20:00");
  await s.noSeating();
  assert.equal(await s.look(["18:30", "19:00", "20:00"]), "19:00", "all failed: the one that failed longest ago");
});

test("a failed slot is still tried when it's the only one", async (ctx) => {
  const s = setup(ctx);
  assert.equal(await s.look(["19:00"]), "19:00");
  await s.noSeating();
  assert.equal(await s.look(["19:00"]), "19:00");
});

test("a failed slot that was taken and comes back is the best one again", async (ctx) => {
  const s = setup(ctx);
  assert.equal(await s.look(["19:00", "20:00"]), "19:00");
  await s.noSeating();
  assert.equal(await s.look(["20:00"]), "20:00");
  await s.noSeating();
  assert.equal(await s.look(["19:00", "20:00"]), "19:00");
});

test("a slot skipped for opening another restaurant's booking page gives way too", async (ctx) => {
  const s = setup(ctx);
  assert.equal(await s.look(["19:00", "20:00"]), "19:00");
  const t = s.open("booking-details.html", `${ORIGIN}/booking/details`, (d) => { d.getElementById("name").textContent = "Another Place"; });
  await until(() => s.events.some((e) => e.type === "warn") && !s.st().pending, "the skip");
  t.window.close();
  assert.equal(await s.look(["19:00", "20:00"]), "20:00");
});

for (const [what, title, next] of [
  ["an error page gives way too", "Something went wrong", "20:00"],
  ["a block of the whole site says nothing about the slot: it stays first", "Access Denied", "19:00"],
]) {
  test(`booking page broken: ${what}`, async (ctx) => {
    const s = setup(ctx);
    assert.equal(await s.look(["19:00", "20:00"]), "19:00");
    const t = s.open("booking-details.html", `${ORIGIN}/booking/details`, (d) => {
      d.title = title;
      d.body.innerHTML = `<h1>${title}</h1>`;
    });
    await until(() => s.events.some((e) => e.type === "reset"), "the reset");
    t.window.close();
    assert.equal(await s.look(["19:00", "20:00"]), next);
  });
}

// The busy page is the whole site's too: nothing to hold against the slot.
for (const [what, busyPages, done] of [
  ["once: the booking is lost to the back-off", 1, "blocked"],
  ["again after backing off", 2, "reset"],
]) {
  test(`busy page ${what}: the slot stays first`, async (ctx) => {
    const s = setup(ctx);
    assert.equal(await s.look(["19:00", "20:00"]), "19:00");
    for (let i = 1; i <= busyPages; i++) {
      const t = s.open("booking-details.html", "https://cdn.otstatic.com/maintenance/busy/index.html");
      await until(() => s.events.some((e) => e.type === (i === busyPages ? done : "blocked")), `busy page ${i}`);
      t.window.close();
    }
    if (busyPages === 1) {  // the back-off is over
      const t = s.open("restaurant-open.html", `${ORIGIN}/?tablewatch=resume`);
      await until(() => s.events.some((e) => e.type === "failed") && !s.st().pending, "the failed report");
      await sleep(50);
      t.window.close();
    }
    assert.equal(s.events.filter((e) => e.type === "failed").length, 1);
    assert.equal(await s.look(["19:00", "20:00"]), "19:00");
    await s.noSeating();
    assert.equal(await s.look(["19:00", "20:00"]), "20:00", "a failure of its own still counts");
  });
}

test("after an hour a failed slot is the best one again (the failure may have been temporary)", async (ctx) => {
  const s = setup(ctx);
  assert.equal(await s.look(["19:00", "20:00"]), "19:00");
  await s.noSeating();
  const st = structuredClone(s.st());
  st.tried.t["2026-12-20T19:00"] -= 61 * 60 * 1000;
  await s.world.send({ op: "save", st }, 1);
  assert.equal(await s.look(["19:00", "20:00"]), "19:00");
});
