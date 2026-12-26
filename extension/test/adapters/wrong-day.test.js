// The booking form must be for the slot the bot went for. A time button without a link has no date of its own (it gets
// the date that was asked for), so if the page showed another day, only the form's URL tells.
// The first test runs the real content.js against the real background.js. Synthetic pages, no network.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { load } = require("./load.js");
const { makeWorld } = require("../bgworld.js");

const ORIGIN = "https://www.opentable.com";
const PAGE = `${ORIGIN}/r/some-restaurant-toronto?covers=2&dateTime=2026-12-20T19%3A30`;  // as sites.py asks: the preferred time
const COMPLETE = "[data-test='complete-reservation-button']";
const CONTENT = fs.readFileSync(path.join(__dirname, "..", "..", "content.js"), "utf8")
  .replaceAll("location.assign(", "window.__twNavigate(");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The restaurant page has only time buttons; the one clicked opens the form for `formSlot` in place, as OpenTable does
// (null: without changing the URL).
async function bookFromButton(ctx, formSlot, mode = "book", label = "7:30 PM") {
  const check = { target: "t", date: "2026-12-20", url: PAGE, earliest: "17:00", latest: "21:00", preferred: "19:30", seating: ["standard"], party_size: 2 };
  const plan = { mode, not_before: "2026-12-01T00:00", page_gap_ms: [60000, 60000], round_gap_ms: [60000, 60000], checks: [check] };
  const events = [];
  const world = makeWorld({
    storage: { bot: { tabId: 1, armed: true, st: { armed: true, plan, idx: 0, expect: 0, origin: ORIGIN, unsent: [] } } },
    tabs: [{ id: 1, url: PAGE }],
    server: (p, body) => { if (p === "/event") events.push(body); return p === "/plan" ? plan : { ok: true }; },
  });
  const { window } = load("restaurant-open.html", PAGE);
  ctx.after(() => window.close());
  const doc = window.document;
  doc.querySelector("header a").remove();
  doc.querySelector("[data-test='time-slots']").innerHTML = `<button>${label}</button>`;
  let clicks = 0;
  doc.querySelector("[data-test='time-slots'] button").addEventListener("click", () => {
    if (formSlot) window.history.pushState({}, "", `/booking/details?rid=1&covers=2&datetime=${encodeURIComponent(formSlot)}`);
    doc.querySelector("#widget").innerHTML =
      '<h2>Some Restaurant</h2><button data-test="complete-reservation-button">Complete reservation</button>';
    doc.querySelector(COMPLETE).addEventListener("click", () => {
      clicks++;
      doc.querySelector("#widget").innerHTML = "<h2>Reservation confirmed</h2>";
    });
  });
  window.chrome = { runtime: { id: "x", getManifest: () => ({ version: "0" }), onMessage: { addListener() {} },
    sendMessage: (m) => world.send(JSON.parse(JSON.stringify(m)), 1) } };
  window.eval(CONTENT);
  for (const end = Date.now() + 8000; !events.some((e) => /^(booked|failed|warn|rehearsed)$/.test(e.type)); await sleep(20)) {
    assert.ok(Date.now() < end, `no outcome: ${JSON.stringify(events.map((e) => e.type))}`);
  }
  await sleep(100);
  return { clicks, events, st: world.store.bot.st };
}

test("a time button that opens the form for another day: not booked, and the slot goes last", async (ctx) => {
  const r = await bookFromButton(ctx, "2026-12-26T19:30");
  assert.equal(r.clicks, 0, "Complete was pressed for the wrong day");
  assert.ok(!r.events.some((e) => e.type === "booked" || e.type === "failed"));
  assert.match(r.events.find((e) => e.type === "warn").message, /2026-12-26T19:30.*2026-12-20T19:30/);
  assert.equal(r.st.pending, null);
  assert.ok(r.st.tried.t["2026-12-20T19:30"]);
});

test("a time button that opens the form for the right day is booked", async (ctx) => {
  const r = await bookFromButton(ctx, "2026-12-20T19:30");
  assert.equal(r.clicks, 1);
  assert.equal(r.events.find((e) => e.type === "booked").slot, "2026-12-20T19:30");
});

