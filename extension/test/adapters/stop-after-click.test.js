// Stop (or Start in another tab) between the Complete click and the confirmation must not lose the
// "booked" report: the server's ledger is what stops a later run from booking again. Runs the REAL
// content.js + lib.js + opentable.js in jsdom against the REAL background.js. Synthetic fixture, stubbed
// server, no network: nothing real is contacted or booked.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { load } = require("./load.js");
const { makeWorld, flush } = require("../bgworld.js");

const ORIGIN = "https://www.opentable.com";
const DETAILS = `${ORIGIN}/booking/details`;
const CONTENT = fs.readFileSync(path.join(__dirname, "..", "..", "content.js"), "utf8")
  .replaceAll("location.assign(", "window.__twNavigate(");
// `down`: the server answers /plan but takes no events.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 8000) {
  for (const end = Date.now() + ms; !fn(); await sleep(20)) assert.ok(Date.now() < end, `timed out waiting for ${what}`);
}

function setup() {
  const server = { down: false, events: [] };
  const plan = { mode: "book", not_before: "", page_gap_ms: [60000, 60000], round_gap_ms: [60000, 60000],
                 checks: ["t", "u"].map((target) => ({ target, date: "2099-01-02", url: `${ORIGIN}/r/${target}` })) };
  const pending = { target: "t", slot: "2099-01-02T19:30", href: `${DETAILS}?x=1`, restaurants: ["Some Restaurant"], clicked: false };
  const world = makeWorld({
    storage: { bot: { tabId: 1, armed: true, st: { armed: true, plan, idx: 0, origin: ORIGIN, pending, unsent: [] } } },
    tabs: [{ id: 1, url: DETAILS }, { id: 2, url: `${ORIGIN}/` }],
    server: (p, body) => {
      if (server.down && p === "/event") throw new Error("down");
      if (p === "/event" && server.reject && server.reject(body)) throw Object.assign(new Error("rejected"), { status: 400 });
      if (p === "/plan") {  // the answer is fixed before anything onPlan() lets happen
        const answer = structuredClone(plan);
        return (api.onPlan ? api.onPlan() : Promise.resolve()).then(() => answer);
      }
      if (p === "/event") server.events.push(body);
      return { ok: true };
    },
  });
  const windows = [];
  // A page load in tab 1: fresh jsdom, fresh content.js.
  function open(fixture = "booking-details.html", url = DETAILS, prepare = () => {}) {
    const { window } = load(fixture, url);
    prepare(window);
    windows.push(window);
    const t = { window, clicks: 0, navigations: [], onClick: () => {} };
    const realWait = window.TW.waitFor;
    window.TW.waitFor = (fn, ms) => realWait(fn, Math.min(ms, 3000));
    window.__twNavigate = (to) => t.navigations.push(to);
    window.chrome = { runtime: { id: "x", getManifest: () => ({ version: "0" }), onMessage: { addListener: (f) => (t.message = f) },
      sendMessage: (m) => world.send(JSON.parse(JSON.stringify(m)), 1) } };
    const button = window.document.querySelector("[data-test='complete-reservation-button']");
    if (button) button.addEventListener("click", () => { t.clicks++; t.onClick(); });
    window.eval(CONTENT);
    t.press = () => window.document.querySelector("#tablewatch-bar button").click();
    t.confirm = () => window.history.pushState({}, "", "/booking/view/1");
    return t;
  }
  const booked = () => server.events.filter((e) => e.type === "booked");
  const close = () => windows.forEach((w) => w.close());
  const stop = async (t) => { t.press(); await until(() => /: stopped/.test(t.window.document.querySelector("#tablewatch-bar span").textContent), "Stop"); };
  // Start pressed in another tab; `t` (tab 1) is told it was disarmed.
  const startElsewhere = async (t) => {
    await world.send({ op: "start", origin: ORIGIN }, 2);
    t.message({ op: "disarmed" }, { id: "x" });
  };
  const planTargets = async (tab) => (await world.send({ op: "api", path: "/plan" }, tab)).data.checks.map((c) => c.target);
  const api = { world, server, open, booked, close, stop, startElsewhere, planTargets, onPlan: null };
  return api;
}

async function clicked(s) {
  const t = s.open();
  await until(() => t.clicks === 1, "the Complete click");
  return t;
}

