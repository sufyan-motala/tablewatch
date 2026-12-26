// After the Complete click, a page that keeps reloading itself restarts the wait for the confirmation each time.
// The wait must still end, counted from the first of those pages, without cutting a normal or late page short.
// Synthetic pages and a faked clock only: nothing real is contacted or booked.
const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./load.js");

const URL_AFTER = "https://www.opentable.com/booking/processing";
const pump = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

// The pages after a click at t = 0: each loads `every` ms after the previous one, from `first` on (none after
// `last`), with the pending booking kept, as background.js does. `render(window, at, t)` fills a page.
// Returns the first report and when it came.
async function visit({ first = 1000, every = Infinity, last = Infinity, clickedAt = 0, until = 10 * 60000, render = () => {} }) {
  const start = 4070908800000;
  let now = start, timers = [], report = null;
  let saved = JSON.stringify({ target: "t", slot: "2099-01-02T19:30", restaurants: ["R"], clicked: true, notes: [],
                                   ...(clickedAt === null ? {} : { clickedAt: start + clickedAt }) });
  const done = (r) => { report = report || { ...r, t: now - start }; };
  const open = () => {
    timers = [];  // the previous page is gone
    const { site, window } = load("booking-details.html", URL_AFTER);
    window.document.body.innerHTML = "<div>Please wait</div>";
    window.Date.now = () => now;
    const at = (ms, fn) => timers.push({ at: now + (Number(ms) || 0), fn });
    window.setTimeout = (fn, ms, ...a) => at(ms, () => fn(...a));
    render(window, at, now - start);
    const bot = { mode: "book", active: true, check: {}, pending: JSON.parse(saved), ui() {}, async event() {},
                  async save() { saved = JSON.stringify(bot.pending); },
                  failed: async (m) => done({ failed: m }), booked: async () => done({ booked: true }) };
    site.routeBooking(bot);
  };
  let load_ = start + first;
  while (!report && now - start < until) {
    await pump();
    if (report) break;
    const next = timers.sort((a, b) => a.at - b.at)[0];
    if (load_ <= (next ? next.at : Infinity)) { now = load_; load_ = load_ + every > start + last ? Infinity : load_ + every; open(); continue; }
    if (!next) break;
    timers.shift();
    now = Math.max(now, next.at);
    next.fn();
  }
  return report;
}
const confirm = (window) => { window.document.body.innerHTML = "<h1>Your booking is confirmed</h1>"; };

for (const every of [1000, 2500, 4000, 10000, 14000]) {
  test(`a page that reloads every ${every / 1000} s ends as one unclear result within about 2.5 minutes`, async () => {
    const r = await visit({ every });
    assert.match((r && r.failed) || "never reported", /unclear result/);
    assert.ok(r.t >= 110000 && r.t <= 150000, `after ${r.t} ms`);
  });
}

test("a confirmation on a later reload is still booked", async () => {
  const r = await visit({ every: 10000, render: (w, at, t) => { if (t > 60000) at(2000, () => confirm(w)); } });
  assert.ok(r.booked, JSON.stringify(r));
});

test("the fifth page still gets the full 15 s, however late", async () => {
  const fifth = 100000 + 4 * 14500;
  const r = await visit({ first: 100000, every: 14500, render: (w, at, t) => { if (t >= fifth) at(13000, () => confirm(w)); } });
  assert.ok(r.booked && r.t < fifth + 14500, JSON.stringify(r));
});

for (const replaced of [false, true]) test(`the outcome is reported only after the page count is saved, ${replaced ? "and not for another booking" : "so that a slow save can't undo it"}`, async () => {
  const { site, window } = load("booking-details.html", "https://www.opentable.com/booking/processing");
  window.document.body.innerHTML = "<div>Please wait</div>";
  let finish, booked = false;
  const bot = { mode: "book", active: true, check: {}, ui() {}, async event() {}, save: () => new Promise((r) => { finish = r; }),
                pending: { target: "t", slot: "2099-01-02T19:30", restaurants: ["R"], clicked: true, clickedAt: Date.now(), notes: [] },
                failed: async () => {}, booked: async () => { booked = true; } };
  const routed = site.routeBooking(bot);
  window.history.pushState({}, "", "/booking/view/1");  // confirmed at the next look
  await new Promise((r) => setTimeout(r, 900));
  assert.equal(booked, false);
  if (replaced) bot.pending = { target: "u", slot: "2099-01-03T19:30", clicked: false };
  finish();
  await routed;
  assert.equal(booked, !replaced);
});

test("one page still gets the full 15 s", async () => {
  const r = await visit({ render: (w, at) => at(14000, () => confirm(w)) });
  assert.ok(r.booked, JSON.stringify(r));
});

test("a page that only loads long after the click (a bank's check, a slow load) still gets the full 15 s", async () => {
  for (const first of [115000, 180000, 5 * 60000]) {
    for (const ms of [2000, 5000, 10000, 14000]) {
      const r = await visit({ first, render: (w, at) => at(ms, () => confirm(w)) });
      assert.ok(r.booked, `loaded after ${first} ms, confirmed ${ms} ms later: ${JSON.stringify(r)}`);
    }
  }
});

test("minutes at the bank don't use up the time for the pages after it", async () => {
  const first = 3 * 60000, sixth = first + 5 * 2000;
  const r = await visit({ first, every: 2000, until: first + 60000, last: sixth,
                          render: (w, at, t) => { if (t >= sixth) at(3000, () => confirm(w)); } });
  assert.ok(r && r.booked, JSON.stringify(r));
});

test("pages that keep reloading after the bank still end as one unclear result", async () => {
  const first = 3 * 60000;
  const r = await visit({ first, every: 2500 });
  assert.match((r && r.failed) || "never reported", /unclear result/);
  assert.ok(r.t >= first + 110000 && r.t <= first + 150000, `after ${r.t} ms`);
});

test("a confirmation already there on the last look is booked", async () => {
  const r = await visit({ every: 14000, render: (w, at, t) => { if (t > 120000) confirm(w); } });
  assert.ok(r.booked, JSON.stringify(r));
});

test("a pending booking without a click time waits as before", async () => {
  const r = await visit({ clickedAt: null, render: (w, at) => at(14000, () => confirm(w)) });
  assert.ok(r.booked, JSON.stringify(r));
});
