// OpenTable booking path (/booking/details, /booking/seating-options) against synthetic fixtures.
// The Complete button here is a plain <button>; every test asserts what happened to it. Nothing is
// ever booked: matching pages run in "rehearse" mode, and the one "book" test is a mismatch that must stop.
const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./load.js");

const DETAILS = "https://www.opentable.com/booking/details";
const SEATING = "https://www.opentable.com/booking/seating-options";

// Minimal stand-in for the bot object content.js passes to the adapter; records every outcome.
function fakeBot(window, { mode = "rehearse", restaurants = ["Some Restaurant"], seating } = {}) {
  const bot = {
    mode, active: true, check: seating ? { seating } : {}, outcome: null, events: [],
    pending: { target: "t", slot: "2026-12-20T19:30", href: null, restaurants },
    ui() {}, async save() {}, async go() {}, brokenPage: () => null, handleBroken() {},
    async event(e) { bot.events.push(e); },
    failed: async (m) => { bot.outcome = { failed: m }; },
    skip: async () => { bot.outcome = { skipped: true }; },
    rehearsed: async () => { bot.outcome = { rehearsed: true }; },
    booked: async () => { bot.outcome = { booked: true }; },
    route: async () => { bot.outcome = { routed: window.location.pathname }; },
  };
  return bot;
}

// Count clicks on the final button; capture phase so nothing can hide it.
function watchComplete(window) {
  const btn = window.document.querySelector("[data-test='complete-reservation-button']");
  const w = { clicks: 0 };
  btn.addEventListener("click", () => { w.clicks++; }, true);
  return w;
}

function booking(restaurants, heading, mode) {
  const { site, window } = load("booking-details.html", DETAILS);
  if (heading) window.document.getElementById("name").textContent = heading;
  const complete = watchComplete(window);
  const bot = fakeBot(window, { restaurants, mode });
  return { site, window, bot, complete, run: () => site.routeBooking(bot) };
}

const warned = (bot) => bot.events.filter((e) => e.type === "warn");

// ---------------------------------------------------------------- bookingPageMatches (via routeBooking)
test("booking page naming the watched restaurant proceeds (rehearse stops before Complete)", async () => {
  const t = booking(["Some Restaurant"]);
  await t.run();
  assert.deepEqual(t.bot.outcome, { rehearsed: true });
  assert.equal(warned(t.bot).length, 0);
  assert.equal(t.complete.clicks, 0);
});

test("booking page for a different restaurant is skipped with a WRONG RESTAURANT warning, even in book mode", async () => {
  const t = booking(["Some Restaurant"], "Totally Other Place", "book");
  await t.run();
  assert.deepEqual(t.bot.outcome, { skipped: true });
  assert.match(warned(t.bot)[0].message, /WRONG RESTAURANT/);
  assert.equal(t.complete.clicks, 0);
});

test("city suffix: heading 'Some Restaurant Toronto' matches when the slug-with-city is a candidate", async () => {
  const t = booking(["Some Restaurant", "Some Restaurant Toronto"], "Some Restaurant Toronto");
  await t.run();
  assert.deepEqual(t.bot.outcome, { rehearsed: true });
});

test("city suffix: names derived from a restaurant page title '... - Toronto, ON | OpenTable' match the plain heading", async () => {
  const names = Array.from(load("restaurant-open.html").site.restaurantNames());
  const t = booking(names);
  await t.run();
  assert.deepEqual(t.bot.outcome, { rehearsed: true });
  // ...and the city-suffixed heading too, via the slug candidate
  const t2 = booking(names, "Some Restaurant Toronto");
  await t2.run();
  assert.deepEqual(t2.bot.outcome, { rehearsed: true });
});

test("partial-name look-alikes are rejected (nameMatches is whole-name equality)", async () => {
  for (const heading of ["Some Restaurant Nova", "Some", "Some Restaurants", "Restaurant", "Casa Some Restaurant"]) {
    const t = booking(["Some Restaurant"], heading);
    await t.run();
    assert.deepEqual(t.bot.outcome, { skipped: true }, heading);
    assert.equal(t.complete.clicks, 0, heading);
  }
  const { window } = load("booking-details.html", DETAILS);
  assert.equal(window.TW.nameMatches("Barolo", "Bar"), false);
  assert.equal(window.TW.nameMatches("The Some Restaurant", "Some Restaurant"), true);  // leading 'the' ignored
});

test("no candidate names -> can't verify -> not booked", async () => {
  for (const names of [[], null]) {
    const t = booking(names, null, "book");
    await t.run();
    assert.deepEqual(t.bot.outcome, { skipped: true });
    assert.equal(t.complete.clicks, 0);
  }
});

test("boilerplate headings ('You're almost done!', 'Reservation details') never count as the restaurant name", async () => {
  const t = booking(["You're almost done"], "Some Restaurant");
  t.window.document.querySelector("h2").remove();  // only boilerplate headings remain
  await t.run();
  assert.deepEqual(t.bot.outcome, { skipped: true });
});

