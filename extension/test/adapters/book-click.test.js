// OpenTable's real click path in "book" mode: Complete is clicked exactly once, only after the
// guards pass, and what follows (confirmation / sign-in / nothing) is classified correctly.
// Synthetic fixtures only; the "Complete" button is a plain <button> in a jsdom page. Nothing real is
// contacted or booked.
const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./load.js");

const DETAILS = "https://www.opentable.com/booking/details";
const COMPLETE = "[data-test='complete-reservation-button']";

function fakeBot(window, { mode = "book", active = true, restaurants = ["Some Restaurant"], pending = {} } = {}) {
  const bot = {
    mode, active, check: {}, outcome: null, events: [], saves: [],
    pending: { target: "t", slot: "2026-12-20T19:30", href: "https://www.opentable.com/booking/details?x=1", restaurants, ...pending },
    ui() {}, async go() {}, brokenPage: () => null, handleBroken() {},
    async save() { bot.saves.push({ clicked: bot.pending.clicked, completeClicks: bot.completeClicks }); },
    async event(e) { bot.events.push(e); },
    async confirming() { bot.pending.clicked = true; await bot.save(); return bot.active; },
    failed: async (m) => { bot.outcome = { failed: m }; },
    skip: async () => { bot.outcome = { skipped: true }; },
    rehearsed: async () => { bot.outcome = { rehearsed: true }; },
    booked: async (href) => { bot.outcome = { booked: href }; },
    route: async () => { bot.outcome = { routed: window.location.pathname }; },
    completeClicks: 0,
  };
  return bot;
}

// Load the booking form. Waits are capped so "nothing happens" cases don't take 25 s per test.
function setup(opts = {}, url = DETAILS) {
  const { site, window } = load("booking-details.html", url);
  const realWait = window.TW.waitFor;
  window.TW.waitFor = (fn, ms) => realWait(fn, Math.min(ms, 1200));
  window.TW.sleep = (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 10)));
  const bot = fakeBot(window, opts);
  const btn = window.document.querySelector(COMPLETE);
  btn.addEventListener("click", () => { bot.completeClicks++; }, true);
  return { site, window, bot, btn, run: () => site.routeBooking(bot) };
}

test("book mode, matching restaurant: clicks Complete exactly once and reports booked on in-page confirmation", async () => {
  const t = setup();
  t.btn.addEventListener("click", () => {
    t.window.document.body.innerHTML = "<h1>Reservation confirmed</h1>";
  });
  await t.run();
  assert.equal(t.bot.completeClicks, 1);
  assert.deepEqual(t.bot.outcome, { booked: DETAILS });
  assert.equal(t.bot.pending.clicked, true);
});

test("the 'clicked' flag is persisted before the click, never after (no double booking after a reload)", async () => {
  const t = setup();
  t.btn.addEventListener("click", () => { t.window.history.pushState({}, "", "/booking/view/123"); });
  await t.run();
  const beforeClick = t.bot.saves.filter((s) => s.completeClicks === 0 && s.clicked === true);
  assert.equal(beforeClick.length, 1, JSON.stringify(t.bot.saves));
  assert.equal(t.bot.completeClicks, 1);
  assert.equal(t.bot.outcome.booked.includes("/booking/view/123"), true);
});

test("confirmation by URL change (/booking/confirmation...) counts as booked", async () => {
  const t = setup();
  t.btn.addEventListener("click", () => { t.window.history.pushState({}, "", "/booking/confirmation?rid=1"); });
  await t.run();
  assert.match(t.bot.outcome.booked, /\/booking\/confirmation/);
});

test("click that lands on a sign-in page fails with the 'sign in again' message, not booked", async () => {
  const t = setup();
  t.btn.addEventListener("click", () => { t.window.history.pushState({}, "", "/authenticate/login"); });
  await t.run();
  assert.equal(t.bot.completeClicks, 1);
  assert.match(t.bot.outcome.failed, /sign in/i);
  assert.match(t.bot.outcome.failed, /NOT booked/);
});

test("click that lands on an unrecognised page fails as 'unclear result', not booked", async () => {
  const t = setup();
  t.btn.addEventListener("click", () => { t.window.history.pushState({}, "", "/somewhere-else"); });
  await t.run();
  assert.match(t.bot.outcome.failed, /unclear result \(landed on \/somewhere-else\)/);
});

test("click that changes nothing fails ('still on form') and does not click again", async () => {
  const t = setup();
  await t.run();
  assert.equal(t.bot.completeClicks, 1);
  assert.match(t.bot.outcome.failed, /still on form/);
});

test("a disabled Complete button: no click event reaches the page (jsdom drops it), fails, nothing booked. NOTE the adapter itself does not check .disabled and persists clicked=true", async () => {
  const t = setup();
  t.btn.disabled = true;
  await t.run();
  assert.equal(t.bot.completeClicks, 0);
  assert.match(t.bot.outcome.failed, /still on form/);
  assert.equal(t.bot.events.find((e) => e.type === "booking_page").button_disabled, true);
});

test("bot stopped / moved to another tab while the form loaded: no click", async () => {
  const t = setup({ active: false });
  await t.run();
  assert.equal(t.bot.completeClicks, 0);
  assert.equal(t.bot.outcome, null);
  assert.notEqual(t.bot.pending.clicked, true);
});

