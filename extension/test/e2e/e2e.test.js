// End-to-end, all on 127.0.0.1: fake OpenTable-like pages -> the real extension code (background.js,
// content.js, lib.js, sites/opentable.js; see harness.js) in jsdom -> the real tablewatch Python server.
//   find (no slots, then slots)  ->  alert  ->  rehearse (reaches the booking form, stops, never books).
// The server only ever runs in `alert` and `rehearse` mode; the fake form's Complete button is a trap.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const H = require("./harness.js");

const state = { dirs: [], fake: null, sink: null, server: null, browser: null };
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tw-e2e-"));
const dataDir = path.join(workDir, "data");  // shared by both server runs, like a restart
fs.mkdirSync(dataDir);

async function bootServer(mode) {
  state.server = await H.startServer({ mode, dataDir, webhook: state.sink.url, workDir });
  state.browser = new H.Browser({ serverPort: state.server.port, fakePort: state.fake.port });
  return state.server;
}
async function shutServer() {
  if (state.browser) state.browser.close();
  if (state.server) await state.server.stop();
  state.browser = state.server = null;
}
const diag = (srv) => `server log:\n${srv.log()}\nvisited: ${state.browser.visited.join(" ")}\nbar: ${state.browser.barText()}\n` +
  `page errors: ${state.browser.pageErrors.join(" | ")}\nconsole errors: ${state.browser.consoleErrors.join(" | ")}\nblocked: ${H.blocked.join(" ")}`;
const home = () => `${H.FAKE_ORIGIN}/`;
const status = () => state.server.get("/status");
async function watch() {  // open the fake home page, press Start
  await state.browser.navigate(home());
  await state.browser.start();
}

test.before(async () => {
  state.fake = await H.startFakeSite();
  state.sink = await H.startSink();
});
test.after(async () => {
  await shutServer();
  await state.fake.close();
  await state.sink.close();
  fs.rmSync(workDir, { recursive: true, force: true });
});
test.afterEach(async () => {
  // Nothing may have tried to leave 127.0.0.1 or the fake origin during the test.
  const refused = state.browser ? state.browser.refused.slice() : [];
  await shutServer();
  assert.deepEqual(H.blocked, [], "blocked network attempts");
  assert.deepEqual(refused, [], "refused page loads");
});

const DATE = H.tomorrowIn("America/Toronto");

test("alert mode, page with no tables: the check is reported and nothing is alerted", { timeout: 90000 }, async () => {
  state.fake.state.open = false;
  const srv = await bootServer("alert");
  assert.equal((await status()).mode, "alert");
  await watch();
  // The adapter keeps looking for slots for 15 s before giving up on a page.
  await H.waitUntil(() => /0 slots shown/.test(srv.log()), 40000, "the 'no slots' check in the server log")
    .catch((e) => { e.message += `\n${diag(srv)}`; throw e; });

  const log = srv.log();
  assert.match(log, /browser connected: extension v/);
  assert.match(log, /round start: 1 checks, mode=alert/);
  assert.match(log, new RegExp(`e2e-fake-restaurant ${DATE}: 0 slots shown \\[\\], 0 in window \\[\\]`));
  assert.doesNotMatch(log, /slot found|NOTIFY/);
  assert.deepEqual(state.sink.got, [], "no alert for an empty page");
  assert.equal(state.browser.completeClicks, 0);
  const plan = state.browser.visited[1];  // home, then the restaurant page the server's plan pointed at
  assert.match(plan, new RegExp(`/r/some-restaurant-toronto\\?covers=2&dateTime=${DATE}T19%3A00$`));
});

test("alert mode, tables open: 'found' becomes a logged + delivered alert, no booking attempted", { timeout: 60000 }, async () => {
  state.fake.state.open = true;
  const srv = await bootServer("alert");
  await watch();
  await H.waitUntil(() => state.sink.texts().some((t) => /Table open at e2e-fake-restaurant/.test(t)), 30000, "the alert at the webhook sink");

  const log = srv.log();
  assert.match(log, new RegExp(`e2e-fake-restaurant ${DATE}: 3 slots shown \\[18:30, 19:00, 19:30\\], 3 in window .* -> picked 19:00`));
  assert.match(log, /e2e-fake-restaurant \S+ 19:00: slot found \(alert mode\)/);
  assert.match(log, /NOTIFY \[p5\] Table open at e2e-fake-restaurant/);
  const text = state.sink.texts().find((t) => /Table open at/.test(t));
  assert.match(text, new RegExp(`/booking/details\\?rid=1&covers=2&datetime=${DATE}T19%3A00`));

  const st = await status();
  assert.equal(st.mode, "alert");
  assert.equal(st.last_event.type, "found");
  assert.deepEqual(st.booked, {});
  // alert mode never leaves the restaurant page
  assert.ok(state.browser.visited.every((u) => !u.includes("/booking/")), state.browser.visited.join("\n"));
  assert.equal(state.browser.completeClicks, 0);
  assert.equal(state.fake.state.completeHits, 0);
});

