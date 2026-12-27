// Written from the spec, not the implementation: after Complete was clicked, a page that refuses the
// booking is never "booked", whatever confirmation words or URL it has; genuine confirmations still are.
// Synthetic jsdom pages only. Nothing real is contacted or booked.
const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./load.js");

const DETAILS = "https://www.opentable.com/booking/details";
const VIEW = "https://www.opentable.com/booking/view/1";
const OTHER = "https://www.opentable.com/booking/result";
const COMPLETE = "[data-test='complete-reservation-button']";

function setup(url = DETAILS, pending = {}) {
  const { site, window } = load("booking-details.html", url);
  const realWait = window.TW.waitFor;
  window.TW.waitFor = (fn, ms) => realWait(fn, Math.min(ms, 300));
  window.TW.sleep = (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 10)));
  const bot = {
    mode: "book", active: true, check: {}, outcome: null, completeClicks: 0,
    pending: { target: "t", slot: "2026-12-20T19:30", href: `${DETAILS}?x=1`, restaurants: ["Some Restaurant"], ...pending },
    ui() {}, async go() {}, brokenPage: () => null, handleBroken() {}, async save() {}, async event() {},
    async confirming() { bot.pending.clicked = true; return bot.active; },
    failed: async (m) => { bot.outcome = { failed: m }; },
    skip: async () => { bot.outcome = { skipped: true }; },
    rehearsed: async () => { bot.outcome = { rehearsed: true }; },
    booked: async (href) => { bot.outcome = { booked: href }; },
    route: async () => { bot.outcome = { routed: window.location.pathname }; },
  };
  const btn = window.document.querySelector(COMPLETE);
  btn.addEventListener("click", () => { bot.completeClicks++; }, true);
  return { site, window, bot, btn, run: () => site.routeBooking(bot) };
}

// One <p> per line, with the line breaks a browser's innerText would have between blocks.
function show(window, lines, { replace = false } = {}) {
  const d = window.document;
  const box = d.createElement("div");
  for (const line of [].concat(lines)) {
    const p = d.createElement("p");
    p.textContent = line;
    box.append("\n", p, "\n");
  }
  if (replace) d.body.replaceChildren(box); else d.body.prepend(box);
}

const WAYS = {
  "in-page, form replaced": async (lines) => {
    const t = setup();
    t.btn.addEventListener("click", () => show(t.window, lines, { replace: true }));
    await t.run();
    assert.equal(t.bot.completeClicks, 1);
    return t.bot.outcome;
  },
  "in-page, form still there": async (lines) => {
    const t = setup();
    t.btn.addEventListener("click", () => show(t.window, lines));
    await t.run();
    assert.equal(t.bot.completeClicks, 1);
    return t.bot.outcome;
  },
  "in-page, URL changes to /booking/view/1": async (lines) => {
    const t = setup();
    t.btn.addEventListener("click", () => {
      show(t.window, lines, { replace: true });
      t.window.history.pushState({}, "", "/booking/view/1");
    });
    await t.run();
    return t.bot.outcome;
  },
  "page load, other URL": (lines) => afterLoad(OTHER, lines),
  "page load, /booking/view/1": (lines) => afterLoad(VIEW, lines),
};
async function afterLoad(url, lines, pending = {}) {
  const t = setup(url, { clicked: true, ...pending });
  show(t.window, lines, { replace: true });
  await t.run();
  assert.equal(t.bot.completeClicks, 0);
  return t.bot.outcome;
}

const REFUSED = [
  "You already have a reservation confirmed at this time",
  "You already have a confirmed reservation at 7:30 PM.",
  "You have already booked a table at this time. Your reservation is confirmed for 7:00 PM.",
  "Sorry, your reservation could not be confirmed.",
  "Your reservation was not confirmed.",
  "Your reservation is not confirmed",
  "Your booking isn't confirmed. Please try again.",
  "Your booking isn\u2019t confirmed. Please try again.",
  "We couldn't complete your reservation. Your booking is confirmed only when you receive an email.",
  "We were unable to complete your booking.",
  "Sorry, this table is no longer available.",
  "This reservation conflicts with another reservation confirmed for the same evening.",
  ["You already have a reservation", "Reservation confirmed", "Sun, Dec 20 at 7:00 PM, 2 people"],
  ["Oops!", "You already have a reservation confirmed at this time", "Modify or cancel it to book another table."],
  ["We're sorry", "That time is no longer available", "Your booking is confirmed once you pick another time."],
  "Vous avez déjà une réservation confirmée à cette heure",
  "Vous avez déjà une réservation à cette heure. Votre réservation est confirmée pour 19 h.",
  ["Vous avez déjà une réservation", "Réservation confirmée", "dim. 20 déc. à 19 h 00"],
];

