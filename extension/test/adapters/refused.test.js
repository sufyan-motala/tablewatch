// A page that says it did not book, in words that also occur in a confirmation, is never "booked".
// Synthetic pages with made-up wording; nothing real is contacted.
const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./load.js");

const DETAILS = "https://www.opentable.com/booking/details";
const html = (text) => text.split("\n").map((l) => `<p>\n${l}\n</p>`).join("");

function world(url, pending = {}) {
  const { site, window } = load("booking-details.html", url);
  const realWait = window.TW.waitFor;
  window.TW.waitFor = (fn, ms) => realWait(fn, Math.min(ms, 600));
  window.TW.sleep = (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 10)));
  const bot = {
    mode: "book", active: true, check: {}, outcome: null,
    pending: { target: "t", slot: "2026-12-20T19:30", restaurants: ["Some Restaurant"], ...pending },
    ui() {}, async save() {}, async event() {},
    async confirming() { bot.pending.clicked = true; return true; },
    async failed(m) { bot.outcome = `failed: ${m}`; },
    async booked() { bot.outcome = "booked"; },
    async skip() { bot.outcome = "skipped"; },
  };
  return { site, window, bot };
}

// The page loaded after the click.
async function landed(text, path = "/booking/result", pending = {}) {
  const { site, window, bot } = world(`https://www.opentable.com${path}`, { clicked: true, ...pending });
  window.document.body.innerHTML = html(text);
  await site.routeBooking(bot);
  return bot.outcome;
}

// The answer shown on the form itself, optionally with a note that was there before.
async function inPage(text, note) {
  const { site, window, bot } = world(DETAILS);
  const add = (t) => window.document.querySelector("form").insertAdjacentHTML("afterend", html(t));
  if (note) add(note);
  window.document.querySelector("[data-test='complete-reservation-button']").addEventListener("click", () => add(text));
  await site.routeBooking(bot);
  return bot.outcome;
}

const REFUSED = [
  "You already have a reservation confirmed at this time",
  "You already have a reservation at this time.\nReservation confirmed",
  "You’ve already got another booking.\nYour booking is confirmed",
  "You have already made a reservation for this day. Reservation confirmed.",
  "We could not get your reservation confirmed",
  "We couldn’t complete your reservation.\nReservation confirmed",
  "Your reservation was not completed.\nBooking confirmed",
  "Sorry, there is another reservation confirmed at this time",
  "No reservation confirmed",
  "This conflicts with your other reservation.\nReservation confirmed",
  "This time is no longer available.\nReservation confirmed",
  "Vous avez déjà une réservation à cette heure.\nRéservation confirmée",
];

test("a refusal is not a confirmation, on a page of its own or on the form", async () => {
  await Promise.all(REFUSED.map(async (text) => {
    assert.match(await landed(text), /^failed: unclear result/, text);
    assert.match(await inPage(text), /^failed: .*still on form/, text);
  }));
});

test("a refusal outweighs a confirmation URL", async () => {
  assert.match(await landed("You already have a reservation at this time.", "/booking/view/1"), /^failed: unclear/);
  assert.equal(await landed("See you soon", "/booking/view/1"), "booked");
});

test("a real confirmation still counts beside questions, conditions and dashes", async () => {
  for (const text of [
    "Reservation confirmed\nAlready have a reservation? Sign in",
    "Reservation confirmed\nIf you already have a reservation at this time, cancel one of them.",
    "Reservation confirmed\nCan't make your reservation? Cancel it here.",
    "Not to worry - reservation confirmed",
    "Never Never Bar: reservation confirmed",
    "You're all set!",
  ]) assert.equal(await landed(text), "booked", text);
});

test("a note the form already had does not hide the confirmation", async () => {
  const note = "We cannot confirm your reservation by phone.";
  assert.equal(await inPage("Reservation confirmed", note), "booked");
  assert.equal(await landed(`Reservation confirmed\n${note}`, "/booking/result", { refusals: [note] }), "booked");
});