test("wrong restaurant in book mode: no click, skipped, 'clicked' never set", async () => {
  const t = setup({ restaurants: ["Another Place"] });
  await t.run();
  assert.equal(t.bot.completeClicks, 0);
  assert.deepEqual(t.bot.outcome, { skipped: true });
  assert.notEqual(t.bot.pending.clicked, true);
});

test("required checkbox that won't tick: no click in book mode", async () => {
  const t = setup();
  t.window.document.getElementById("terms").addEventListener("click", (e) => e.preventDefault());
  await t.run();
  assert.equal(t.bot.completeClicks, 0);
  assert.match(t.bot.outcome.failed, /couldn't tick required checkbox/);
});

test("Complete button missing: fails without clicking anything else", async () => {
  const t = setup();
  t.btn.remove();
  const clicked = [];
  t.window.document.addEventListener("click", (e) => clicked.push(e.target.id || e.target.tagName), true);
  await t.run();
  assert.match(t.bot.outcome.failed, /Complete button missing/);
  assert.equal(t.bot.completeClicks, 0);
  assert.deepEqual(clicked, []);
});

test("Complete found by its text when the data-test attribute is gone", async () => {
  const t = setup();
  t.btn.removeAttribute("data-test");
  t.btn.addEventListener("click", () => { t.window.history.pushState({}, "", "/booking/view/9"); });
  await t.run();
  assert.equal(t.bot.completeClicks, 1);
  assert.ok(t.bot.outcome.booked);
});

test("card form present is reported to the server (needs_card) before the click", async () => {
  const t = setup();
  const f = t.window.document.createElement("iframe");
  f.setAttribute("title", "Credit card number");
  t.window.document.querySelector("form").append(f);
  await t.run();
  assert.equal(t.bot.events.find((e) => e.type === "booking_page").needs_card, true);
});

test("after a full page load following the click: confirmation -> booked; sign-in -> failed; else unclear", async () => {
  // the content script is re-run on the new page and routes with pending.clicked already set
  let t = setup({ pending: { clicked: true } }, "https://www.opentable.com/booking/view/55");
  await t.run();
  assert.equal(t.bot.completeClicks, 0);
  assert.equal(t.bot.outcome.booked, "https://www.opentable.com/booking/view/55");

  t = setup({ pending: { clicked: true } }, "https://www.opentable.com/authenticate/start");
  await t.run();
  assert.match(t.bot.outcome.failed, /sign in/i);

  t = setup({ pending: { clicked: true } }, "https://www.opentable.com/something");
  await t.run();
  assert.match(t.bot.outcome.failed, /unclear result/);
  assert.equal(t.bot.completeClicks, 0);
});

test("already clicked and still on the form: refuses to click again", async () => {
  const t = setup({ pending: { clicked: true } });
  await t.run();
  assert.equal(t.bot.completeClicks, 0);
  assert.match(t.bot.outcome.failed, /still on booking form after submitting/);
});

test("opt-in/marketing boxes stay unticked in book mode; terms are ticked before Complete is clicked", async () => {
  const t = setup();
  const state = {};
  t.btn.addEventListener("click", () => {
    const d = t.window.document;
    state.terms = d.getElementById("terms").checked;
    state.marketing = d.getElementById("marketing").checked;
    state.optin = d.getElementById("optin-agree").checked;
    t.window.history.pushState({}, "", "/booking/view/1");
  });
  await t.run();
  assert.deepEqual(state, { terms: true, marketing: false, optin: false });
});

test("if persisting the 'clicked' flag fails, Complete is not clicked", async () => {
  const t = setup();
  t.bot.save = async () => { if (t.bot.pending.clicked) throw new Error("storage down"); };  // the earlier un-awaited save (terms) is fine
  await assert.rejects(t.run(), /storage down/);
  assert.equal(t.bot.completeClicks, 0);
});

test("wrong restaurant also reports a WRONG RESTAURANT warn event", async () => {
  const t = setup({ restaurants: ["Another Place"] });
  await t.run();
  assert.match(t.bot.events.find((e) => e.type === "warn").message, /WRONG RESTAURANT/);
  assert.ok(t.bot.saves.every((s) => s.clicked !== true));
});

test("booking form appearing on a seating-page navigation without a URL change goes straight to completion", async () => {
  const { site, window } = load("seating-options.html", "https://www.opentable.com/booking/seating-options");
  window.TW.waitFor = ((real) => (fn, ms) => real(fn, Math.min(ms, 1500)))(window.TW.waitFor);
  window.TW.sleep = (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 10)));
  const bot = fakeBot(window);
  let completes = 0;
  for (const b of window.document.querySelectorAll("button")) {
    b.addEventListener("click", () => {
      if (b.id !== "standard") return;
      window.document.body.innerHTML = `<h2>Some Restaurant</h2><button data-test="complete-reservation-button">Complete reservation</button>`;
      window.document.querySelector(COMPLETE).addEventListener("click", () => {
        completes++;
        window.history.pushState({}, "", "/booking/view/2");
      });
    });
  }
  await site.routeBooking(bot);
  assert.equal(completes, 1);
  assert.match(bot.outcome.booked, /\/booking\/view\/2/);
});
