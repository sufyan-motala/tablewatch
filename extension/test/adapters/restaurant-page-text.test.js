// After the Complete click, a restaurant's page holds reviews and notes (also the page the form opened on in place, once
// the form is closed): their words are no proof of a booking. They may still be a real confirmation, so the result
// stays "booked" (the target is never tried again), marked `unverified` so the user is told to check. Synthetic pages
// only: nothing real is contacted or booked.
const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./load.js");

const ORIGIN = "https://www.opentable.com";
const DETAILS = "/booking/details";
const RESTAURANT = "/r/some-restaurant-toronto";
const REVIEW = "<div>Reviews</div><p>Great evening. Reservation confirmed quickly and we were seated on time.</p>";
const CONFIRMATION = "<h1>Your booking is confirmed</h1>";

// A page at `path` with the adapter, short waits, and a bot holding `pending`.
function open(path, pending) {
  const { site, window } = load("booking-details.html", ORIGIN + path);
  const realWait = window.TW.waitFor;
  window.TW.waitFor = (fn, ms) => realWait(fn, Math.min(ms, 1200));
  window.TW.sleep = (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 10)));
  const bot = {
    mode: "book", active: true, check: {}, outcome: null,
    pending: pending || { target: "t", slot: "2026-12-20T19:30", restaurants: ["Some Restaurant"], clicked: false },
    ui() {}, async save() {}, async event() {}, brokenPage: () => null, handleBroken() {}, async unconfirm() {},
    async confirming() { bot.pending.clicked = true; return true; },
    failed: async (m) => { bot.outcome = { failed: m }; },
    booked: async (href) => { bot.outcome = { booked: href, unverified: !!bot.pending.unverified }; },
  };
  return { site, window, bot, run: () => site.routeBooking(bot) };
}
// Press Complete on the form at `path`; `after(window)` is what the click leads to.
async function click(path, after) {
  const t = open(DETAILS);
  // The form opened in place: a restaurant page's URL, with the Complete button on it.
  if (path !== DETAILS) t.window.history.pushState({}, "", path);
  t.window.document.querySelector("[data-test='complete-reservation-button']")
    .addEventListener("click", () => after(t.window));
  await (path === DETAILS ? t.run() : t.site.openSlot({ when: t.bot.pending.slot, el: { click() {} } }, t.bot));
  return t;
}
const goTo = (path, html) => (window) => {
  window.history.pushState({}, "", path);
  window.document.body.innerHTML = html;
};
// A full page load after the click: a new page, with the pending booking as it was saved.
async function reload(from, path, html) {
  const t = open(path, JSON.parse(JSON.stringify(from.bot.pending)));
  t.window.document.body.innerHTML = html;
  await t.run();
  return t.bot.outcome;
}

for (const path of [RESTAURANT, `/fr-CA${RESTAURANT}`, "/some-restaurant-toronto", "/restaurant/profile/12345"]) {
  test(`a review on ${path}, reached in place after the click, is booked but unverified`, async () => {
    const t = await click(DETAILS, goTo(path, REVIEW));
    assert.deepEqual(t.bot.outcome, { booked: ORIGIN + path, unverified: true });
  });

  test(`a review on ${path}, loaded after the click, is booked but unverified`, async () => {
    const t = await click(DETAILS, () => {});
    assert.deepEqual(await reload(t, path, REVIEW), { booked: ORIGIN + path, unverified: true });
  });
}

test("text in place on the restaurant page the form opened on is booked but unverified", async () => {
  const t = await click(RESTAURANT, (w) => { w.document.body.innerHTML = CONFIRMATION; });
  assert.deepEqual(t.bot.outcome, { booked: ORIGIN + RESTAURANT, unverified: true });
});

for (const ms of [100, 700]) {
  test(`text in place there, then the confirmation URL ${ms} ms later, is verified`, async () => {
    const t = await click(RESTAURANT, (w) => {
      w.document.body.innerHTML = CONFIRMATION;
      setTimeout(() => w.history.pushState({}, "", "/booking/view/1"), ms);
    });
    assert.deepEqual(t.bot.outcome, { booked: `${ORIGIN}/booking/view/1`, unverified: false });
  });
}

test("a review back after the form closed in place is booked but unverified", async () => {
  const t = await click(RESTAURANT, (w) => { w.document.body.innerHTML = REVIEW; });
  assert.deepEqual(t.bot.outcome, { booked: ORIGIN + RESTAURANT, unverified: true });
});

test("so is one on a load of that same page, with or without a trailing slash", async () => {
  const t = await click(RESTAURANT, () => {});
  for (const path of [RESTAURANT, `${RESTAURANT}/`, `${RESTAURANT}?ref=1`]) {
    assert.deepEqual(await reload(t, path, REVIEW), { booked: ORIGIN + path, unverified: true });
  }
});

test("text on a page under /booking/ is verified", async () => {
  const t = await click(DETAILS, () => {});
  assert.deepEqual(await reload(t, "/booking/almost-there", CONFIRMATION),
    { booked: `${ORIGIN}/booking/almost-there`, unverified: false });
});

test("a confirmation URL seen before moving on to the restaurant page is verified", async () => {
  const t = await click(DETAILS, () => {});
  t.bot.pending.byUrl = { at: Date.now(), href: `${ORIGIN}/booking/view/1` };
  assert.deepEqual(await reload(t, RESTAURANT, REVIEW), { booked: ORIGIN + RESTAURANT, unverified: false });
});
