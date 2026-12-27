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
  "Your reservation can’t be completed.\nReservation confirmed",
  "Your reservation can't be completed.\nReservation confirmed",
  "You already have a table booked at this time.\nReservation confirmed",
  "You have an existing reservation at this time.\nReservation confirmed",
  "You have another reservation at this time.\nReservation confirmed",
  "A reservation already exists for this time.\nReservation confirmed",
  "You already have a reservation at this time, would you like to change it?\nReservation confirmed",
  "Your reservation confirmed at 7:00 PM conflicts with this one",
  "Sorry, that time is unavailable.\nReservation confirmed",
  "This table isn't available anymore.\nReservation confirmed",
  "This table has already been booked.\nReservation confirmed",
  "Votre réservation n’a pas pu être finalisée.\nRéservation confirmée",
  "You already have\na reservation confirmed at this time",
  "You can't book two tables at the same time.\nReservation confirmed",
];

test("a refusal is not a confirmation, on a page of its own or on the form", async () => {
  await Promise.all(REFUSED.map(async (text) => {
    assert.match(await landed(text), /^failed: unclear result/, text);
    assert.match(await inPage(text), /^failed: .*still on form/, text);
  }));
});

test("a refusal outweighs a confirmation URL", async () => {
  assert.match(await landed("You already have a reservation at this time.", "/booking/view/1"), /^failed: unclear/);
  await Promise.all([
    "We weren't able to complete your reservation.",
    "Reservation confirmed? No: we could not book this table.",
    "Unable to book: another reservation is confirmed at this time",
    "Votre réservation n'est pas confirmée.",
    "Votre réservation n'a pas pu être confirmée. Veuillez réessayer.",
    "Nous n'avons pas pu confirmer votre réservation",
    "Impossible de finaliser votre réservation.",
    "Désolé, cette table n'est plus disponible.",
    "Votre réservation est déjà confirmée pour une autre table à cette heure",
    "Une autre réservation est confirmée à cette heure",
    "We couldn't make your reservation.",
    "Unable to make a reservation.",
    "We couldn't reserve your table.",
    "We couldn't book you a table.",
    "You already have reservations at this time.",
    "You have a reservation at this time already.",
    "You're already booked at this time.",
    "You have already booked this restaurant for this date.",
    "You cannot have two reservations at the same time.",
    "You can't make multiple reservations for the same time.",
    "Sorry, someone else just booked this table.",
    "No tables are available at this time.",
    "There was a problem completing your reservation.",
    "You've reached the maximum number of reservations for this day.",
    "Your card was declined.",
    "Désolé, cette table vient d'être réservée.",
  ].map(async (text) => assert.match(await landed(text, "/booking/view/1"), /^failed: unclear/, text)));
  for (const text of [
    "See you soon",
    "You have already earned points for this reservation",
    "You have another reservation on December 28. View all reservations",
    "You have another upcoming reservation at Bistro X on Friday.",
    "You've already made 5 reservations this year",
    "Vous avez déjà réservé 3 fois cette année.",
    "Your table is no longer available after 15 minutes.",
    "Patio table is not available when it rains.",
    "We are unable to secure a table by the window.",
    "We're unable to confirm your table preference.",
    "If you cannot make your reservation, please cancel it.",
    "If you're unable to make your reservation, please cancel it.",
    "Review: We already had a reservation and were seated promptly",
    "Votre réservation est confirmée\nSi vous avez déjà une réservation, vous pouvez la modifier.",
  ]) assert.equal(await landed(text, "/booking/view/1"), "booked", text);
});

test("a real confirmation still counts beside questions, conditions and dashes", async () => {
  for (const text of [
    "Reservation confirmed\nAlready have a reservation? Sign in",
    "Reservation confirmed\nIf you already have a reservation at this time, cancel one of them.",
    "Reservation confirmed\nCan't make your reservation? Cancel it here.",
    "Not to worry - reservation confirmed",
    "Never Never Bar: reservation confirmed",
    "You're all set!",
    "We can’t wait to host you and your reservation is confirmed",
    "Reservation confirmed\nWe cannot confirm your reservation by phone.",
    "Reservation confirmed\nYou've already added this reservation to your calendar",
    "Reservation confirmed\nYour table was just booked!",
    "Reservation confirmed\nCongrats, you just booked a table!",
    "Reservation confirmed\nGuests who already have a reservation can add an experience.",
  ]) assert.equal(await landed(text), "booked", text);
});