test("Stop after the click, confirmation in the same page: booked is still reported", async (ctx) => {
  const s = setup(); ctx.after(s.close);
  const t = await clicked(s);
  await s.stop(t);
  t.confirm();
  await until(() => s.booked().length, "the booked report");
  assert.equal(s.booked()[0].target, "t");
  assert.equal(s.booked()[0].slot, "2099-01-02T19:30");
  assert.equal((await s.world.send({ op: "load" }, 1)).bot, false, "stays stopped");
  await sleep(100);
  assert.deepEqual(t.navigations, []);
});

test("Stop after the click, confirmation is a new page load: booked is still reported, once", async (ctx) => {
  const s = setup(); ctx.after(s.close);
  const t = await clicked(s);
  await s.stop(t);
  t.window.close();
  s.open("booking-details.html", `${ORIGIN}/booking/view/1`);
  await until(() => s.booked().length, "the booked report");
  assert.equal(s.booked()[0].target, "t");
  // Later page loads in that tab report nothing more.
  s.open("booking-details.html", `${ORIGIN}/booking/view/1`);
  await sleep(1500);
  assert.equal(s.booked().length, 1);
  assert.deepEqual(await s.planTargets(2), ["t", "u"], "the (stubbed) server's plan is passed on unfiltered again");
});

test("Start in another tab after the click: its plan skips the target, and booked is reported", async (ctx) => {
  const s = setup(); ctx.after(s.close);
  const t = await clicked(s);
  await s.startElsewhere(t);
  assert.deepEqual(await s.planTargets(2), ["u"], "outcome unknown: don't book the target again");
  t.confirm();
  await until(() => s.booked().length, "the booked report");
  assert.equal(s.booked()[0].target, "t");
});

test("Stop after the click, then a page repeating a note of the form: unknown outcome, not booked", async (ctx) => {
  const s = setup(); ctx.after(s.close);
  const note = (w) => { const p = w.document.createElement("p"); p.textContent = "\nReservation confirmed by text message only.\n"; w.document.body.append(p); };
  const t = s.open("booking-details.html", DETAILS, note);
  await until(() => t.clicks === 1, "the Complete click");
  await s.stop(t);
  t.window.close();
  s.open("booking-details.html", `${ORIGIN}/booking/payment`, note);
  await until(() => s.server.events.some((e) => e.type === "failed"), "the failed report");
  assert.equal(s.server.events.find((e) => e.type === "failed").unknown, true);
  assert.equal(s.booked().length, 0);
});

test("server down when a stopped tab gets the confirmation: kept, target skipped, sent later", async (ctx) => {
  const s = setup(); ctx.after(s.close);
  const t = await clicked(s);
  await s.stop(t);
  s.server.down = true;
  t.confirm();
  await until(() => (s.world.store.owed || []).length === 1, "the booking to be stored");
  await s.world.send({ op: "start", origin: ORIGIN }, 2);
  assert.deepEqual(await s.planTargets(2), ["u"], "the server hasn't got it: the extension holds the target");
  s.server.down = false;
  await s.planTargets(2);
  await flush();
  assert.equal(s.booked().length, 1);
  assert.equal(s.booked()[0].late, true);
  assert.deepEqual(s.world.store.owed, []);
});

test("Stop then Start in the same tab before the confirmation: waits for it instead of navigating away", async (ctx) => {
  const s = setup(); ctx.after(s.close);
  const t = await clicked(s);
  await s.stop(t);
  t.press();  // Start again
  await sleep(300);
  assert.deepEqual(t.navigations, [], "must not leave the page before the confirmation");
  t.confirm();
  await until(() => s.booked().length, "the booked report");
  assert.equal(t.clicks, 1);
});

test("unconfirmed click in a stopped tab is reported as failed, not booked", async (ctx) => {
  const s = setup(); ctx.after(s.close);
  const t = await clicked(s);
  await s.stop(t);
  t.window.history.pushState({}, "", "/somewhere-else");
  await until(() => s.server.events.some((e) => e.type === "failed"), "the failed report");
  assert.equal(s.server.events.find((e) => e.type === "failed").unknown, true, "not a 'book it manually' alert");
  assert.equal(s.booked().length, 0);
});

