// Past the page and time limits of a reload loop, a page at a URL not seen since the click still gets the full wait,
// for a bounded number of URLs. Synthetic pages and a faked clock only: nothing real is contacted or booked.
const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./load.js");

const ORIGIN = "https://www.opentable.com";
const pump = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

// Page `n` loads at url(n), `every` ms after the one before, with the pending booking kept. `render(window, at, n, t)`
// fills it. Returns the first report, with its time and page number, and the pending booking.
async function visit({ url, every, last = Infinity, render = () => {}, until = 20 * 60000 }) {
  const start = 4070908800000;
  let now = start, timers = [], report = null, n = 0, nextLoad = start + 1000;
  let saved = JSON.stringify({ target: "t", slot: "2099-01-02T19:30", restaurants: ["R"], clicked: true, notes: [] });
  const done = (r) => { report = report || { ...r, t: now - start, n }; };
  const open = () => {
    timers = [];  // the previous page is gone
    const { site, window } = load("booking-details.html", ORIGIN + url(++n));
    window.document.body.innerHTML = "<div>Please wait</div>";
    window.Date.now = () => now;
    const at = (ms, fn) => timers.push({ at: now + (Number(ms) || 0), fn });
    window.setTimeout = (fn, ms, ...a) => at(ms, () => fn(...a));
    render(window, at, n, now - start);
    const bot = { mode: "book", active: true, check: {}, pending: JSON.parse(saved), ui() {}, async event() {},
                  async save() { saved = JSON.stringify(bot.pending); },
                  failed: async (m) => done({ failed: m }), booked: async () => done({ booked: true }) };
    site.routeBooking(bot);
  };
  while (!report && now - start < until) {
    await pump();
    if (report) break;
    const next = timers.sort((a, b) => a.at - b.at)[0];
    if (!next || nextLoad <= next.at) { now = nextLoad; nextLoad = n + 1 >= last ? Infinity : nextLoad + every; open(); continue; }
    timers.shift();
    now = Math.max(now, next.at);
    next.fn();
  }
  return { ...report, pending: JSON.parse(saved) };
}
const confirm = (window) => { window.document.body.innerHTML = "<h1>Your booking is confirmed</h1>"; };

// 13 loads of one URL, 10 s apart, use up both limits (the next page is past them); then the page moves on to a new URL.
for (const ms of [1000, 14000]) {
  test(`a new URL after a long reload loop still gets the full wait: confirmation ${ms / 1000} s after load is booked`, async () => {
    const r = await visit({ url: (n) => (n <= 13 ? "/booking/processing" : "/booking/almost-there"), every: 10000, last: 14,
                            render: (w, at, n) => { if (n === 14) at(ms, () => confirm(w)); } });
    assert.ok(r.booked && r.n === 14, JSON.stringify(r));
  });
}

// The new URL's first page goes before it has confirmed: the same URL once more gets the full wait too.
for (const ms of [1000, 14000]) {
  test(`a new URL that reloads once before confirming: confirmation ${ms / 1000} s after the reload is booked`, async () => {
    const r = await visit({ url: (n) => (n <= 13 ? "/booking/processing" : "/booking/almost-there"), every: 10000, last: 15,
                            render: (w, at, n) => { if (n === 15) at(ms, () => confirm(w)); } });
    assert.ok(r.booked && r.n === 15, JSON.stringify(r));
  });
}

for (const every of [1000, 14000]) {
  test(`new URLs that each load twice (every ${every / 1000} s) still end as one unclear result`, async () => {
    const r = await visit({ url: (n) => `/booking/processing?try=${Math.ceil(n / 2)}`, every });
    assert.match(r.failed || "never reported", /unclear result/);
    assert.ok(r.t <= 6 * 60000, `after ${r.t} ms`);
    assert.ok(JSON.stringify(r.pending).length < 3000, `pending booking grew to ${JSON.stringify(r.pending).length}`);
  });
}

test("URLs loaded twice already get no new wait", async () => {
  const r = await visit({ url: (n) => (n % 2 ? "/booking/a" : "/booking/b"), every: 10000 });
  assert.match(r.failed || "never reported", /unclear result/);
  assert.ok(r.t >= 110000 && r.t <= 150000, `after ${r.t} ms`);
});

for (const every of [200, 1000, 10000, 14000]) {
  test(`a new URL on every reload (every ${every / 1000} s) still ends as one unclear result`, async () => {
    const r = await visit({ url: (n) => `/booking/processing?try=${n}`, every });
    assert.match(r.failed || "never reported", /unclear result/);
    assert.ok(r.t <= 5 * 60000, `after ${r.t} ms`);
    assert.ok(JSON.stringify(r.pending).length < 3000, `pending booking grew to ${JSON.stringify(r.pending).length}`);
  });
}