test("a note the form already had does not hide the confirmation, even shown twice", async () => {
  const note = "We cannot book a reservation for more than 8 guests online.";
  assert.equal(await inPage("Reservation confirmed", note), "booked");
  const text = `Reservation confirmed\n${note}\n${note}`;
  assert.equal(await landed(text, "/booking/result", { refusals: [note] }), "booked");
  assert.match(await landed(text), /^failed: unclear/);
});

test("a note of the form stays one with another line after it, or a heading before it", async () => {
  for (const note of [
    "We cannot book a reservation for more than 8 guests online",
    "We cannot book a reservation for more than 8 guests online.",
    "Please call us: we cannot book a table for the same day",
    "You already have a reservation",
  ]) {
    const { site, window, bot } = world(DETAILS);
    const form = window.document.querySelector("form");
    form.insertAdjacentHTML("afterend", html(`${note}\nview the menu`));
    window.document.querySelector("[data-test='complete-reservation-button']").addEventListener("click", () => {
      form.nextElementSibling.nextElementSibling.remove();
      form.nextElementSibling.insertAdjacentHTML("afterend", html("opens at 5 PM\nReservation confirmed"));
    });
    await site.routeBooking(bot);
    assert.equal(bot.outcome, "booked", note);
    const pending = JSON.parse(JSON.stringify({ refusals: bot.pending.refusals }));
    for (const shown of [note, `${note}\nadd to calendar`, `A note from the restaurant: ${note}`,
                         `A note from the restaurant ${note}`, `A note from the restaurant: ${note}\nadd to calendar`,
                         `${note} Read more`]) {
      for (const path of ["/booking/result", "/booking/view/1"]) {
        assert.equal(await landed(`Reservation confirmed\n${shown}`, path, pending), "booked", shown);
      }
    }
    // a refusal the form did not have still counts
    for (const other of ["You already have a reservation at this time", "You already have\na reservation at this time",
                         `${note}\nSorry, this table is no longer available`]) {
      assert.match(await landed(`Reservation confirmed\n${other}`, "/booking/view/1", pending), /^failed: unclear/, `${note} / ${other}`);
    }
  }
});

test("what is not available for another booking does not hide the confirmation", async () => {
  await Promise.all([
    "No times available",
    "No tables available",
    "No times are available",
    "Online booking is not available for parties of more than 8",
    "Online booking is not available for parties of more than 8.",
    "Online booking is unavailable for large groups",
    "We cannot book a table for parties of more than 8 online",
    "We are unable to book a table for large groups",
    "The online booking is not available for parties of more than 8",
    "The table is not available until 5 PM",
    "table is not available until 7:30 PM",
    "Your table is not available until 7:30 PM.",
    "The patio table is not available on weekends",
    "La table n'est pas disponible avant 17 h",
  ].flatMap((text) => ["/booking/result", "/booking/view/1"].map(async (path) =>
    assert.equal(await landed(`Reservation confirmed\n${text}`, path), "booked", `${path}: ${text}`))));
  await Promise.all([
    "The time you selected is no longer available",
    "The selected time slot is not available.",
    "Your requested time is unavailable",
    "This time is not available for your party size",
    "This time is not available for parties of 2",
    "No tables are available for the selected time",
  ].map(async (text) => assert.match(await landed(`Reservation confirmed\n${text}`, "/booking/view/1"), /^failed: unclear/, text)));
});

