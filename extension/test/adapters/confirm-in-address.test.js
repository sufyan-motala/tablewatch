// "confirm" in a restaurant's own address (/r/..., or a custom one) doesn't make it a confirmation URL. The page's own
// text can still count. Synthetic pages only: nothing real is contacted or booked.
const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./load.js");

const ORIGIN = "https://www.opentable.com";
const DETAILS = "/booking/details";
const NOTHING = "<h1>Some Restaurant</h1><p>Make a reservation</p>";
const REVIEW = "<p>Great evening. Reservation confirmed quickly and we were seated on time.</p>";
const ADDRESSES = ["/r/the-confirmation-room-toronto", "/fr-CA/r/confirmed-bistro", "/r/confirmation", "/the-confirmation-room",
                   "/confirmed-bistro-toronto", "/en-CA/the-confirmation-room", "/r/confirmation/menu", "/fr-CA/r/confirmation-page/",
                   "/confirmation-page-bistro"];

// A page at `path` with the adapter, short waits, and a bot holding `pending`.
function open(path, pending) {
  const { site, window } = load("booking-details.html", ORIGIN + path);
  const realWait = window.TW.waitFor;
  window.TW.waitFor = (fn, ms) => realWait(fn, Math.min(ms, 1000));
  window.TW.sleep = (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 10)));
  const bot = {
    mode: "book", active: true, check: {}, outcome: null,
    pending,
    ui() {}, async save() {}, async event() {}, brokenPage: () => null, handleBroken() {}, async unconfirm() {},
    async confirming() { bot.pending.clicked = true; return true; },
    failed: async (m) => { bot.outcome = { failed: m }; },
    booked: async (href) => { bot.outcome = { booked: href, unverified: !!bot.pending.unverified }; },
  };
  return { site, window, bot };
}
// What the bot notes on the restaurant's page at `address`: its slug is one of the names.
const namesAt = (address) => ["Some Restaurant", ...load("booking-details.html", ORIGIN + address).site.restaurantNames()];
const pending = (address, clicked) => ({ target: "t", slot: "2026-12-20T19:30", restaurants: namesAt(address), clicked });
async function loaded(path, html, address = "/r/some-restaurant") {
  const t = open(path, pending(address, true));
  t.window.document.body.innerHTML = html;
  await t.site.routeBooking(t.bot);
  return t.bot.outcome;
}

for (const path of ADDRESSES) {
  test(`${path}: the form open in place stays after the click -> not booked`, async () => {
    const t = open(DETAILS, pending(path, false));
    t.window.history.pushState({}, "", path);
    await t.site.openSlot({ when: t.bot.pending.slot, el: { click() {} } }, t.bot);
    assert.equal(t.bot.pending.clicked, true);
    assert.match(t.bot.outcome.failed || JSON.stringify(t.bot.outcome), /still on form/);
  });

  test(`${path}: reached in place after the click, no confirmation on it -> unclear`, async () => {
    const t = open(DETAILS, pending(path, false));
    t.window.document.querySelector("[data-test='complete-reservation-button']").addEventListener("click", () => {
      t.window.history.pushState({}, "", path);
      t.window.document.body.innerHTML = NOTHING;
    });
    await t.site.routeBooking(t.bot);
    assert.match(t.bot.outcome.failed || JSON.stringify(t.bot.outcome), /unclear result/);
  });

  test(`${path}: loaded after the click, no confirmation on it -> unclear`, async () => {
    const r = await loaded(path, NOTHING, path);
    assert.match(r.failed || JSON.stringify(r), /unclear result/);
  });

  test(`${path}: with a review on it -> booked but unverified`, async () => {
    assert.deepEqual(await loaded(path, REVIEW, path), { booked: ORIGIN + path, unverified: true });
  });
}

// A real confirmation called unclear can be booked twice, so these must keep counting without any text.
for (const path of ["/booking/confirmation?rid=1", "/booking/view/1", "/en-CA/booking/confirmation", "/fr-CA/booking/view/1",
                    "/booking/confirm", "/booking/reservation-confirmed", "/confirmation?rid=1", "/en-CA/confirmation",
                    "/confirmation/123", "/reservation/confirmed", "/booking-confirmation", "/reservation-confirmation/123",
                    "/r/some-restaurant/confirmation", "/r/some-restaurant/booking/confirmation", "/r/some-restaurant/booking/view/1",
                    "/en-CA/r/some-restaurant/confirmation", "/r/the-confirmation-room/confirmation", "/confirm-reservation",
                    "/confirm-booking", "/confirmation-page", "/reservations-confirmation", "/confirmation.html",
                    "/confirmation-details", "/en-CA/confirmation-details", "/bookingConfirmation", "/experience-confirmation",
                    "/confirmations/12"]) {
  test(`${path}: a confirmation URL -> booked`, async () => {
    assert.deepEqual(await loaded(path, "<div>Loading</div>"), { booked: ORIGIN + path, unverified: false });
  });
}

for (const path of ["/confirmation", "/confirmation-details", "/booking/confirmation", "/the-confirmation-room/confirmation"]) {
  test(`${path}: a confirmation URL for a restaurant at /the-confirmation-room -> booked`, async () => {
    assert.deepEqual(await loaded(path, "<div>Loading</div>", "/the-confirmation-room"),
                     { booked: ORIGIN + path, unverified: false });
  });
}

// These names come from a heading or without the city, so OpenTable's own path can equal one: "Confirmation" at
// /r/confirmation-toronto. Such a path is never the restaurant's address.
for (const [name, path] of [["Confirmation", "/confirmation?rid=1"], ["Confirmation", "/en-CA/confirmation/123"], ["Confirmed", "/confirmed"],
                            ["Booking", "/booking/view/1"], ["Booking", "/fr-CA/booking/view/1"], ["Booking", "/booking/confirmation"],
                            ["Booking Confirmation", "/booking-confirmation"], ["Confirmation Page", "/confirmation-page"],
                            ["Confirmation Details", "/confirmation-details"], ["Reservation Confirmation", "/reservation-confirmation/123"]]) {
  for (const signIn of path.includes("/booking/") ? [false, true] : [false]) {
    test(`${path}: a confirmation URL for a restaurant named "${name}"${signIn ? ", after a sign-in" : ""} -> booked`, async () => {
      const slug = `${name.toLowerCase().replace(/ /g, "-")}-toronto`;
      const t = open(path, { ...pending(`/r/${slug}`, true), restaurants: [name, slug.replace(/-/g, " ")], signIn });
      t.window.document.body.innerHTML = "<div>Loading</div>";
      await t.site.routeBooking(t.bot);
      assert.deepEqual(t.bot.outcome, { booked: ORIGIN + path, unverified: false });
    });
  }
}
