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

test("triedLast: untried slots first in their order, then the one tried longest ago; input untouched", () => {
  const all = ["19:30", "19:00", "20:30", "18:00"].map((t) => slot(t));
  assert.deepEqual(times(TW.triedLast(all, { [`${D}T19:30`]: { at: 200 }, [`${D}T20:30`]: { at: 100 } })), ["19:00", "18:00", "20:30", "19:30"]);
  assert.deepEqual(times(TW.triedLast(all)), times(all));
  assert.deepEqual(times(all), ["19:30", "19:00", "20:30", "18:00"]);
});

test("failedLast: dates with a failed slot last, longest ago first; skips and other targets don't count; input untouched", () => {
  const check = (target, day) => ({ target, date: `2026-12-${day}` });
  const all = [check("a", 20), check("a", 21), check("a", 22), check("b", 20), check("b", 21)];
  const names = (cs) => cs.map((x) => x.target + x.date.slice(8));
  const failed = (at) => ({ at, failed: true });
  const tried = { a: { "2026-12-20T19:00": failed(100), "2026-12-20T19:30": failed(300), "2026-12-21T19:00": failed(200) },
                  b: { "2026-12-20T19:00": { at: 50, failed: false } } };
  assert.deepEqual(names(TW.failedLast(all, tried)), ["a22", "b20", "b21", "a21", "a20"]);
  assert.deepEqual(names(TW.failedLast(all)), names(all));
  assert.deepEqual(names(all), ["a20", "a21", "a22", "b20", "b21"]);
});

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

// ---- nameMatches: wrong-restaurant guard
// The old opentable.js logic, kept to show what it wrongly accepted.
const legacyMatches = (h, n) => { h = TW.norm(h); n = TW.norm(n);
  return h === n || h.includes(n) || n.includes(h) ||
    (n.split(" ")[0].length >= 4 && h.split(" ")[0] === n.split(" ")[0]); };

test("nameMatches: legacy logic accepted wrong restaurants (documents the bug)", () => {
  assert.equal(legacyMatches("Casa Nova", "Casa Bella"), true);
  assert.equal(legacyMatches("Barolo", "Bar"), true);
});

test("nameMatches: wrong restaurant rejected", () => {
  assert.equal(TW.nameMatches("Casa Nova", "Casa Bella"), false);
  assert.equal(TW.nameMatches("Barolo", "Bar"), false);
  assert.equal(TW.nameMatches("Bar", "Barolo"), false);
  assert.equal(TW.nameMatches("Bella", "Casa Bella"), false);
  assert.equal(TW.nameMatches("Casa", "Casa Bella"), false);
  assert.equal(TW.nameMatches("Casa Bella Nova Toronto Ontario Canada", "Casa Bella"), false);
  for (const [h, n] of [["Casa Bella", "Casa Bella Trattoria"], ["Casa Bella", "Casa Bella Nova"], ["Le Bar", "Le Bar Rouge"],
    ["Sushi Bar", "Sushi Bar Annex"], ["Momofuku Noodle Bar", "Momofuku Noodle"]]) {
    assert.equal(TW.nameMatches(h, n), false, `${h} vs ${n}`);
    assert.equal(TW.nameMatches(n, h), false, `${n} vs ${h}`);
  }
});

test("nameMatches: same restaurant and variants accepted", () => {
  assert.equal(TW.nameMatches("Casa Bella", "Casa Bella"), true);
  assert.equal(TW.nameMatches("CASA  BELLA!", "casa bella"), true);
  assert.equal(TW.nameMatches("Rôtisserie Léo's", "Rotisserie Leos"), true);
  assert.equal(TW.nameMatches("Rotisserie Leo's", "Rôtisserie Léo’s"), true);
  assert.equal(TW.nameMatches("Joe's", "Joes"), true);
  assert.equal(TW.nameMatches("Fish & Chips", "Fish and Chips"), true);
  assert.equal(TW.nameMatches("Some Restaurant", TW.stripSuffix("some restaurant toronto", "Toronto")), true);
  assert.equal(TW.nameMatches("The Keg", "Keg"), true);
  assert.equal(TW.nameMatches("The Grand Cafe", "Grand Cafe"), true);
});

test("nameMatches: short/empty never match", () => {
  assert.equal(TW.nameMatches("", ""), false);
  assert.equal(TW.nameMatches("Bar", ""), false);
  assert.equal(TW.nameMatches(null, "Casa Bella"), false);
  assert.equal(TW.nameMatches("Ab", "Ab"), false);
  assert.equal(TW.nameMatches("The", "The"), false);
});

test("stripSuffix: drops only a trailing city", () => {
  assert.equal(TW.stripSuffix("casa bella toronto", "Toronto"), "casa bella");
  assert.equal(TW.stripSuffix("casa bella", "Toronto"), null);
  assert.equal(TW.stripSuffix("toronto", "Toronto"), null);
  assert.equal(TW.stripSuffix("casa toronto bella", "Toronto"), null);
  assert.equal(TW.stripSuffix("casa bella new york", "New York"), "casa bella");
});