test("server down when a stopped tab can't confirm: 'check your reservations' kept, target held, sent later", async (ctx) => {
  const s = setup(); ctx.after(s.close);
  const t = await clicked(s);
  await s.stop(t);
  s.server.down = true;
  t.window.history.pushState({}, "", "/somewhere-else");
  await until(() => (s.world.store.owed || []).length === 1, "the unknown outcome to be stored");
  await s.world.send({ op: "start", origin: ORIGIN }, 2);
  assert.deepEqual(await s.planTargets(2), ["u"], "it may be booked: the extension holds the target");
  s.server.down = false;
  await s.planTargets(2);
  await flush();
  const failed = s.server.events.filter((e) => e.type === "failed");
  assert.equal(failed.length, 1);
  assert.equal(failed[0].unknown, true);
  assert.deepEqual(s.world.store.owed, []);
});

test("bot moved to another tab just before the click (not told yet): Complete is not clicked", async (ctx) => {
  const s = setup(); ctx.after(s.close);
  const send = s.world.send;
  let moved = false;
  s.world.send = async (m, tab) => {  // Start in tab 2 lands just before the "clicked" save
    if (!moved && m.op === "save" && m.st.pending && m.st.pending.clicked) {
      moved = true;
      await send({ op: "start", origin: ORIGIN }, 2);
    }
    return send(m, tab);
  };
  const t = s.open();
  await until(() => moved, "the save before the click");
  await sleep(300);
  assert.equal(t.clicks, 0);
});

test("owed event the server rejects (400): a 'failed' is dropped, a 'booked' kept; neither blocks the rest", async (ctx) => {
  const s = setup(); ctx.after(s.close);
  const unknown = { type: "failed", unknown: true, late: true, target: "t", slot: "2099-01-02T19:30", message: "x" };
  const booked = { type: "booked", late: true, target: "u", slot: "2099-01-02T20:00" };
  const badBooked = { type: "booked", late: true, target: "v", slot: "2099-01-02T21:00" };
  s.world.store.owed = [badBooked, unknown, booked];
  s.server.reject = (ev) => ev.type === "failed" || ev.target === "v";
  assert.deepEqual(await s.planTargets(2), ["t", "u"], "the poison 'failed' no longer holds t; u is delivered");
  assert.deepEqual(s.booked().map((e) => e.target), ["u"]);
  assert.deepEqual(s.world.store.owed, [badBooked], "a rejected 'booked' is never dropped");
  s.server.reject = null;
  await s.planTargets(2);
  assert.deepEqual(s.booked().map((e) => e.target), ["u", "v"]);
  assert.deepEqual(s.world.store.owed, []);
});

const unknowns = (s) => s.server.events.filter((e) => e.type === "failed" && e.unknown);

test("server down, bot stays stopped: the alarm delivers the booking", async (ctx) => {
  const s = setup(); ctx.after(s.close);
  const t = await clicked(s);
  await s.stop(t);
  s.server.down = true;
  t.confirm();
  await until(() => (s.world.store.owed || []).length === 1, "the booking to be stored");
  s.server.down = false;
  await s.world.alarm();
  assert.equal(s.booked().length, 1);
  assert.deepEqual(s.world.store.owed, []);
});

for (const [what, lose] of [
  ["tab closed", (w) => w.closeTab(1)],
  ["browser restarted", async (w) => { for (const f of w.listeners.startup) f(); await flush(); }],
]) {
  test(`${what} before the confirmation: 'check your reservations', target held, tab id forgotten`, async (ctx) => {
    const s = setup(); ctx.after(s.close);
    const t = await clicked(s);
    await s.stop(t);
    t.window.close();
    await lose(s.world);
    await until(() => unknowns(s).length === 1, "the unknown-outcome report");
    assert.equal((await s.world.send({ op: "load" }, 1)).pending, undefined);
    assert.deepEqual(await s.planTargets(2), ["u"]);
  });
}

test("no outcome within the hour: reported as unknown before the target is watched again", async (ctx) => {
  const s = setup(); ctx.after(s.close);
  const t = await clicked(s);
  await s.stop(t);
  t.window.close();
  s.world.store.inflight[0].at -= 2 * 60 * 60 * 1000;
  await s.world.alarm();
  assert.equal(unknowns(s).length, 1);
  assert.deepEqual(await s.planTargets(2), ["t", "u"]);
});

