// node --test extension/test   (no dependencies; lib.js exports TW when loaded by Node)
const test = require("node:test");
const assert = require("node:assert/strict");
const TW = require("../lib.js");

const D = "2026-12-20";

test("mins", () => {
  assert.equal(TW.mins("00:00"), 0);
  assert.equal(TW.mins("19:30"), 1170);
  assert.equal(TW.mins("07:05"), 425);
});

test("parseTime: 12-hour times", () => {
  assert.equal(TW.parseTime("7:30 PM", D), `${D}T19:30`);
  assert.equal(TW.parseTime("7:30 pm", D), `${D}T19:30`);
  assert.equal(TW.parseTime("7:30 p.m.", D), `${D}T19:30`);
  assert.equal(TW.parseTime("7:30PM", D), `${D}T19:30`);
  assert.equal(TW.parseTime("12:00 AM", D), `${D}T00:00`);
  assert.equal(TW.parseTime("12:15 PM", D), `${D}T12:15`);
  assert.equal(TW.parseTime("9:05 am", D), `${D}T09:05`);
  assert.equal(TW.parseTime("Book 6:45 PM table", D), `${D}T18:45`);
});

test("parseTime: 24-hour times", () => {
  assert.equal(TW.parseTime("19:30", D), `${D}T19:30`);
  assert.equal(TW.parseTime("19 h 30", D), `${D}T19:30`);
  assert.equal(TW.parseTime("19h30", D), `${D}T19:30`);
  assert.equal(TW.parseTime("00:15", D), `${D}T00:15`);
  assert.equal(TW.parseTime("23:59", D), `${D}T23:59`);
});

test("parseTime: unmarked 7:30 is read as 24h, i.e. 07:30 (pinned behaviour)", () => {
  assert.equal(TW.parseTime("7:30", D), `${D}T07:30`);
});

test("parseTime: no time -> null", () => {
  assert.equal(TW.parseTime("", D), null);
  assert.equal(TW.parseTime("Notify me", D), null);
  assert.equal(TW.parseTime("25:00", D), null);
  assert.equal(TW.parseTime("Party of 2", D), null);
});

test("norm", () => {
  assert.equal(TW.norm("  Café  Rôtisserie!! "), "cafe rotisserie");
  assert.equal(TW.norm("Some-Restaurant, Toronto"), "some restaurant toronto");
  assert.equal(TW.norm(null), "");
  assert.equal(TW.norm(undefined), "");
});

const c = { date: D, earliest: "18:00", latest: "20:30", preferred: "19:30" };
const slot = (t, d = D) => ({ when: `${d}T${t}` });
const times = (xs) => xs.map((s) => s.when.slice(11));

test("filterSlots: keeps window inclusive, drops other dates, sorts by closeness to preferred", () => {
  const got = TW.filterSlots(
    [slot("17:45"), slot("18:00"), slot("20:30"), slot("20:45"), slot("19:00"), slot("19:30"), slot("19:00", "2026-12-21")],
    c, "2026-12-20T00:00");
  assert.deepEqual(times(got), ["19:30", "19:00", "20:30", "18:00"]);
});

test("filterSlots: drops slots before not_before", () => {
  const got = TW.filterSlots([slot("18:00"), slot("19:00"), slot("20:00")], c, `${D}T19:00`);
  assert.deepEqual(times(got), ["19:00", "20:00"]);
});

test("filterSlots: empty / nothing acceptable", () => {
  assert.deepEqual(TW.filterSlots([], c, ""), []);
  assert.deepEqual(TW.filterSlots([slot("12:00")], c, ""), []);
});

test("filterSlots: ties keep input order", () => {
  const got = TW.filterSlots([slot("19:00"), slot("20:00")], c, "");
  assert.deepEqual(times(got), ["19:00", "20:00"]);
});
