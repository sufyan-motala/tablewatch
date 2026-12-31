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
    pending: pending || { target: "t", slot: "2026-12-20T19:30", restaurants: ["Some Restaurant"], clicked: false },
    ui() {}, async save() {}, async event() {}, brokenPage: () => null, handleBroken() {}, async unconfirm() {},
    async confirming() { bot.pending.clicked = true; return true; },
    failed: async (m) => { bot.outcome = { failed: m }; },
    booked: async (href) => { bot.outcome = { booked: href, unverified: !!bot.pending.unverified }; },
  };
  return { site, window, bot };
}
const pressed = () => ({ target: "t", slot: "2026-12-20T19:30", restaurants: ["Some Restaurant"], clicked: true });
async function loaded(path, html) {
  const t = open(path, pressed());
  t.window.document.body.innerHTML = html;
  await t.site.routeBooking(t.bot);
  return t.bot.outcome;
}

for (const path of ADDRESSES) {
  test(`${path}: the form open in place stays after the click -> not booked`, async () => {
    const t = open(DETAILS);
    t.window.history.pushState({}, "", path);
    await t.site.openSlot({ when: t.bot.pending.slot, el: { click() {} } }, t.bot);
    assert.equal(t.bot.pending.clicked, true);
    assert.match(t.bot.outcome.failed || JSON.stringify(t.bot.outcome), /still on form/);
  });

  test(`${path}: reached in place after the click, no confirmation on it -> unclear`, async () => {
    const t = open(DETAILS);
    t.window.document.querySelector("[data-test='complete-reservation-button']").addEventListener("click", () => {
      t.window.history.pushState({}, "", path);
      t.window.document.body.innerHTML = NOTHING;
    });
    await t.site.routeBooking(t.bot);
    assert.match(t.bot.outcome.failed || JSON.stringify(t.bot.outcome), /unclear result/);
  });

  test(`${path}: loaded after the click, no confirmation on it -> unclear`, async () => {
    const r = await loaded(path, NOTHING);
    assert.match(r.failed || JSON.stringify(r), /unclear result/);
  });

  test(`${path}: with a review on it -> booked but unverified`, async () => {
    assert.deepEqual(await loaded(path, REVIEW), { booked: ORIGIN + path, unverified: true });
  });
}

// A real confirmation called unclear can be booked twice, so these must keep counting without any text.
for (const path of ["/booking/confirmation?rid=1", "/booking/view/1", "/en-CA/booking/confirmation", "/fr-CA/booking/view/1",
                    "/booking/confirm", "/booking/reservation-confirmed", "/confirmation?rid=1", "/en-CA/confirmation",
                    "/confirmation/123", "/reservation/confirmed", "/booking-confirmation", "/reservation-confirmation/123",
                    "/r/some-restaurant/confirmation", "/r/some-restaurant/booking/confirmation", "/r/some-restaurant/booking/view/1",
                    "/en-CA/r/some-restaurant/confirmation", "/r/the-confirmation-room/confirmation", "/confirm-reservation",
                    "/confirm-booking", "/confirmation-page", "/reservations-confirmation", "/confirmation.html"]) {
  test(`${path}: a confirmation URL -> booked`, async () => {
    assert.deepEqual(await loaded(path, "<div>Loading</div>"), { booked: ORIGIN + path, unverified: false });
  });
}