test("a reloaded bot tab's next rounds keep the clicked target held", async (ctx) => {
  const s = setup(); ctx.after(s.close);
  const t = await clicked(s);
  t.window.close();
  const { st } = await s.world.send({ op: "start", origin: ORIGIN }, 1);  // fresh rotation, as stale recovery does
  for (let round = 0; round < 2; round++) {
    assert.deepEqual(await s.planTargets(1), ["u"]);
    await s.world.send({ op: "save", st }, 1);
  }
});

test("Chrome replacing the tab keeps the click with it", async (ctx) => {
  const s = setup(); ctx.after(s.close);
  const t = await clicked(s);
  await s.stop(t);
  for (const f of s.world.listeners.replaced) f(3, 1);
  await flush();
  assert.equal((await s.world.send({ op: "load" }, 3)).pending.target, "t");
});

test("the old tab's booked save landing while Start is being handled is not overwritten", async (ctx) => {
  const s = setup(); ctx.after(s.close);
  const { st } = await s.world.send({ op: "load" }, 1);
  await s.world.send({ op: "save", st: { ...st, pending: { ...st.pending, clicked: true } } }, 1);
  const booked = { type: "booked", target: "t", slot: "2099-01-02T19:30" };
  const start = s.world.send({ op: "start", origin: ORIGIN }, 2);
  const save = s.world.send({ op: "save", st: { ...st, pending: null, unsent: [booked] } }, 1);
  const [started, saved] = await Promise.all([start, save]);
  // Either the new rotation carries the event, or the old tab was refused (and will "settle" it).
  if (saved.bot) assert.deepEqual(started.st.unsent, [booked]);
});

test("a confirmation arriving while /plan is in flight still keeps the target out of that plan", async (ctx) => {
  const s = setup(); ctx.after(s.close);
  const t = await clicked(s);
  await s.stop(t);
  await s.world.send({ op: "start", origin: ORIGIN }, 2);
  s.onPlan = async () => { s.onPlan = null; t.confirm(); await until(() => s.booked().length, "booked"); await flush(); };
  assert.deepEqual(await s.planTargets(2), ["u"]);
});

// An unclear result is not a failed booking: it may still have gone through.
test("unclear result after Start elsewhere: the target stays held for the rest of the hour", async (ctx) => {
  const s = setup(); ctx.after(s.close);
  const t = await clicked(s);
  await s.startElsewhere(t);
  t.window.history.pushState({}, "", "/somewhere-else");
  await until(() => unknowns(s).length === 1, "the unknown-outcome report");
  assert.deepEqual(await s.planTargets(2), ["u"], "don't book it again while the user is checking");
  s.world.store.inflight[0].at -= 2 * 60 * 60 * 1000;
  assert.deepEqual(await s.planTargets(2), ["t", "u"]);
  assert.equal(unknowns(s).length, 1, "alerted once");
});

test("unclear result while the server is down: kept and delivered later", async (ctx) => {
  const s = setup(); ctx.after(s.close);
  const t = await clicked(s);
  await s.stop(t);
  s.server.down = true;
  t.window.history.pushState({}, "", "/somewhere-else");
  await until(() => (s.world.store.owed || []).length === 1, "the report to be stored");
  s.server.down = false;
  await s.world.alarm();
  assert.equal(unknowns(s).length, 1);
  assert.deepEqual(s.world.store.owed, []);
});

// The same, in a tab that is still the bot: unclear is never "Book it manually" (that releases the target,
// and the next round books it again).
async function assertHeld(s) {
  await until(() => unknowns(s).length >= 1, "the unknown-outcome report");
  await sleep(200);
  assert.equal(unknowns(s).length, 1, "alerted once");
  assert.equal(s.server.events.filter((e) => e.type === "failed" && !e.unknown).length, 0, "no 'book it manually'");
  assert.equal(s.booked().length, 0);
  assert.deepEqual(await s.planTargets(1), ["u"], "target held");
}