test("rehearse mode: walks to the booking form, ticks the terms box only, stops before Complete", { timeout: 90000 }, async () => {
  state.fake.state.open = true;
  state.sink.got.length = 0;
  const srv = await bootServer("rehearse");  // same data dir: a server restart with another mode
  assert.equal((await status()).mode, "rehearse");
  await watch();
  await H.waitUntil(() => state.sink.texts().some((t) => /Rehearsal OK: e2e-fake-restaurant/.test(t)), 45000, "the rehearsal alert at the webhook sink");

  const log = srv.log();
  assert.match(log, /round start: 1 checks, mode=rehearse/);
  assert.match(log, /picked 19:00/);
  assert.match(log, /booking form reached, confirm button FOUND/);
  assert.match(log, /ticked checkbox "I agree to the restaurant's terms and conditions"/);
  assert.doesNotMatch(log, /Sign me up/, "marketing opt-in must not be touched");
  assert.match(log, /REHEARSAL OK - stopped before confirming/);
  assert.doesNotMatch(log, /BOOKED|WRONG RESTAURANT|booking failed|script error/);

  const st = await status();
  assert.equal(st.mode, "rehearse");
  assert.equal(st.last_event.type, "rehearsed");
  assert.equal(st.last_event.slot, `${DATE}T19:00`);
  assert.deepEqual(st.booked, {}, "nothing in the bookings ledger");
  const ledger = path.join(dataDir, "booked.json");  // only written by a recorded booking
  assert.deepEqual(fs.existsSync(ledger) ? JSON.parse(fs.readFileSync(ledger, "utf8").trim() || "{}") : {}, {}, "ledger file on disk");

  // The page path: home -> restaurant -> the fake booking form, and it stopped there.
  const b = state.browser;
  assert.deepEqual(b.visited.map((u) => new URL(u).pathname), ["/", "/r/some-restaurant-toronto", "/booking/details"]);
  const form = b.window.document;
  assert.equal(form.getElementById("terms").checked, true);
  assert.equal(form.getElementById("marketing").checked, false);
  assert.equal(b.completeClicks, 0, "Complete button was clicked!");
  assert.equal(state.fake.state.completeHits, 0, "fake site saw a booking request!");
  assert.equal((await b.bg.send({ op: "load" })).st.pending ?? null, null, "no half-done booking left in the bot state");
  assert.deepEqual(b.pageErrors, []);
});

test("Stop while a page is still being checked: nothing more is reported, so no false 'stopped checking'", { timeout: 90000 }, async () => {
  state.fake.state.open = false;  // no slots: the bot keeps looking for 15 s, plenty of time to press Stop
  const srv = await bootServer("alert");
  await watch();
  await H.waitUntil(() => state.browser.visited.length === 2 && /checking e2e-fake-restaurant/.test(state.browser.barText()),
    20000, "the restaurant page check to start");
  await state.browser.start();  // the same button now says Stop
  await H.waitUntil(async () => (await status()).stopped, 5000, "the server to hear about Stop");
  await H.sleep(17000);  // past the slot wait, when the abandoned check resumes

  const st = await status();
  assert.equal(st.last_event.type, "stopped", JSON.stringify(st.last_event));
  assert.equal(st.stopped, true);  // false would arm the watchdog: "tablewatch stopped checking" 10 min later
  assert.doesNotMatch(srv.log(), /script error/);
  assert.match(state.browser.barText(), /stopped$/);
});

test("teardown: the server's whole process group (uv + python) is gone after stop()", async () => {
  const srv = await bootServer("alert");
  const { pid } = srv.child;
  assert.equal((await srv.get("/health")).ok, true);
  await shutServer();
  assert.ok(srv.child.exitCode !== null || srv.child.signalCode !== null, "child still running");
  // Signal 0 to the group only checks it exists. (Not a port probe: a parallel run may reuse the port.)
  await H.waitUntil(() => { try { process.kill(-pid, 0); return false; } catch (e) { return e.code === "ESRCH"; } }, 5000, `process group ${pid} to be gone`);
});

test("network guard: other hosts, http:// and explicit ports are refused before any request", async () => {
  const srv = await bootServer("alert");
  const b = state.browser;
  for (const u of ["https://www.opentable.com/", "http://tablewatch-e2e.opentable.com/", `${H.FAKE_ORIGIN}:${state.fake.port}/`,
    `http://127.0.0.1:${state.fake.port}/`, "https://tablewatch-e2e.opentable.com.evil.example/"]) {
    await assert.rejects(b.navigate(u), /harness refuses to load/, u);
  }
  assert.equal(b.visited.length, 0);
  assert.equal(b.refused.length, 5);
  b.refused.length = 0;  // expected here; afterEach checks it is otherwise empty
  await assert.rejects(fetch("https://www.opentable.com/"), /refuses to fetch/);
  await assert.rejects(fetch(`http://localhost:${srv.port}/health`), /refuses to fetch/);
  assert.equal(H.blocked.length, 2);
  H.blocked.length = 0;
  assert.ok(srv.port >= H.SERVER_PORTS[0] && srv.port <= H.SERVER_PORTS[1], `server port ${srv.port}`);
});
