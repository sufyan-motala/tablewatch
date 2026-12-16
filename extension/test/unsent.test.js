// node --test extension/test
const test = require("node:test");
const assert = require("node:assert/strict");
const TW = require("../lib.js");

const ev = (type, n) => ({ type, n });

test("capUnsent: under the cap just appends, without mutating", () => {
  const a = [ev("failed", 1)];
  const b = TW.capUnsent(a, ev("booked", 2), 3);
  assert.equal(a.length, 1);
  assert.deepEqual(b.map((e) => e.n), [1, 2]);
});

test("capUnsent: drops the oldest non-booked event first", () => {
  let q = [ev("booked", 1), ev("failed", 2), ev("failed", 3)];
  q = TW.capUnsent(q, ev("failed", 4), 3);
  assert.deepEqual(q.map((e) => e.n), [1, 3, 4]);
});

test("capUnsent: keeps booked events while anything else can go", () => {
  let q = [];
  for (let i = 0; i < 200; i++) q = TW.capUnsent(q, ev(i % 10 === 0 ? "booked" : "failed", i), 50);
  assert.equal(q.length, 50);
  assert.equal(q.filter((e) => e.type === "booked").length, 20);
});

test("capUnsent: all booked -> drops the oldest", () => {
  let q = [ev("booked", 1), ev("booked", 2)];
  q = TW.capUnsent(q, ev("booked", 3), 2);
  assert.deepEqual(q.map((e) => e.n), [2, 3]);
});

test("capUnsent: a full queue of booked events beats a new non-booked one", () => {
  let q = [ev("booked", 1), ev("booked", 2)];
  q = TW.capUnsent(q, ev("failed", 3), 2);
  assert.deepEqual(q.map((e) => e.n), [1, 2]);
});

test("withoutBooked: drops checks for targets with an unsent booked event", () => {
  const checks = [{ target: "a", date: "2027-01-01" }, { target: "b", date: "2027-01-01" }, { target: "a", date: "2027-01-02" }];
  const unsent = [{ type: "booked", target: "a" }, { type: "failed", target: "b" }];
  assert.deepEqual(TW.withoutBooked(checks, unsent).map((c) => c.target), ["b"]);
  assert.equal(TW.withoutBooked(checks, undefined).length, 3);
  assert.equal(TW.withoutBooked(checks, []).length, 3);
});