// Only checked away from /booking/view/1: at that URL these are currently reported as booked.
const REFUSED_OTHER_URL = [
  "Something went wrong. Please try again.",
  "Votre réservation n'est pas confirmée.",
  "Votre réservation n\u2019est pas confirmée.",
  "Votre réservation n'a pas pu être confirmée. Veuillez réessayer.",
  "Désolé, cette table n'est plus disponible.",
  "Impossible de finaliser votre réservation.",
  "Une erreur est survenue. Veuillez réessayer.",
];

const BOOKED = [
  "Reservation confirmed",
  "You're all set!",
  "Your booking is confirmed",
  "Votre réservation est confirmée",
  ["Reservation confirmed", "Some Restaurant", "Sun, Dec 20 at 7:30 PM, 2 people"],
  ["Your booking is confirmed", "Already have a reservation? Sign in"],
  ["Already have a reservation? Sign in", "Reservation confirmed"],
  "Reservation confirmed. Already have a reservation? Sign in",
  ["You're all set!", "If you already have a reservation, you can manage it from your profile."],
  "Your booking is confirmed. If you already have a reservation at this time, please cancel one of them.",
  ["Reservation confirmed", "If you can't make it, please cancel at least 24 hours ahead."],
  ["Votre réservation est confirmée", "Vous avez déjà une réservation ? Connectez-vous"],
];

for (const [way, run] of Object.entries(WAYS)) {
  const refused = way.includes("/booking/view/1") ? REFUSED : [...REFUSED, ...REFUSED_OTHER_URL];
  for (const lines of refused) {
    test(`refused, ${way}: ${JSON.stringify(lines)}`, async () => {
      const outcome = await run(lines);
      assert.ok(outcome && outcome.failed, JSON.stringify(outcome));
    });
  }
  for (const lines of BOOKED) {
    test(`booked, ${way}: ${JSON.stringify(lines)}`, async () => {
      const outcome = await run(lines);
      assert.ok(outcome && outcome.booked, JSON.stringify(outcome));
    });
  }
}

// Lines the form already had before the click say nothing about its result.
for (const line of [
  "You already have a reservation at this time",
  "Sorry, some tables are no longer available.",
  "Vous avez déjà une réservation à cette heure",
]) {
  test(`booked: a line from the form, kept in-page and repeated after a page load: ${line}`, async () => {
    const t = setup();
    show(t.window, line);
    t.btn.addEventListener("click", () => show(t.window, "Reservation confirmed"));
    await t.run();
    assert.ok(t.bot.outcome.booked, JSON.stringify(t.bot.outcome));

    // what the bot stored with the pending booking travels to the next page as JSON
    const pending = JSON.parse(JSON.stringify(t.bot.pending));
    for (const url of [OTHER, VIEW]) {
      const outcome = await afterLoad(url, ["Reservation confirmed", line], pending);
      assert.ok(outcome.booked, `${url}: ${JSON.stringify(outcome)}`);
    }
  });
}

test("booked: /booking/view/1 without any confirmation words", async () => {
  const outcome = await afterLoad(VIEW, ["Some Restaurant", "Sun, Dec 20 at 7:30 PM, 2 people"]);
  assert.equal(outcome.booked, VIEW);
});

test("a refusal is reported as unclear", async () => {
  for (const url of [OTHER, VIEW]) {
    const outcome = await afterLoad(url, "You already have a reservation confirmed at this time");
    assert.match(outcome.failed || JSON.stringify(outcome), /unclear/);
  }
});