test("a rule, a wish or another restaurant's reservation does not hide the confirmation", async () => {
  await Promise.all([
    "The table is not available past 9 PM",
    "The table is not available from 5 to 7 PM",
    "You already have an upcoming reservation at Bistro X",
    "You already have an upcoming reservation at Bistro X on Friday at 6:00 PM.",
    "You have an existing reservation at The Bistro",
    "Vous avez déjà une réservation chez Bistro X",
    "You already have this restaurant in your favourites",
    "You've already booked this restaurant 3 times",
    "We cannot book a specific table",
    "We are unable to reserve a particular table.",
    "We cannot book a table by the window",
    "We cannot book a table after 9 PM",
    "Your reservation is not confirmed until you receive an email",
    "Votre réservation n'est pas confirmée tant que vous n'avez pas reçu de courriel",
  ].flatMap((text) => ["/booking/result", "/booking/view/1"].map(async (path) =>
    assert.equal(await landed(`Reservation confirmed\n${text}`, path), "booked", `${path}: ${text}`))));
  await Promise.all([
    "You already have an upcoming reservation at Bistro X at this time",
    "You already have a reservation at Bistro X at 7:30 PM",
    "You already have a reservation at Some Restaurant",
    "You already have an upcoming reservation",
    "You have a conflicting reservation at Bistro X",
    "You have already booked this restaurant",
    "You already have this table",
    "We cannot book a table",
    "We couldn't book a window table for the selected time",
    "We couldn't complete your reservation after several attempts",
    "We were unable to book your table before it was taken",
    "Your reservation was not confirmed before the time ran out",
    "Your reservation is not confirmed",
    "Votre réservation n'a pas pu être confirmée après plusieurs essais",
  ].flatMap((text) => ["/booking/result", "/booking/view/1"].map(async (path) =>
    assert.match(await landed(`Reservation confirmed\n${text}`, path), /^failed: unclear/, `${path}: ${text}`))));
});

test("groups, walk-ins, a table's place and a step still to do", async () => {
  await Promise.all([
    "We cannot reserve a table for groups larger than 6",
    "We cannot book a table for groups of more than 6.",
    "We cannot confirm your table location",
    "We are unable to confirm your table number.",
    "Your reservation is not confirmed by phone",
    "Reservations are not confirmed by phone.",
    "We cannot confirm your reservation by texting.",
    "This table is not available for walk-ins",
    "The table is not available for longer than 90 minutes",
    "Your table is not available for longer than 90 minutes.",
    "You already have a table preference saved",
    "You have an existing table preference",
    "We can't confirm a reservation until you verify your phone",
    "Your reservation is not confirmed until you've received an email",
  ].flatMap((text) => ["/booking/result", "/booking/view/1"].map(async (path) =>
    assert.equal(await landed(`Reservation confirmed\n${text}`, path), "booked", `${path}: ${text}`))));
  await Promise.all([
    "We can't complete your reservation until you verify your phone",
    "We can’t complete your reservation until you’ve verified your phone number.",
    "We cannot confirm this booking until you confirm your email",
    "Your reservation can't be completed until your phone number is verified",
    "Your reservation cannot be confirmed unless you add a card",
    "Impossible de finaliser votre réservation tant que vous n'avez pas vérifié votre numéro",
    "We cannot reserve your table for this group",
    "We cannot confirm your table",
    "Your reservation is not confirmed by the restaurant",
    "This table is not available for 2 people",
    "You already have a table at this time",
    "You already have a table",
  ].flatMap((text) => ["/booking/result", "/booking/view/1"].map(async (path) =>
    assert.match(await landed(`Reservation confirmed\n${text}`, path), /^failed: unclear/, `${path}: ${text}`))));
});

test("a restaurant's name is not a negation", async () => {
  for (const text of [
    "The Other Place reservation confirmed",
    "Another Round reservation confirmed",
    "No Frills Diner reservation confirmed",
    "Not Just Burgers reservation confirmed",
    "Don't Tell Mama booking confirmed",
  ]) assert.equal(await landed(text), "booked", text);
  for (const text of [
    "Another upcoming reservation confirmed",
    "No OpenTable reservation confirmed",
    "Could Not Get Your Reservation Confirmed",
    "Could not get The Other Place reservation confirmed",
  ]) assert.match(await landed(text), /^failed: unclear/, text);
});

test("a very long line is read quickly", async () => {
  for (const word of ["not ", "you already have a ", "table ", "reservation not ", "time a "]) {
    const start = Date.now();
    await landed(word.repeat(20000) + ". reservation confirmed");
    assert.ok(Date.now() - start < 3000, `${word}: ${Date.now() - start} ms`);
  }
});
