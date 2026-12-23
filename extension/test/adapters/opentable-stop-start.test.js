// Stop (and Start) while one of the OpenTable adapter's booking steps is waiting: the old step must not click, report
// or route for the new rotation. Runs the real content.js and adapter in jsdom against the real background.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { load } = require("./load.js");
const { makeWorld } = require("../bgworld.js");

const ORIGIN = "https://www.opentable.com";
const PAGE = `${ORIGIN}/r/t`;
const FORM = `${ORIGIN}/booking/details`;
const SEATING = `${ORIGIN}/booking/seating-options`;
const CONTENT = fs.readFileSync(path.join(__dirname, "..", "..", "content.js"), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what) {
  for (const end = Date.now() + 5000; !fn(); await sleep(5)) assert.ok(Date.now() < end, `timed out waiting for ${what}`);
}
const check = { target: "t", date: "2099-01-02", url: PAGE, earliest: "00:00", latest: "23:59", preferred: "19:00" };
const plan = { mode: "rehearse", not_before: "", page_gap_ms: [60000, 60000], round_gap_ms: [60000, 60000], checks: [check] };
const pending = { target: "t", slot: "2099-01-02T19:00", href: PAGE, clicked: false, restaurants: ["Some Place"] };
const onPage = { plan, idx: 0, expect: 0 };
const onBooking = { plan, idx: 0, pending };
const SELECT = "<div><span>Standard</span><button>Select</button></div>";

// Opens the bot tab with state `st` on `url` with body `html`, and holds the `nth` call of `held`: "wait" (TW.waitFor),
// "sleep" (TW.sleep), "save" (the first one after the booking step starts) or a report type. The new rotation gets
// an empty plan. `clicks` counts clicks on the page's own buttons and checkboxes.
function open(ctx, { held, nth = 1, st, url, html }) {
  const waiting = [], events = [];
  let calls = 0, clicks = 0;
  const hold = (name) => (name === held && ++calls === nth ? new Promise((r) => waiting.push(r)) : null);
  const world = makeWorld({
    storage: { bot: { tabId: 1, armed: true, st: { armed: true, origin: ORIGIN, unsent: [], ...st } } },
    tabs: [{ id: 1, url }],
    server: async (p, body) => {
      if (p === "/plan") return { ...plan, checks: [] };
      if (p === "/event") {
        events.push(body.type);
        await hold(body.type);
      }
      return { ok: true };
    },
  });
  const { window } = load("restaurant-open.html", url);
  ctx.after(() => window.close());
  window.document.body.innerHTML = html;
  for (const el of window.document.querySelectorAll("button, input")) el.addEventListener("click", () => clicks++);
  const site = window.TW.siteFor(window.location);
  site.signedOut = () => false;
  const button = window.document.querySelector("button");  // the page's own: the bar adds another
  site.readSlots = () => ({ found: true, slots: [{ when: pending.slot, el: button }] });
  window.TW.waitFor = async (fn) => { await hold("wait"); return fn(); };
  window.TW.sleep = async () => { await hold("sleep"); };
  let opening = false;
  const openSlot = site.openSlot;
  site.openSlot = (slot, bot) => { opening = true; return openSlot(slot, bot); };
  window.chrome = { runtime: { id: "x", getManifest: () => ({ version: "0" }), onMessage: { addListener() {} },
    sendMessage: async (m) => {
      if (m.op === "save" && opening) await hold("save");
      return world.send(JSON.parse(JSON.stringify(m)), 1);
    } } };
  window.eval(CONTENT);
  const text = () => window.document.querySelector("#tablewatch-bar span")?.textContent || "";
  return {
    events, text, window, clicks: () => clicks, isWaiting: () => waiting.length > 0,
    press: () => window.document.querySelector("#tablewatch-bar button").click(),
    release: async () => { waiting.splice(0).forEach((r) => r()); await sleep(50); },
  };
}

const slot = { st: onPage, url: PAGE, html: "<button>7:00 PM</button>" };
const moved = (t) => t.window.history.pushState({}, "", "/booking/seating-options");

for (const [what, opts, after] of [
  ["the save before a slot click", { ...slot, held: "save" }],
  ["the wait for the booking page", { ...slot, held: "wait", nth: 2 }, moved],
  ["the new view's render", { ...slot, held: "sleep" }],
  ["the wait for seating options", { st: onBooking, url: SEATING, html: SELECT, held: "wait" }],
  ["the seating report", { st: onBooking, url: SEATING, html: SELECT, held: "seating" }],
  ["the wait for the Complete button", { st: onBooking, url: FORM, held: "wait",
    html: "<label><input type=checkbox> I agree to the terms</label><button>Complete reservation</button>" }],
  ["the pause after ticking a box", { st: onBooking, url: FORM, held: "sleep",  // the box ignores the click
    html: "<label><input type=checkbox onclick='return false'> I agree to the terms</label>" +
          "<label><input type=checkbox> I accept the policy</label><button>Complete reservation</button>" }],
  ["the booking page report", { st: onBooking, url: FORM, html: "", held: "booking_page" }],
]) {
  for (const restart of [true, false]) {
    test(`Stop${restart ? " and Start" : ""} during ${what}: the old booking step does nothing more`, async (ctx) => {
      const t = open(ctx, opts);
      // the click moves to the next view, so the step goes on to the render pause
      if (what === "the new view's render") t.window.document.querySelector("body > button").addEventListener("click", () => moved(t));
      await until(t.isWaiting, what);
      t.press();
      await until(() => t.events.includes("stopped"), "the stop report");
      if (restart) {
        t.press();
        await until(() => /next look in/.test(t.text()), `the new rotation (bar: ${t.text()})`);
      }
      const before = { events: [...t.events], clicks: t.clicks(), text: t.text() };
      after?.(t);
      await t.release();
      assert.deepEqual(t.events, before.events, "no more reports");
      assert.equal(t.clicks(), before.clicks, "no more clicks");
      assert.equal(t.text().replace(/\d+m \d+s/, ""), before.text.replace(/\d+m \d+s/, ""), "the bar");
    });
  }
}

// Controls: nothing replaced the run, so the steps carry on.
test("without Stop the slot is clicked", async (ctx) => {
  const t = open(ctx, { ...slot, held: "none" });
  await until(() => t.clicks() === 1, "the slot click");
});

test("without Stop the seating option is clicked", async (ctx) => {
  const t = open(ctx, { st: onBooking, url: SEATING, html: SELECT, held: "none" });
  await until(() => t.clicks() === 1, "the Select click");
});
