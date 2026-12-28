// A refusal in the words of a confirmation ("You already have a reservation confirmed at this time") is not "booked".
// But a real confirmation is never hidden by another line of the page: called unclear, it could be booked twice.
// Synthetic pages with made-up wording; nothing real is contacted.
const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./load.js");

const DETAILS = "https://www.opentable.com/booking/details";
const RESULT = "/booking/result", VIEW = "/booking/view/1";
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
async function landed(text, path = RESULT, pending = {}) {
  const { site, window, bot } = world(`https://www.opentable.com${path}`, { clicked: true, ...pending });
  window.document.body.innerHTML = html(text);
  await site.routeBooking(bot);
  return bot.outcome;
}

// The answer shown on the form itself, optionally with a note that was there before; `path`: the URL changes too.
async function inPage(text, { note, path } = {}) {
  const { site, window, bot } = world(DETAILS);
  const add = (t) => window.document.querySelector("form").insertAdjacentHTML("afterend", html(t));
  if (note) add(note);
  window.document.querySelector("[data-test='complete-reservation-button']").addEventListener("click", () => {
    if (text) add(text);
    if (path) window.history.pushState({}, "", path);
  });
  await site.routeBooking(bot);
  return bot.outcome;
}

const REFUSED = [
  "You already have a reservation confirmed at this time",
  "You already have a reservation confirmed at this time.",
  "Oops! You already have a reservation confirmed at this time. Modify or cancel it to book another table.",
  "Sorry, you already have a reservation confirmed at this time",
  "You already have a reservation confirmed at this time, would you like to change it?",
  "You’ve already got another booking confirmed for the same time",
  "We could not get your reservation confirmed",
  "We couldn’t get your booking confirmed.",
  "You already have a reservation at this time.",
  "We weren't able to complete your reservation.",
  "Sorry, your reservation could not be confirmed.",
  "Your booking isn’t confirmed. Please try again.",
  "Vous avez déjà une réservation confirmée à cette heure",
  "Votre réservation n’a pas pu être confirmée. Veuillez réessayer.",
];

test("a refusal is not a confirmation: on its own page, on the form, or at a confirmation URL", async () => {
  await Promise.all(REFUSED.map(async (text) => {
    assert.match(await landed(text), /^failed: unclear result/, text);
    assert.match(await landed(text, VIEW), /^failed: unclear result/, text);
    assert.match(await inPage(text), /^failed: .*still on form/, text);
  }));
});

// Policies, reminders and widgets. None may change what a confirmation says, whatever their wording.
const OTHER_LINES = [
  "Please do not make multiple reservations for the same party",
  "The maximum number of reservations per guest is 2",
  "You cannot make a reservation change within 24 hours",
  "We are not able to confirm your table request",
  "You already have a reservation reminder set",
  "The patio table is not available in winter",
  "Already have a reservation? Sign in",
  "If you already have a reservation at this time, cancel one of them.",
  "Your reservation is not confirmed until you receive an email",
  "We cannot confirm your reservation by phone.",
  "Can't make your reservation? Cancel it here.",
  "If you cannot make your reservation, please cancel it.",
  "You already have an upcoming reservation at Bistro X on Friday at 6:00 PM.",
  "You've already booked this restaurant 3 times",
  "We cannot book a table for groups of more than 6.",
  "Your table is no longer available after 15 minutes.",
  "This time is no longer available",
  "No tables are available at this time.",
  "Your card was declined at another restaurant",
  "Your reservation is not confirmed - until the deposit is paid",
  "Your reservation is not confirmed, unless you reply to our text",
  "If your card is declined: your reservation is not confirmed.",
  "No card? Your reservation is not confirmed.",
  "Votre réservation n'est pas confirmée tant que vous n'avez pas reçu de courriel",
  "La table n'est pas disponible avant 17 h",
];

test("no other line hides a confirmation, nor a confirmation URL", async () => {
  await Promise.all(OTHER_LINES.map(async (line) => {
    for (const text of [`Reservation confirmed\n${line}`, `${line}\nReservation confirmed`]) {
      assert.equal(await landed(text), "booked", text);
      assert.equal(await landed(text, VIEW), "booked", text);
      assert.equal(await inPage(text), "booked", text);
    }
    assert.equal(await landed(line, VIEW), "booked", `${VIEW}: ${line}`);
  }));
});

test("a confirmation of its own counts even beside a refusal", async () => {
  await Promise.all(REFUSED.map(async (line) => {
    for (const path of [RESULT, VIEW]) {
      assert.equal(await landed(`${line}\nReservation confirmed`, path), "booked", `${path}: ${line}`);
      assert.equal(await landed(`Your booking is confirmed. ${line}`, path), "booked", `${path}: ${line}`);
    }
  }));
});

test("a refusal the form already showed does not hide a confirmation URL", async () => {
  const note = "You already have a reservation at this time.";
  assert.equal(await inPage("", { note, path: VIEW }), "booked");
  assert.match(await inPage(note, { path: VIEW }), /^failed: unclear/);
  assert.equal(await landed(note, VIEW, { refused: true }), "booked");  // stored with the pending booking
});

test("a negative word before a real confirmation", async () => {
  for (const text of [
    "Not to worry - reservation confirmed",
    "Don't worry, reservation confirmed",
    "Never Never Bar: reservation confirmed",
    "Not Just Burgers reservation confirmed",
    "The Other Place reservation confirmed",
    "We can’t wait to host you and your reservation is confirmed",
  ]) assert.equal(await landed(text), "booked", text);
});

test("a very long line is read quickly", async () => {
  for (const word of ["not ", "you already have a ", "sorry, ", "your reservation. "]) {
    const start = Date.now();
    await landed(word.repeat(20000) + ". reservation confirmed");
    assert.ok(Date.now() - start < 3000, `${word}: ${Date.now() - start} ms`);
  }
});