test("a rehearsal doesn't report the wrong day as OK", async (ctx) => {
  const r = await bookFromButton(ctx, "2026-12-26T19:30", "rehearse");
  assert.ok(!r.events.some((e) => e.type === "rehearsed"));
});

// The page's own URL still has the preferred time then, not the slot's.
test("a form that opens without a URL change is booked for a time other than the preferred one", async (ctx) => {
  const r = await bookFromButton(ctx, null, "book", "7:00 PM");
  assert.equal(r.clicks, 1);
  assert.equal(r.events.find((e) => e.type === "booked").slot, "2026-12-20T19:00");
});

test("a form that opens without a URL change is rehearsed for a time other than the preferred one", async (ctx) => {
  const r = await bookFromButton(ctx, null, "rehearse", "7:00 PM");
  assert.equal(r.clicks, 0);
  assert.equal(r.events.find((e) => e.type === "rehearsed").slot, "2026-12-20T19:00");
});

// The form alone: what its URL says against the slot 2026-12-20T19:30.
async function form(query, slot = "2026-12-20T19:30") {
  const { site, window } = load("booking-details.html", `${ORIGIN}/booking/details${query}`);
  window.TW.sleep = () => new Promise((r) => setTimeout(r, 1));
  let clicks = 0, outcome;
  const bot = { mode: "book", active: true, check: { party_size: 2 }, ui() {}, brokenPage: () => null, async save() {}, async event() {},
    pending: { target: "t", slot, restaurants: ["Some Restaurant"] },
    async confirming() { bot.pending.clicked = true; return true; },
    failed(m) { outcome = m; }, skip() { outcome = "skipped"; }, booked() { outcome = "booked"; } };
  window.document.querySelector(COMPLETE).addEventListener("click", () => {
    clicks++; window.document.body.innerHTML = "<h1>Reservation confirmed</h1>";
  });
  await site.routeBooking(bot);
  window.close();
  return [clicks, outcome];
}
for (const q of ["?datetime=2026-12-20T21%3A45", "?dateTime=2026-12-26T19%3A30%3A00", "?datetime=2026-12-26+19%3A30", "?datetime=2026-12-26",
  "?datetime=2026-12-26+00%3A00", "?datetime=2026-12-26T19%3A30%3A00-05%3A00"]) {
  test(`form for another day or time isn't completed: ${q}`, async () => assert.deepEqual(await form(q), [0, "skipped"]));
}
// Nothing to compare with (no local date in the URL), or the same slot written differently.
for (const q of ["", "?rid=1", "?datetime=", "?datetime=soon", "?datetime=2026-12-21T00%3A30%3A00Z", "?datetime=2026-12-21T00%3A30%3A00%2B00%3A00",
  "?datetime=2026-12-21T00:30:00+00:00", "?datetime=2026-12-21T00%3A30%3A00.000%2B0000", "?datetime=2026-12-20",
  "?datetime=2026-12-20T19%3A30", "?dateTime=2026-12-20T19%3A30%3A00-05%3A00", "?datetime=2026-12-20+19%3A30"]) {
  test(`form is completed: ${q || "(no query)"}`, async () => assert.deepEqual(await form(q), [1, "booked"]));
}

// A link's own time, written with a space or a "T", is the same slot as the form it opens.
for (const [linkTime, formTime, want] of [
  ["2026-12-20+19%3A30", "2026-12-20+19%3A30", [1, "booked"]],
  ["2026-12-20%2019%3A30%3A00", "2026-12-20T19%3A30", [1, "booked"]],
  ["2026-12-20T19%3A30", "2026-12-20+19%3A30", [1, "booked"]],
  ["2026-12-20+19%3A30", "2026-12-26+19%3A30", [0, "skipped"]],
]) {
  test(`slot from a link with ${linkTime}, form with ${formTime}: ${want[1]}`, async () => {
    const { site, window } = load("restaurant-open.html", PAGE);
    window.document.querySelector("[data-test='time-slots']").innerHTML =
      `<a href="${ORIGIN}/booking/details?rid=1&datetime=${linkTime}">7:30 PM</a>`;
    const slots = site.readSlots({ date: "2026-12-20" }).slots.map((s) => s.when);
    window.close();
    assert.deepEqual([...slots], ["2026-12-20T19:30"]);
    assert.deepEqual(await form(`?datetime=${formTime}`, slots[0]), want);
  });
}