for (const [what, after, path] of [
  ["an unrecognised page", (t) => t.window.history.pushState({}, "", "/somewhere-else"), "somewhere-else"],
  ["a sign-in page", (t) => t.window.history.pushState({}, "", "/authenticate/login"), "sign in"],
  ["no change until the timeout", () => {}, "still on form"],
]) {
  test(`running tab, click ends on ${what}: 'check your reservations', target held`, async (ctx) => {
    const s = setup(); ctx.after(s.close);
    const t = await clicked(s);
    after(t);
    await assertHeld(s);
    assert.match(unknowns(s)[0].message, new RegExp(path));
    assert.equal(t.clicks, 1);
  });
}

for (const [what, url, prepare] of [
  ["a broken page", `${ORIGIN}/booking/error`, (w) => { w.document.body.innerHTML = "<h1>Access Denied</h1>"; }],
  ["the busy page", "https://cdn.otstatic.com/busy.html", (w) => { w.document.body.innerHTML = "<h1>We're busy</h1>"; }],
  ["the booking form again", DETAILS, () => {}],
]) {
  test(`running tab, click followed by a page load of ${what}: 'check your reservations', target held`, async (ctx) => {
    const s = setup(); ctx.after(s.close);
    const t = await clicked(s);
    t.window.close();
    const next = s.open("booking-details.html", url, prepare);
    await assertHeld(s);
    assert.equal(next.clicks, 0);
  });
}

test("running tab, unclear result: the current round skips the target's other dates too", async (ctx) => {
  const s = setup(); ctx.after(s.close);
  const { checks } = s.world.store.bot.st.plan;
  checks.push({ ...checks[0], date: "2099-01-03" });
  const t = await clicked(s);
  t.window.history.pushState({}, "", "/somewhere-else");
  await assertHeld(s);
  assert.deepEqual(s.world.store.bot.st.plan.checks.map((c) => c.target), ["t", "u"]);
});

test("running tab, unclear result while the server is down: target held, delivered later", async (ctx) => {
  const s = setup(); ctx.after(s.close);
  const t = await clicked(s);
  s.server.down = true;
  t.window.history.pushState({}, "", "/somewhere-else");
  await until(() => (s.world.store.owed || []).length === 1, "the report to be stored");
  assert.deepEqual(await s.planTargets(1), ["u"]);
  s.server.down = false;
  await s.world.alarm();
  await assertHeld(s);
});

test("failure before the click is still 'book it manually' and holds nothing", async (ctx) => {
  const s = setup(); ctx.after(s.close);
  const t = s.open("booking-details.html", DETAILS, (w) =>
    w.document.querySelector("[data-test='complete-reservation-button']").remove());
  await until(() => s.server.events.some((e) => e.type === "failed"), "the failed report");
  assert.equal(unknowns(s).length, 0);
  assert.equal(t.clicks, 0);
  assert.deepEqual(await s.planTargets(1), ["t", "u"]);
});

test("a second unclear click on the same slot is reported as a different click", async (ctx) => {
  const s = setup(); ctx.after(s.close);
  const plan = structuredClone(s.world.store.bot.st.plan);
  const first = await clicked(s);
  first.window.history.pushState({}, "", "/somewhere-else");
  await until(() => unknowns(s).length === 1, "the first report");
  first.window.close();
  s.world.store.inflight[0].at -= 2 * 60 * 60 * 1000;  // the hold has run out
  const { st } = await s.world.send({ op: "start", origin: ORIGIN }, 1);
  const pending = { target: "t", slot: unknowns(s)[0].slot, href: DETAILS, clicked: false, restaurants: ["Some Restaurant"] };
  await s.world.send({ op: "save", st: { ...st, plan, idx: 0, pending } }, 1);
  const second = s.open();
  await until(() => second.clicks === 1, "the second click");
  second.window.history.pushState({}, "", "/somewhere-else");
  await until(() => unknowns(s).length === 2, "the second report");
  const [a, b] = unknowns(s);
  assert.equal(a.slot, b.slot);
  assert.ok(Number.isInteger(a.clicked_at) && Number.isInteger(b.clicked_at));
  assert.notEqual(a.clicked_at, b.clicked_at);
});