// ---------------------------------------------------------------- checkboxes
const ticked = (window, id) => window.document.getElementById(id).checked;

test("required terms/consent checkboxes get ticked; unrelated and marketing ones don't; Complete never clicked", async () => {
  const t = booking(["Some Restaurant"]);
  await t.run();
  assert.equal(ticked(t.window, "terms"), true);
  assert.equal(ticked(t.window, "marketing"), false);
  assert.equal(ticked(t.window, "remember"), false);
  assert.equal(ticked(t.window, "optin-agree"), false, "agree + marketing wording is an opt-in, left alone");
  assert.equal(t.complete.clicks, 0);
  const ev = t.bot.events.find((e) => e.type === "booking_page");
  const labels = ev.agreed.map((a) => a.label);
  assert.ok(labels.some((l) => /restaurant's terms/.test(l)));
  assert.ok(labels.some((l) => /cancellation policy/.test(l)));
  assert.ok(!labels.some((l) => /Remember|Sign me up|marketing/.test(l)), JSON.stringify(labels));
});

test("an already-ticked checkbox is left untouched (no click)", async () => {
  const t = booking(["Some Restaurant"]);
  let clicks = 0;
  t.window.document.getElementById("policy").addEventListener("click", () => clicks++, true);
  await t.run();
  assert.equal(clicks, 0);
  assert.equal(ticked(t.window, "policy"), true);
});

test("custom role=checkbox widgets that toggle aria-checked get ticked", async () => {
  const t = booking(["Some Restaurant"]);
  const el = t.window.document.createElement("div");
  el.setAttribute("role", "checkbox"); el.setAttribute("aria-checked", "false");
  el.setAttribute("aria-label", "I acknowledge the dress code policy");
  t.window.document.querySelector("form").append(el);
  el.addEventListener("click", () => el.setAttribute("aria-checked", "true"));
  await t.run();
  assert.equal(el.getAttribute("aria-checked"), "true");
  assert.deepEqual(t.bot.outcome, { rehearsed: true });
  assert.equal(t.complete.clicks, 0);
});

test("a required box that won't tick fails the booking before the wrong-restaurant check and Complete", async () => {
  const t = booking(["Some Restaurant"], null, "book");
  t.window.document.getElementById("terms").addEventListener("click", (e) => e.preventDefault());
  await t.run();
  assert.match(t.bot.outcome.failed, /couldn't tick required checkbox/);
  assert.equal(t.complete.clicks, 0);
});

test("the page loads with the Complete button disabled: it is reported, never clicked", async () => {
  const t = booking(["Some Restaurant"]);
  t.window.document.querySelector("[data-test='complete-reservation-button']").disabled = true;
  await t.run();
  const ev = t.bot.events.find((e) => e.type === "booking_page");
  assert.equal(ev.button_disabled, true);
  assert.equal(t.complete.clicks, 0);
});

test("on the booking form path, mode rehearse never reaches the click (even with all boxes ticked)", async () => {
  const t = booking(["Some Restaurant"], null, "rehearse");
  await t.run();
  assert.equal(t.bot.pending.clicked, undefined);
  assert.equal(t.complete.clicks, 0);
});

// ---------------------------------------------------------------- seating
function seatingPage(seating) {
  const { site, window } = load("seating-options.html", SEATING);
  const clicked = [];
  for (const b of window.document.querySelectorAll("button")) {
    b.addEventListener("click", () => {
      clicked.push(b.id);
      // OpenTable's client-side routing: the URL changes a moment after the click
      setTimeout(() => window.history.pushState({}, "", "/booking/details"), 50);
    });
  }
  const bot = fakeBot(window, { seating });
  return { site, window, bot, clicked, run: () => site.routeBooking(bot) };
}
const seatEvent = (bot) => bot.events.find((e) => e.type === "seating");

test("seating: default wants 'standard' and clicks only that Select, then routes on", async () => {
  const t = seatingPage();
  await t.run();
  assert.deepEqual(t.clicked, ["standard"]);
  assert.equal(seatEvent(t.bot).picked, "Standard");
  assert.deepEqual(Array.from(seatEvent(t.bot).options), ["High Top", "Standard", "Bar"], "disabled option not offered");
  assert.equal(t.bot.pending.seated, true);
  assert.deepEqual(t.bot.outcome, { routed: "/booking/details" });
});

test("seating: preference order is honoured ('bar' before 'standard')", async () => {
  const t = seatingPage(["bar", "standard"]);
  await t.run();
  assert.deepEqual(t.clicked, ["bar"]);
});

test("seating: 'any' takes the first enabled option", async () => {
  const t = seatingPage(["any"]);
  await t.run();
  assert.deepEqual(t.clicked, ["hightop"]);
});

test("seating: nothing acceptable -> fails without clicking any Select", async () => {
  const t = seatingPage(["outdoor"]);
  await t.run();
  assert.deepEqual(t.clicked, []);
  assert.match(t.bot.outcome.failed, /no acceptable seating \(offered: High Top, Standard, Bar\)/);
});

test("seating: a disabled option is never picked, even if wanted", async () => {
  const t = seatingPage(["patio"]);
  await t.run();
  assert.deepEqual(t.clicked, []);
  assert.ok(t.bot.outcome.failed);
});

test("seating: coming back to the seating page after choosing fails instead of choosing again", async () => {
  const t = seatingPage();
  t.bot.pending.seated = true;
  await t.run();
  assert.deepEqual(t.clicked, []);
  assert.match(t.bot.outcome.failed, /back on seating options/);
});

test("routeBooking: unknown path fails; already-clicked form never completes twice", async () => {
  const { site, window } = load("booking-details.html", "https://www.opentable.com/booking/other");
  const bot = fakeBot(window);
  await site.routeBooking(bot);
  assert.match(bot.outcome.failed, /unexpected redirect/);

  const t = booking(["Some Restaurant"]);
  t.bot.pending.clicked = true;
  await t.run();
  assert.match(t.bot.outcome.failed, /still on booking form after submitting/);
  assert.equal(t.complete.clicks, 0);
});

// ---------------------------------------------------------------- prepaid / deposit guard
function withLine(t, text) {
  const el = t.window.document.createElement("p");
  el.textContent = text;
  t.window.document.body.appendChild(el);
}

test("a prepaid/deposit line stops book mode before Complete, and says what it would charge", async () => {
  for (const line of ["Total due today: $85.00", "A $50 per person deposit is charged at time of booking",
                      "This experience is non-refundable, $40 per person", "Tickets are prepaid",
                      "Please buy tickets to reserve", "$50 per person is required to reserve", "Payment is due now"]) {
    const t = booking(["Some Restaurant"], null, "book");
    withLine(t, line);
    await t.run();
    assert.match(t.bot.outcome.failed, /may charge you now/, line);
    assert.equal(t.complete.clicks, 0, line);
    assert.ok(t.bot.events.find((e) => e.type === "booking_page").charge, line);
  }
});

test("reassurance / ordinary policy wording does not block book mode", async () => {
  for (const line of ["Your card will not be charged today", "You will not be charged today; no payment due now",
                      "Cancellation policy: no deposit required", "Gift cards and tickets available",
                      "Cancellations are non-refundable within 24h", "Payment now accepted: Visa",
                      "You won't be charged today.", "A cancellation fee of $25 per person applies if you cancel.",
                      "$25 no-show fee"]) {
    const t = booking(["Some Restaurant"], null, "book");
    withLine(t, line);
    t.window.document.querySelector("[data-test='complete-reservation-button']").addEventListener("click", (e) => e.preventDefault());
    await t.run();
    assert.equal(t.bot.events.find((e) => e.type === "booking_page").charge, null, line);
    assert.equal(t.complete.clicks, 1, line);
  }
});

test("charge words in the footer / nav / header are ignored", async () => {
  const t = booking(["Some Restaurant"], null, "book");
  for (const tag of ["footer", "nav", "header"]) {
    const el = t.window.document.createElement(tag);
    el.innerHTML = "<p>Tickets are prepaid. Deposit required.</p>";
    t.window.document.body.appendChild(el);
  }
  t.window.document.querySelector("[data-test='complete-reservation-button']").addEventListener("click", (e) => e.preventDefault());
  await t.run();
  assert.equal(t.bot.events.find((e) => e.type === "booking_page").charge, null);
  assert.equal(t.complete.clicks, 1);
});

test("a long policy paragraph is checked per sentence", async () => {
  const t = booking(["Some Restaurant"], null, "book");
  withLine(t, "Welcome to our dining room. ".repeat(20) + "A $50 per person deposit is charged at time of booking.");
  await t.run();
  assert.match(t.bot.outcome.failed, /may charge you now/);
  assert.equal(t.complete.clicks, 0);
});

test("rehearse still completes on a prepaid page, reporting the charge notice", async () => {
  const t = booking(["Some Restaurant"], null, "rehearse");
  withLine(t, "Total due today: $85.00");
  await t.run();
  assert.deepEqual(t.bot.outcome, { rehearsed: true });
  assert.match(t.bot.events.find((e) => e.type === "booking_page").charge, /due today/);
});

test("an ordinary booking page has no charge notice and book mode presses Complete", async () => {
  const t = booking(["Some Restaurant"], null, "book");
  t.window.document.querySelector("[data-test='complete-reservation-button']").addEventListener("click", (e) => e.preventDefault());
  await t.run();
  assert.equal(t.bot.events.find((e) => e.type === "booking_page").charge, null);
  assert.equal(t.complete.clicks, 1);
});
