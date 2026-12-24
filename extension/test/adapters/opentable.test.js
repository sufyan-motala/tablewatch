// Adapter tests against synthetic fixtures (no live sites). Needs jsdom: `npm ci` in extension/test first.
const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./load.js");

const check = { date: "2026-12-20" };

test("adapter matches opentable hosts and the busy page only", () => {
  const { site, window } = load("signed-in.html");
  assert.equal(site.name, "opentable");
  assert.ok(site.matches(new window.URL("https://www.opentable.co.uk/r/x")));
  assert.ok(site.isBusyPage(new window.URL("https://cdn.otstatic.com/maintenance/busy/index.html")));
  assert.ok(!site.matches(new window.URL("https://www.example.com/")));
});

test("readSlots: reads datetime from links, text and aria-label; skips disabled and non-times", () => {
  const { site } = load("restaurant-open.html");
  const r = site.readSlots(check);
  assert.equal(r.found, true);
  assert.deepEqual(Array.from(r.slots, (s) => s.when), [
    "2026-12-20T18:30",  // link datetime param
    "2026-12-20T19:00",  // link wrapping a button: counted once
    "2026-12-20T19:30",  // button text
    "2026-12-20T20:15",  // aria-label
  ]);
  assert.equal(r.html, undefined);
  assert.deepEqual(Array.from(r.boxes), ["own widget"]);
});

test("readSlots: ignores times boxes of 'you may also like' cards", () => {
  const { site } = load("restaurant-with-cards.html");
  const r = site.readSlots(check);
  assert.equal(r.found, false);
  assert.equal(r.slots.length, 0);
  assert.match(r.boxes[0], /card links to \/r\/other-place-toronto/);
});

test("readSlots: ignores the card of a restaurant whose path merely starts with this page's path", () => {
  const { site } = load("restaurant-sibling-card.html");
  const r = site.readSlots(check);
  assert.equal(r.found, false);
  assert.equal(r.slots.length, 0);
  assert.match(r.boxes[0], /card links to \/r\/some-restaurant-toronto-airport/);
});

test("readSlots: links to this page and below it don't make its own box foreign", () => {
  for (const href of ["/r/some-restaurant-toronto", "/r/some-restaurant-toronto/", "/r/some-restaurant-toronto?covers=2",
                      "/r/some-restaurant-toronto/menu", "#menu"]) {
    const { site, window } = load("restaurant-open.html");
    const a = window.document.createElement("a");
    a.setAttribute("href", href);
    window.document.querySelector("[data-test='time-slots']").before(a);
    const r = site.readSlots(check);
    assert.equal(r.found, true, href);
    assert.equal(r.slots.length, 4, href);
  }
});

test("readSlots: unreadable own box returns its markup for debugging", () => {
  const { site } = load("restaurant-unreadable-box.html");
  const r = site.readSlots(check);
  assert.equal(r.found, true);
  assert.equal(r.slots.length, 0);
  assert.match(r.html, /new-slot/);
});

test("readSlots: a fully booked day (only 'Notify me' or disabled times) sends no markup", () => {
  for (const f of ["restaurant-empty-box.html", "restaurant-disabled-slots.html"]) {
    const r = load(f).site.readSlots(check);
    assert.equal(r.found, true, f);
    assert.equal(r.slots.length, 0, f);
    assert.equal(r.html, undefined, f);  // the server would count it as markup drift
  }
});

test("signedOut: 'Sign in' shown vs. account button", () => {
  assert.equal(load("restaurant-open.html").site.signedOut(), true);
  assert.equal(load("signed-in.html").site.signedOut(), false);
});

test("restaurantNames: heading, title and slug candidates", () => {
  const names = load("restaurant-open.html").site.restaurantNames();
  assert.ok(names.includes("some restaurant"));
  assert.ok(names.includes("some restaurant toronto"));
});

test("slots from the fixture flow through TW.filterSlots", () => {
  const { site, window } = load("restaurant-open.html");
  const slots = site.readSlots(check).slots;
  const got = window.TW.filterSlots(slots, { date: "2026-12-20", earliest: "19:00", latest: "20:00", preferred: "19:30" }, "");
  assert.deepEqual(Array.from(got, (s) => s.when.slice(11)), ["19:30", "19:00"]);
});