test("one click reported twice (the page reloaded before it saved) carries the same click time", async (ctx) => {
  const s = setup(); ctx.after(s.close);
  const t = await clicked(s);
  const before = structuredClone(s.world.store.bot.st);
  t.window.history.pushState({}, "", "/somewhere-else");
  await until(() => unknowns(s).length === 1, "the first report");
  await flush();
  t.window.close();
  await s.world.send({ op: "save", st: before }, 1);  // as if the cleared booking was never saved
  s.open();  // the form again, with the click recorded
  await until(() => unknowns(s).length === 2, "the repeated report");
  const [a, b] = unknowns(s);
  assert.ok(Number.isInteger(a.clicked_at));
  assert.equal(a.clicked_at, b.clicked_at);
});

test("a closed tab's report carries the click time", async (ctx) => {
  const s = setup(); ctx.after(s.close);
  const t = await clicked(s);
  t.window.close();
  await s.world.closeTab(1);
  await until(() => unknowns(s).length === 1, "the report");
  assert.ok(Number.isInteger(unknowns(s)[0].clicked_at));
});

// ---------------------------------------------------------------- a total that renders while the click is recorded
// The total is on the page by the time background.js answers the "save" that records the click.
function lateTotal(s, t) {
  const send = t.window.chrome.runtime.sendMessage;
  let seen = false;
  t.window.chrome.runtime.sendMessage = async (m) => {
    const recording = !seen && m.op === "save" && m.st.pending && m.st.pending.clicked;
    const r = await send(m);
    if (recording) {
      seen = true;
      assert.deepEqual(s.world.store.inflight.map((e) => e.pending.target), ["t"], "the click was recorded");
      t.window.document.body.insertAdjacentHTML("beforeend", "<p>Total due today: $85.00</p>");
    }
    return r;
  };
}

test("a total that shows while the click is recorded: not clicked, 'book it manually', the target isn't held", async (ctx) => {
  const s = setup(); ctx.after(s.close);
  const t = s.open();
  lateTotal(s, t);
  const failed = () => s.server.events.filter((e) => e.type === "failed");
  await until(() => failed().length, "the failed report");
  await sleep(100);
  assert.equal(t.clicks, 0);
  assert.equal(failed().length, 1);
  assert.match(failed()[0].message, /may charge you now.*85/);
  assert.ok(!failed()[0].unknown, "never clicked: not 'check your reservations'");
  assert.equal(failed()[0].href, `${DETAILS}?x=1`);
  assert.deepEqual(s.world.store.inflight, []);
  assert.deepEqual(await s.planTargets(1), ["t", "u"]);
});

test("the same with Stop as the click is taken back: not clicked, nothing held, no 'check your reservations'", async (ctx) => {
  const s = setup(); ctx.after(s.close);
  const t = s.open();
  lateTotal(s, t);
  const send = t.window.chrome.runtime.sendMessage;
  let undone = false;
  t.window.chrome.runtime.sendMessage = async (m) => {
    if (m.op === "unclick") { await s.stop(t); undone = true; }
    return send(m);
  };
  await until(() => undone, "the click to be taken back");
  await sleep(100);
  assert.equal(t.clicks, 0);
  assert.deepEqual(s.world.store.inflight, []);
  assert.deepEqual(s.server.events.filter((e) => e.type === "failed"), []);
});

test("a 'booked' still waiting to reach the server keeps its target out of the round", async (ctx) => {
  const s = setup(); ctx.after(s.close);
  const st = s.world.store.bot.st;
  delete st.pending;
  st.unsent = [{ type: "booked", target: "t", slot: "2099-01-02T19:30", href: `${DETAILS}?x=1` }];
  s.server.down = true;  // takes no events, but answers /plan with "t" still in it
  const page = s.open("signed-in.html", `${ORIGIN}/?tablewatch=resume`);
  await until(() => page.navigations.length, "the first restaurant of the round");
  assert.equal(page.navigations[0], `${ORIGIN}/r/u`);
});

test("an unverified booking reaches the server marked so, and the bar says to check", async (ctx) => {
  const s = setup(); ctx.after(s.close);
  const t = await clicked(s);
  t.window.history.pushState({}, "", "/r/some-restaurant");
  t.window.document.body.insertAdjacentHTML("beforeend", "<p>Reservation confirmed quickly and we were seated.</p>");
  await until(() => s.booked().length, "the booked report");
  assert.equal(s.booked()[0].unverified, true);
  await until(() => /check your reservations/.test(t.window.document.querySelector("#tablewatch-bar span").textContent), "the warning");
});
