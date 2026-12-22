// A round that is already running must give way to a release: its plan was made before the quiet period,
// and a long one (many targets x dates) would otherwise keep checking straight through the window.
// Runs the real content.js in jsdom against the real background.js. Stubbed server, no network.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { load } = require("./load.js");
const { makeWorld } = require("../bgworld.js");

const ORIGIN = "https://www.opentable.com";
const CONTENT = fs.readFileSync(path.join(__dirname, "..", "..", "content.js"), "utf8")
  .replaceAll("location.assign(", "window.__twNavigate(");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The bot tab has just loaded the page for check 1 of 2, with a 1 s gap before the next one.
async function run(ctx, release) {
  const checks = ["a", "b"].map((target) => ({ target, date: "2099-01-02", url: `${ORIGIN}/r/${target}`,
                                              earliest: "17:00", latest: "21:00", preferred: "19:00" }));
  const plan = { mode: "alert", not_before: "", page_gap_ms: [1000, 1000], round_gap_ms: [60000, 60000], checks, ...release };
  const seen = { plans: 0, navigations: [] };
  const world = makeWorld({
    storage: { bot: { tabId: 1, armed: true, st: { armed: true, plan, idx: 0, expect: 0, origin: ORIGIN, unsent: [] } } },
    tabs: [{ id: 1, url: `${ORIGIN}/r/a` }],
    server: (p) => {
      if (p !== "/plan") return { ok: true };
      seen.plans++;
      return { ...plan, checks: [], quiet_at: null, wake_at: Date.now() + 60000 };  // quiet: the release is next
    },
  });
  const { window } = load("restaurant-open.html", `${ORIGIN}/r/a`);
  ctx.after(() => window.close());
  const realWait = window.TW.waitFor;
  window.TW.waitFor = (fn, ms) => realWait(fn, Math.min(ms, 500));
  window.__twNavigate = (to) => seen.navigations.push(to);
  window.chrome = { runtime: { id: "x", getManifest: () => ({ version: "0" }), onMessage: { addListener() {} },
    sendMessage: (m) => world.send(JSON.parse(JSON.stringify(m)), 1) } };
  window.eval(CONTENT);
  for (const end = Date.now() + 6000; !seen.plans && !seen.navigations.length; await sleep(20)) {
    assert.ok(Date.now() < end, "timed out waiting for the next step");
  }
  return seen;
}

for (const [what, release] of [
  ["the quiet period before a release", () => ({ quiet_at: Date.now() + 200, wake_at: Date.now() + 300200 })],
  ["a release window (no quiet time in the plan)", () => ({ wake_at: Date.now() + 200 })],
]) {
  test(`a running round stops for ${what} and asks for a new plan`, async (ctx) => {
    const seen = await run(ctx, release());
    assert.deepEqual(seen.navigations, [], "the old round must not load another page");
    assert.equal(seen.plans, 1);
  });
}

test("a release still far off leaves the running round alone", async (ctx) => {
  const seen = await run(ctx, { quiet_at: Date.now() + 3600000, wake_at: Date.now() + 3900000 });
  assert.deepEqual(seen.navigations, [`${ORIGIN}/r/b`]);
  assert.equal(seen.plans, 0);
});
