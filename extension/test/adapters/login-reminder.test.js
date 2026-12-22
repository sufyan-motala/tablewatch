// While the bot waits for you to sign in, its only sign of life is the login reminder. It must reach the server
// well within the 10 min after which a quiet tab counts as dead (false alert + browsing data cleared).
// Runs the real content.js in jsdom against the real background.js, on a fake clock. No network.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { load } = require("./load.js");
const { makeWorld } = require("../bgworld.js");

const ORIGIN = "https://www.opentable.com";
const SIGN_IN = `${ORIGIN}/authenticate/start`;
const CONTENT = fs.readFileSync(path.join(__dirname, "..", "..", "content.js"), "utf8");
const MIN = 60000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The bot tab, waiting for a login that never comes. Each poll takes `pollMs` of fake time, and the page is
// loaded again every `reloadMs` (a sign-in flow moves through several pages). The first `failures` reminders don't
// reach the server. Returns the times of those that do.
async function remindersAt(ctx, { pollMs, reloadMs = Infinity, failures = 0, totalMs }) {
  let now = Date.now();
  const start = now;
  const reminders = [];
  const world = makeWorld({
    storage: { bot: { tabId: 1, armed: true, st: { armed: true, login: start, idx: -1, origin: ORIGIN, unsent: [] } } },
    tabs: [{ id: 1, url: SIGN_IN }],
    server: (p, body) => {
      if (p === "/event" && body.type === "login_required" && body.reminder) {
        if (failures-- > 0) throw new Error("HTTP 500");
        reminders.push(now - start);
      }
      return { ok: true };
    },
  });
  let page;
  const open = () => {
    if (page) page.window.close();
    const { window } = load("restaurant-open.html", SIGN_IN);
    page = { window, poll: null, loaded: now };
    const mine = page;
    window.Date.now = () => now;
    window.setTimeout = (fn) => { mine.poll = fn; return 1; };
    window.clearTimeout = () => {};
    window.chrome = { runtime: { id: "x", getManifest: () => ({ version: "0" }), onMessage: { addListener() {} },
      sendMessage: (m) => world.send(JSON.parse(JSON.stringify(m)), 1) } };
    window.eval(CONTENT);
  };
  ctx.after(() => page.window.close());
  open();
  while (now - start < totalMs) {
    if (now - page.loaded >= reloadMs) open();
    for (const end = Date.now() + 5000; !page.poll; await sleep(1)) assert.ok(Date.now() < end, "no login poll scheduled");
    const { poll } = page;
    page.poll = null;
    now += pollMs;
    await poll();
    await sleep(5);  // let the save reach background.js
  }
  return reminders;
}
const longestGap = (times, totalMs) => Math.max(...[...times, totalMs].map((t, i) => t - (i ? times[i - 1] : 0)));

for (const [what, opts] of [
  ["in a background tab whose timers run once a minute", { pollMs: MIN }],
  ["while the sign-in moves from page to page", { pollMs: 10000, reloadMs: 4 * MIN }],
]) {
  test(`the login reminder keeps the tab alive ${what}`, async (ctx) => {
    const times = await remindersAt(ctx, { ...opts, totalMs: 30 * MIN });
    assert.ok(longestGap(times, 30 * MIN) <= 6 * MIN, `reminders at ${times.map((t) => t / MIN)} min`);
  });
}

test("a login reminder that didn't reach the server is sent again on the next poll", async (ctx) => {
  const times = await remindersAt(ctx, { pollMs: MIN, failures: 1, totalMs: 12 * MIN });
  assert.deepEqual(times, [6 * MIN, 11 * MIN]);
});

test("page loads don't add login reminders", async (ctx) => {
  const times = await remindersAt(ctx, { pollMs: 10000, reloadMs: MIN, totalMs: 11 * MIN });
  assert.deepEqual(times, [5 * MIN, 10 * MIN]);
});

test("in a foreground tab the login reminder still goes out every 5 min, not more", async (ctx) => {
  const times = await remindersAt(ctx, { pollMs: 10000, totalMs: 16 * MIN });
  assert.deepEqual(times, [5 * MIN, 10 * MIN, 15 * MIN]);
});
