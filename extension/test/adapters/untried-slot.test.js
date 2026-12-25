// What the next look at a restaurant goes for after a slot wasn't booked:
// - skipped quietly (wrong restaurant): another acceptable slot, not the same one until it's gone;
// - "Book manually" alert sent: nothing for the target for an hour, the user may be booking by hand;
//   then the other acceptable slots before the one that failed;
// - sign-in asked for: the same slot, once signed in.
// Runs the real content.js in jsdom against the real background.js. Stubbed server, no network.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { load } = require("./load.js");
const { makeWorld } = require("../bgworld.js");

const ORIGIN = "https://www.opentable.com";
const PAGE = `${ORIGIN}/r/some-restaurant-toronto`;
const DETAILS = `${ORIGIN}/booking/details`;
const BUSY = "https://cdn.otstatic.com/maintenance/busy/index.html";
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
  const s = { down: false, timeout: false, refused: [] };
  const events = [], alerted = new Set();
  // As server.py: one "Book manually" alert per slot while it's offered, and the answer says whether this event raised it.
  const failedAnswer = ({ slot }) => { const first = !alerted.has(slot); alerted.add(slot); return { ok: true, alerted: first }; };
  const world = makeWorld({
    storage: { bot: { tabId: 1, armed: true, st: { armed: true, plan, idx: 0, expect: 0, origin: ORIGIN, unsent: [] } } },
    tabs: [{ id: 1, url: PAGE }],
    server: (p, body) => { if (s.down) { s.refused.push(body); throw s.timeout ? new DOMException("timed out", "TimeoutError") : new Error("server down"); }
      if (p === "/event") events.push(body);
      if (body && body.type === "check" && !body.broken) {
        for (const a of alerted) if (a.startsWith(body.date) && !(body.container_found && body.acceptable.includes(a))) alerted.delete(a);
      }
      return p === "/plan" ? plan : body && body.type === "failed" ? failedAnswer(body) : { ok: true }; },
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
  // The next round's look at the restaurant page: resolves to the slot it goes for (null: none).
  // times null: a fully booked day, without a slots box.
  async function look(times, date = "2026-12-20") {
    const round = { ...structuredClone(plan), checks: [checkOf(date)] };
    await world.send({ op: "save", st: { ...structuredClone(st()), plan: round, idx: 0, expect: 0 } }, 1);
    const checks = events.filter((e) => e.type === "check").length;
    const t = open("restaurant-open.html", PAGE, (d) => {
      const signIn = d.querySelector("header a"); if (signIn) signIn.remove();
      const box = d.querySelector("[data-test='time-slots']");
      if (!times) return box.remove();
      box.innerHTML = times.map((x) =>
        `<a href="${ORIGIN}/booking/seating-options?datetime=${date}T${encodeURIComponent(x)}">${x}</a>`).join("");
    });
    const text = () => (t.window.document.querySelector("#tablewatch-bar span") || {}).textContent;
    await until(() => t.navigations.length || /round done/.test(text()), "the slot to be opened, or the round to end");
    const opened = t.navigations.length > 0;
    t.window.close();
    const [check, ...more] = events.filter((e) => e.type === "check").slice(checks);
    assert.equal(more.length, 0);
    assert.equal(check.slot, opened ? st().pending.slot : "", "the server is told what is being booked");
    return opened ? st().pending.slot.slice(11) : null;
  }
  // The slot's link opens another restaurant's booking page: skipped, no alert.
  async function wrongRestaurant() {
    const n = events.filter((e) => e.type === "warn").length;
    const t = open("booking-details.html", DETAILS, (d) => { d.getElementById("name").textContent = "Another Place"; });
    await until(() => events.filter((e) => e.type === "warn").length > n && !st().pending, "the skip");
    t.window.close();
  }
  // The seating page has nothing the target accepts: "Book manually" alert.
  async function noSeating() {
    const t = open("seating-options.html", `${ORIGIN}/booking/seating-options`, (d) => { d.getElementById("standard").remove(); });
    await failedReport(t);
  }
  async function failedReport(t) {
    await until(() => count("failed") > reported && !st().pending && !st().unsent.length, "the failed report");
    reported = count("failed");
    await sleep(50);
    t.window.close();
  }
  let reported = 0;
  const count = (type) => events.filter((e) => e.type === type).length;
  const hourLater = () => { for (const e of world.store.manual) e.at -= 61 * 60 * 1000;
                            for (const t of Object.values(st().tried || {})) for (const e of Object.values(t)) e.at -= 61 * 60 * 1000;
                            for (const t of Object.values(st().failedDates || {})) for (const d of Object.keys(t)) t[d] -= 61 * 60 * 1000; };
  return Object.assign(s, { hourLater, look, wrongRestaurant, noSeating, failedReport, open, events, count, st, world, plan });
}

// ---------------------------------------------------------------- skipped quietly
test("a skipped slot gives way to the next best one, and is tried again after the others", async (ctx) => {
  const s = setup(ctx);
  for (const want of ["19:00", "18:30", "20:00"]) {
    assert.equal(await s.look(["18:30", "19:00", "20:00"]), want);
    await s.wrongRestaurant();
  }
  assert.equal(await s.look(["18:30", "19:00", "20:00"]), "19:00", "all skipped: the one skipped longest ago");
  assert.equal(s.count("failed"), 0);
});

test("a skipped slot is still tried when it's the only one", async (ctx) => {
  const s = setup(ctx);
  assert.equal(await s.look(["19:00"]), "19:00");
  await s.wrongRestaurant();
  assert.equal(await s.look(["19:00"]), "19:00");
});

test("a skipped slot that was taken and comes back is the best one again", async (ctx) => {
  const s = setup(ctx);
  assert.equal(await s.look(["19:00", "20:00"]), "19:00");
  await s.wrongRestaurant();
  assert.equal(await s.look(["20:00"]), "20:00");
  await s.wrongRestaurant();
  assert.equal(await s.look(["19:00", "20:00"]), "19:00");
});

test("after an hour a skipped slot is the best one again (the cause may have been temporary)", async (ctx) => {
  const s = setup(ctx);
  assert.equal(await s.look(["19:00", "20:00"]), "19:00");
  await s.wrongRestaurant();
  const st = structuredClone(s.st());
  st.tried.t["2026-12-20T19:00"].at -= 61 * 60 * 1000;
  await s.world.send({ op: "save", st }, 1);
  assert.equal(await s.look(["19:00", "20:00"]), "19:00");
});

// ---------------------------------------------------------------- "Book manually" alert sent
const errorPage = (title) => (d) => { d.title = title; d.body.innerHTML = `<h1>${title}</h1>`; };
for (const [what, fail] of [
  ["no acceptable seating", (s) => s.noSeating()],
  ["an unexpected page", (s) => s.failedReport(s.open("booking-details.html", `${ORIGIN}/booking/other`))],
  ["an error page", (s) => s.failedReport(s.open("booking-details.html", DETAILS, errorPage("Something went wrong")))],
  ["a block", (s) => s.failedReport(s.open("booking-details.html", DETAILS, errorPage("Access Denied")))],
  ["the busy page, after backing off", async (s) => {
    const t = s.open("booking-details.html", BUSY);
    await until(() => s.count("blocked"), "the back-off");
    t.window.close();
    await s.failedReport(s.open("restaurant-open.html", `${ORIGIN}/?tablewatch=resume`));
  }],
  ["the busy page twice", async (s) => {
    const t = s.open("booking-details.html", BUSY);
    await until(() => s.count("blocked"), "the back-off");
    t.window.close();
    await s.failedReport(s.open("booking-details.html", BUSY));
  }],
]) {
  test(`"Book manually" after ${what}: nothing is booked for an hour`, async (ctx) => {
    const s = setup(ctx);
    assert.equal(await s.look(["19:00", "20:00"]), "19:00");
    await fail(s);
    assert.equal(s.count("failed"), 1);
    assert.equal(await s.look(["19:00", "20:00"]), null);
    assert.equal(await s.look(["20:00"]), null, "nor once the failed slot is gone (the user may have it)");
  });
  test(`after ${what} and the hour's hold, the other slot is tried before the failed one`, async (ctx) => {
    const s = setup(ctx);
    assert.equal(await s.look(["19:00", "20:00"]), "19:00");
    await fail(s);
    s.hourLater();
    assert.equal(await s.look(["19:00", "20:00"]), "20:00");
  });
}

test("a slot that never works doesn't keep the others from being tried, on any date", async (ctx) => {
  const s = setup(ctx);
  const all = ["18:30", "19:00", "20:00"];
  for (const want of ["19:00", "18:30", "20:00"]) {
    assert.equal(await s.look(all), want);
    await s.noSeating();
    assert.equal(await s.look(all), null, "held after each alert");
    s.hourLater();
  }
  assert.equal(await s.look(["19:00"]), "19:00", "retried when it's the only one");
  await s.noSeating();  // no second alert for it, so no hold
  assert.equal(await s.look(["19:00"], "2026-12-21"), "19:00");
  await s.wrongRestaurant();
  assert.equal(await s.look(["19:00", "20:30"]), "20:30");
});

test("a failed slot that comes back after a fully booked day (no slots box) still goes after the others", async (ctx) => {
  const s = setup(ctx);
  assert.equal(await s.look(["18:30", "19:00"]), "19:00");
  await s.noSeating();
  s.hourLater();
  assert.equal(await s.look(null), null);
  assert.equal(await s.look(["18:30", "19:00"]), "18:30");
});

// Each failure of a slot that was gone for a look alerts again and renews the hold: going first again, it
// would keep the others from ever getting a try.
test("a failed slot that's missing at a look now and then doesn't keep the others from being tried", async (ctx) => {
  const s = setup(ctx);
  const all = ["18:30", "19:00", "20:00"];
  for (const want of ["19:00", "18:30", "20:00", "19:00"]) {
    assert.equal(await s.look(all), want);
    await s.noSeating();
    assert.equal(await s.look(["18:30", "20:00"]), null, "held");
    assert.equal(await s.look(all), null, "still held");
    s.hourLater();
  }
  assert.equal(s.count("failed"), 4);
});

test("a skipped slot that comes back after a fully booked day (no slots box) is the best one again", async (ctx) => {
  const s = setup(ctx);
  assert.equal(await s.look(["18:30", "19:00"]), "19:00");
  await s.wrongRestaurant();
  assert.equal(await s.look(null), null);
  assert.equal(await s.look(["18:30", "19:00"]), "19:00");
});

test("a broken page says nothing about the slots: the failed one stays last", async (ctx) => {
  const s = setup(ctx);
  assert.equal(await s.look(["18:30", "19:00"]), "19:00");
  await s.noSeating();
  s.hourLater();
  await s.world.send({ op: "save", st: { ...structuredClone(s.st()), plan: s.plan, idx: 0, expect: 0 } }, 1);
  const t = s.open("restaurant-open.html", PAGE, errorPage("Something went wrong"));
  await until(() => s.count("reset"), "the reset");
  t.window.close();
  assert.equal(await s.look(["18:30", "19:00"]), "18:30");
});

test("the hold covers the target's other dates: it is booked once", async (ctx) => {
  const s = setup(ctx);
  assert.equal(await s.look(["19:00", "20:00"]), "19:00");
  await s.noSeating();
  assert.equal(await s.look(["19:00", "20:00"], "2026-12-21"), null);
});

// Rounds as the bot runs them: /plan, then each date's page, until it opens a slot or the round ends.
// `slots`: { date: times }. `onPage(date)` runs before a page loads. Resolves to the "date time" it went for (null: none).
async function round(s, slots, onPage = () => {}) {
  s.plan.checks = Object.keys(slots).map((date) => ({ ...checkOf(date), url: `${PAGE}?d=${date}` }));
  s.plan.page_gap_ms = [0, 0];
  await s.world.send({ op: "save", st: { ...structuredClone(s.st()), plan: null, idx: -1, expect: null } }, 1);
  let t = s.open("restaurant-open.html", `${ORIGIN}/?tablewatch=resume`);
  for (;;) {
    const text = () => (t.window.document.querySelector("#tablewatch-bar span") || {}).textContent;
    await until(() => t.navigations.length || /round done/.test(text()), "the next page, or the end of the round");
    const to = t.navigations[0];
    t.window.close();
    if (!to) return null;
    if (s.st().pending) return s.st().pending.slot.replace("T", " ");
    const date = new URL(to).searchParams.get("d");
    onPage(date);
    t = s.open("restaurant-open.html", to, (d) => {
      const signIn = d.querySelector("header a"); if (signIn) signIn.remove();
      d.querySelector("[data-test='time-slots']").innerHTML = slots[date].map((x) =>
        `<a href="${ORIGIN}/booking/seating-options?datetime=${date}T${encodeURIComponent(x)}">${x}</a>`).join("");
    });
  }
}
const BAR_ONLY = { "2026-12-20": ["18:00", "18:30", "19:00", "19:30", "20:00"], "2026-12-21": ["19:00"] };

test("after the hold, a date without a failed slot goes before the failed date's other slots", async (ctx) => {
  const s = setup(ctx);
  assert.equal(await round(s, BAR_ONLY), "2026-12-20 19:00");
  await s.noSeating();
  assert.equal(await round(s, BAR_ONLY), null, "held");
  s.hourLater();
  assert.equal(await round(s, BAR_ONLY), "2026-12-21 19:00");
  assert.equal(s.count("failed"), 1, "one alert, one hold");
});

test("a hold that ends between two dates of a round: the failed date still lets the other one go first", async (ctx) => {
  const s = setup(ctx);
  assert.equal(await round(s, BAR_ONLY), "2026-12-20 19:00");
  await s.noSeating();
  assert.equal(await round(s, BAR_ONLY, (date) => { if (date === "2026-12-20") s.hourLater(); }), null);
  assert.equal(await round(s, BAR_ONLY), "2026-12-21 19:00");
});

// A slot missing at one look (taken for a moment, or the page loaded slowly) alerts again when it's back and
// fails. That must not put its date first again: each failure would renew the hold, and the good date never get a try.
const BLINK = { ...BAR_ONLY, "2026-12-20": [] };
test("the failed date stays last when its slot was gone for a look during the hold", async (ctx) => {
  const s = setup(ctx);
  assert.equal(await round(s, BAR_ONLY), "2026-12-20 19:00");
  await s.noSeating();
  assert.equal(await round(s, BLINK), null, "held");
  assert.equal(await round(s, BAR_ONLY), null, "still held");
  s.hourLater();
  assert.equal(await round(s, BAR_ONLY), "2026-12-21 19:00");
  assert.equal(s.count("failed"), 1, "one alert, one hold");
});

test("a hold that ends during a round: the failed date also waits if its slot was gone for a look", async (ctx) => {
  const s = setup(ctx);
  assert.equal(await round(s, BAR_ONLY), "2026-12-20 19:00");
  await s.noSeating();
  assert.equal(await round(s, BLINK), null, "held");
  assert.equal(await round(s, BAR_ONLY, (date) => { if (date === "2026-12-20") s.hourLater(); }), null);
  assert.equal(await round(s, BAR_ONLY), "2026-12-21 19:00");
});

test("dates that keep failing and blinking take turns", async (ctx) => {
  const s = setup(ctx);
  for (const want of ["2026-12-20 19:00", "2026-12-21 19:00", "2026-12-20 18:30", "2026-12-21 19:00"]) {
    assert.equal(await round(s, BAR_ONLY), want);
    await s.noSeating();
    assert.equal(await round(s, { "2026-12-20": [], "2026-12-21": [] }), null);
    s.hourLater();
  }
});

test("a skipped slot (no alert) doesn't put its date last", async (ctx) => {
  const s = setup(ctx);
  assert.equal(await round(s, BAR_ONLY), "2026-12-20 19:00");
  await s.wrongRestaurant();
  assert.equal(await round(s, BAR_ONLY), "2026-12-20 18:30");
});

test("the failed date's other slots are tried in the same round if the other date has none", async (ctx) => {
  const s = setup(ctx);
  assert.equal(await round(s, BAR_ONLY), "2026-12-20 19:00");
  await s.noSeating();
  s.hourLater();
  assert.equal(await round(s, { ...BAR_ONLY, "2026-12-21": [] }), "2026-12-20 18:30");
});

test("the hold survives Stop and Start", async (ctx) => {
  const s = setup(ctx);
  assert.equal(await s.look(["19:00", "20:00"]), "19:00");
  await s.noSeating();
  await s.world.send({ op: "stop" }, 1);
  await s.world.send({ op: "start", origin: ORIGIN }, 1);
  assert.equal(await s.look(["19:00", "20:00"]), null);
  s.hourLater();
  assert.equal(await s.look(["19:00", "20:00"]), "19:00", "the new rotation doesn't know the slot failed");
  await s.noSeating();  // but this raises no second alert, so no hold either
  assert.equal(await s.look(["19:00", "20:00"]), "20:00");
});

test("an alert from a tab stopped meanwhile holds the target too", async (ctx) => {
  const s = setup(ctx);
  await s.world.send({ op: "settle", clicked: false, ev: { type: "failed", target: "t", slot: "2026-12-20T19:00" } }, 2);
  assert.equal(await s.look(["19:00", "20:00"]), null);
});

test("an alert the server doesn't have yet holds the target already", async (ctx) => {
  const s = setup(ctx);
  await s.world.send({ op: "save", st: { ...structuredClone(s.st()), unsent: [{ type: "failed", target: "t", slot: "2026-12-20T19:00" }] } }, 1);
  assert.equal(await s.look(["19:00", "20:00"]), null);
});

// The slot fails while the server doesn't answer; then Stop, which drops the unsent alert, and Start.
async function failUnansweredThenRestart(s) {
  assert.equal(await s.look(["19:00", "20:00"]), "19:00");
  s.down = true;
  const t = s.open("seating-options.html", `${ORIGIN}/booking/seating-options`, (d) => { d.getElementById("standard").remove(); });
  await until(() => s.refused.some((e) => e && e.type === "failed") && !s.st().pending, "the lost report");
  await sleep(50);
  t.window.close();
  s.down = false;
  assert.equal((await s.world.send({ op: "held", target: "t" }, 1)).held, true, "held while the alert is queued");
  await s.world.send({ op: "stop" }, 1);
  await s.world.send({ op: "start", origin: ORIGIN }, 1);
  assert.equal(s.count("failed"), 0);
}

test("an alert that never went out (server down, then Stop and Start) doesn't hold the target: it's retried and alerts", async (ctx) => {
  const s = setup(ctx);
  await failUnansweredThenRestart(s);
  assert.equal(await s.look(["19:00", "20:00"]), "19:00");
  await s.noSeating();
  assert.equal(s.count("failed"), 1);
  assert.equal(await s.look(["19:00", "20:00"]), null, "held now that the user was alerted");
});

test("an alert that may have gone out (the server's answer timed out) still holds the target after Stop and Start", async (ctx) => {
  const s = setup(ctx);
  s.timeout = true;
  await failUnansweredThenRestart(s);
  assert.equal(await s.look(["19:00", "20:00"]), null);
});

test("an alert lost by a tab stopped meanwhile (server down) doesn't hold the target", async (ctx) => {
  const s = setup(ctx);
  s.down = true;
  await s.world.send({ op: "settle", clicked: false, ev: { type: "failed", target: "t", slot: "2026-12-20T19:00" } }, 2);
  s.down = false;
  assert.equal(await s.look(["19:00", "20:00"]), "19:00");
});

test("rehearse mode books nothing, so nothing is held", async (ctx) => {
  const s = setup(ctx);
  s.plan.mode = "rehearse";
  assert.equal(await s.look(["19:00", "20:00"]), "19:00");
  await s.noSeating();
  assert.equal(await s.look(["19:00", "20:00"]), "20:00", "on to the next slot at once");
});

test("a rehearsal's failure doesn't hold the target after a switch to book mode", async (ctx) => {
  const s = setup(ctx);
  s.plan.mode = "rehearse";
  assert.equal(await s.look(["19:00", "20:00"]), "19:00");
  await s.noSeating();
  s.plan.mode = "book";
  assert.equal(await s.look(["19:00", "20:00"]), "20:00");
});

test("a held check offers the slots to the server for an alert, and opens none", async (ctx) => {
  const s = setup(ctx);
  assert.equal(await s.look(["19:00"]), "19:00");
  assert.equal(s.events.findLast((e) => e.type === "check").held, undefined);
  await s.noSeating();
  assert.equal(await s.look(["19:00", "20:00"]), null);
  const check = s.events.findLast((e) => e.type === "check");
  assert.equal(check.held, true);
  assert.deepEqual([...check.acceptable].sort(), ["2026-12-20T19:00", "2026-12-20T20:00"]);
});

// ---------------------------------------------------------------- sign-in asked for
test("a sign-in alert the server didn't get is still marked as one for a slot when sent again", async (ctx) => {
  const s = setup(ctx);
  assert.equal(await s.look(["19:00"]), "19:00");
  s.down = true;
  const t = s.open("booking-details.html", `${ORIGIN}/authenticate/start`, (d) => {
    const w = d.defaultView, real = w.setTimeout.bind(w);
    w.setTimeout = (fn, ms) => real(fn, Math.min(ms, 20));
  });
  await until(() => s.refused.some((e) => e.type === "login_required"), "the lost report");
  s.down = false;
  await until(() => s.count("login_required") && typeof s.st().login === "number", "the report");
  t.window.close();
  assert.equal(s.events.find((e) => e.type === "login_required").booking, true);
  assert.equal(s.st().loginForSlot, undefined, "a later reminder is an ordinary one");
});

test("a redirect to the sign-in page pauses for the login; the slot is neither tried nor held", async (ctx) => {
  const s = setup(ctx);
  assert.equal(await s.look(["19:00", "20:00"]), "19:00");
  const t = s.open("booking-details.html", `${ORIGIN}/authenticate/start`);
  await until(() => s.count("login_required") && typeof s.st().login === "number", "the sign-in alert");
  assert.match(t.window.document.querySelector("#tablewatch-bar span").textContent, /NOT SIGNED IN/);
  t.window.close();
  assert.equal(s.events.find((e) => e.type === "login_required").target, "t");
  assert.equal(s.st().pending, null);
  assert.equal(s.count("failed"), 0, "no 'Book manually' alert");
  assert.equal(s.events.find((e) => e.type === "login_required").booking, true, "the server is told to alert in any case");
  assert.equal(s.st().tried, undefined);
  await s.world.send({ op: "save", st: { ...structuredClone(s.st()), login: false } }, 1);  // signed in
  assert.equal(await s.look(["19:00", "20:00"]), "19:00");
});

test("a sign-in page that comes back by itself pauses once; after that the slot is given up", async (ctx) => {
  const s = setup(ctx);
  const signInPage = () => s.open("booking-details.html", `${ORIGIN}/authenticate/start`);
  // Back on a page that looks signed in: the bot carries on (its 10 s poll is sped up).
  async function comesBack() {
    const t = s.open("restaurant-open.html", `${ORIGIN}/`, (d) => {
      const signIn = d.querySelector("header a"); if (signIn) signIn.remove();
      const w = d.defaultView, real = w.setTimeout.bind(w);
      w.setTimeout = (fn, ms) => real(fn, Math.min(ms, 20));
    });
    await until(() => t.navigations.length, "the next round");
    t.window.close();
  }
  assert.equal(await s.look(["19:00", "20:00"]), "19:00");
  const t = signInPage();
  await until(() => s.count("login_required") && typeof s.st().login === "number", "the sign-in alert");
  t.window.close();
  await comesBack();
  assert.equal(s.count("login_ok"), 1);

  for (const want of ["19:00", "20:00"]) {
    assert.equal(await s.look(["19:00", "20:00"]), want);
    await s.failedReport(signInPage());
    assert.match(s.events.findLast((e) => e.type === "failed").message, /keeps asking to sign in/);
    s.hourLater();
  }
  assert.equal(s.count("login_required"), 1);
  assert.equal(s.count("login_ok"), 1, "one 'signed in' alert in all");

  // A day later it may be a real sign-in again.
  await s.look(["19:00"]);
  await s.world.send({ op: "save", st: { ...structuredClone(s.st()), signInAt: Date.now() - 25 * 60 * 60 * 1000 } }, 1);
  const again = signInPage();
  await until(() => s.count("login_required") === 2, "the second sign-in alert");
  again.window.close();
});

for (const path of ["/r/design-inn", "/fr-CA/r/design-inn"]) {
  test(`a redirect to ${path} ("sign-in" in a restaurant's name) is no sign-in page: "Book manually", not paused`, async (ctx) => {
    const s = setup(ctx);
    assert.equal(await s.look(["19:00", "20:00"]), "19:00");
    await s.failedReport(s.open("booking-details.html", ORIGIN + path));
    assert.match(s.events.findLast((e) => e.type === "failed").message, /unexpected redirect to .*design-inn/);
    assert.equal(s.count("login_required"), 0);
    assert.ok(!s.st().login);
  });
}

test("signed in on the page of a watched restaurant with \"sign-in\" in its name: carries on", async (ctx) => {
  const s = setup(ctx);
  const plan = { ...structuredClone(s.plan), checks: [{ ...checkOf("2026-12-20"), url: `${ORIGIN}/r/design-inn` }] };
  await s.world.send({ op: "save", st: { ...structuredClone(s.st()), plan, login: Date.now() } }, 1);
  const t = s.open("restaurant-open.html", `${ORIGIN}/r/design-inn`, (d) => {
    const signIn = d.querySelector("header a"); if (signIn) signIn.remove();
    const w = d.defaultView, real = w.setTimeout.bind(w);
    w.setTimeout = (fn, ms) => real(fn, Math.min(ms, 20));
  });
  await until(() => s.count("login_ok"), "the signed-in report");
  t.window.close();
});
