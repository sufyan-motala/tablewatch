// After the Complete click the confirmation text may render several seconds after the URL changed. It must
// still be reported as booked (once), and nothing else may be taken for it. The page's clock is faked
// (setTimeout, Date.now, performance.now), so the adapter's real waits run in full, in no time.
// Synthetic fixtures only, no network: nothing real is contacted or booked.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { load } = require("./load.js");
const { makeWorld, flush } = require("../bgworld.js");

const ORIGIN = "https://www.opentable.com";
const DETAILS = `${ORIGIN}/booking/details`;
const NEXT = "/booking/processing";  // says nothing about the outcome
const COMPLETE = "[data-test='complete-reservation-button']";
const CONFIRMED = "Your booking is confirmed";
const WAITING = /wait.*confirm/i;
const UNCLEAR = /unclear result/;
const SIGN_IN = /sign in again/;
// Longest a wait may take before the outcome is reported, and "promptly".
const GIVE_UP_MS = 60000, PROMPT_MS = 2500;

// ---------------------------------------------------------------- fake clock
function makeClock() {
  const start = Date.now();
  let now = start, seq = 0;
  let timers = [];
  const clock = {
    get t() { return now - start; },
    throttle: 0,  // least delay of the page's timers, as in a background tab; the script's own at() is exempt
    at(ms, fn, owner = null) { timers.push({ id: ++seq, at: now + Math.max(0, Number(ms) || 0), fn, owner }); return seq; },
    install(window) {
      window.setTimeout = (fn, ms, ...a) => clock.at(Math.max(Number(ms) || 0, clock.throttle), () => fn(...a), window);
      window.clearTimeout = (id) => { timers = timers.filter((t) => t.id !== id); };
      window.Date.now = () => now;
      window.performance.now = () => now - start;
    },
    drop(window) { timers = timers.filter((t) => t.owner !== window); },  // the page is gone
    // Let `ms` pass, or stop earlier once `done()`.
    async run(ms, done = () => false) {
      const end = now + ms;
      for (;;) {
        await flush();
        if (done()) return;
        const next = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
        if (!next) { now = end; return; }
        timers.splice(timers.indexOf(next), 1);
        now = Math.max(now, next.at);
        next.fn();
      }
    },
  };
  return clock;
}

function addLine(window, text, tag = "p") {
  const el = window.document.createElement(tag);
  el.textContent = `\n${text}\n`;
  window.document.body.append(el);
  return el;
}
const push = (window, to) => window.history.pushState({}, "", to);

// ---------------------------------------------------------------- the adapter with a stub bot
function setup({ url = DETAILS, pending = {}, body } = {}) {
  const { site, window } = load("booking-details.html", url);
  const clock = makeClock();
  clock.install(window);
  if (body !== undefined) window.document.body.innerHTML = body;
  const reports = [], bar = [], reportedAfterDrop = [];
  const report = (r) => { reports.push({ ...r, t: clock.t }); if (bot.pending !== first) reportedAfterDrop.push(r); };
  const bot = {
    mode: "book", active: true, check: {},
    pending: { target: "t", slot: "2099-01-02T19:30", href: `${DETAILS}?x=1`, restaurants: ["Some Restaurant"], ...pending },
    ui(text) { bar.push({ text, t: clock.t }); }, async go() {}, brokenPage: () => null, handleBroken() {}, async save() {}, async event() {},
    async confirming() { bot.pending.clicked = true; return bot.active; },
    failed: async (m) => report({ failed: m }),
    booked: async (href) => report({ booked: href }),
    skip: async () => report({ skipped: true }),
    rehearsed: async () => report({ rehearsed: true }),
    route: async () => report({ routed: window.location.pathname }),
  };
  const first = bot.pending;
  const t = { site, window, clock, bot, reports, reportedAfterDrop, bar, clicks: 0, clickedAt: null, limit: GIVE_UP_MS * 2, onClick() {} };
  // Delegated: counts a click on any Complete button, also one rendered later.
  window.document.addEventListener("click", (e) => {
    if (!e.target.closest(COMPLETE)) return;
    t.clicks++;
    t.clickedAt = clock.t;
    t.onClick();
  }, true);
  t.run = async () => {
    let done = false, error = null;
    const p = site.routeBooking(bot);
    Promise.resolve(p).then(() => { done = true; }, (e) => { done = true; error = e; });
    await clock.run(t.limit, () => done);
    if (error) throw error;
    assert.ok(done, "routeBooking never ended");
    await clock.run(t.limit / 2);  // anything reported afterwards would be a second report
    return reports[0];
  };
  return t;
}

// Both ways to the page after the click. `script(t, at)` runs when that page opens; at(ms, fn) is relative to it.
const WAYS = {
  "in-page navigation": (script, { to = NEXT, notes = [], keepForm = false } = {}) => {
    const t = setup();
    for (const n of notes) addLine(t.window, n);
    t.onClick = () => {
      t.opened = t.clock.t;
      push(t.window, to);
      if (!keepForm) t.window.document.body.innerHTML = "<div>Please wait</div>";
      script(t, (ms, fn) => t.clock.at(ms, fn));
    };
    t.wantClicks = 1;
    return t;
  },
  "full page load": (script, { to = NEXT, notes = [] } = {}) => {
    const t = setup({ url: ORIGIN + to, pending: { clicked: true, notes }, body: "<div>Please wait</div>" });
    t.opened = 0;
    script(t, (ms, fn) => t.clock.at(ms, fn));
    t.wantClicks = 0;
    return t;
  },
};
async function outcome(t) {
  const r = await t.run();
  assert.equal(t.reports.length, 1, `exactly one report: ${JSON.stringify(t.reports)}`);
  assert.equal(t.clicks, t.wantClicks, "Complete clicks");
  return { ...r, after: r.t - t.opened };
}
// A background tab: every timer of the page fires at least a minute after it was set.
function throttled(t) {
  t.clock.throttle = 60000;
  t.limit = 60 * 60000;
  return t;
}
const assertBooked = (r, what = "") => assert.ok(r.booked, `${what}: not booked: ${JSON.stringify(r)}`);
const assertUnclear = (r, what = "") => assert.match(r.failed || JSON.stringify(r), UNCLEAR, what);

for (const [way, open] of Object.entries(WAYS)) {
  // ---------------------------------------------------------------- 1. slow confirmation
  for (const ms of [3000, 8000, 14000]) {
    test(`${way}: confirmation text ${ms / 1000} s later -> booked`, async () => {
      const r = await outcome(open((t, at) => at(ms, () => addLine(t.window, "Reservation confirmed", "h1"))));
      assertBooked(r);
      assert.equal(r.booked, ORIGIN + NEXT);
      assert.ok(r.after >= ms && r.after <= ms + PROMPT_MS, `reported ${r.after} ms after the page opened`);
    });
  }

  test(`${way}: text already there -> booked promptly`, async () => {
    const r = await outcome(open((t) => addLine(t.window, "Reservation confirmed", "h1")));
    assertBooked(r);
    assert.ok(r.after <= PROMPT_MS, `took ${r.after} ms`);
  });

  test(`${way}: a confirmation URL without any text -> booked promptly`, async () => {
    const r = await outcome(open(() => {}, { to: "/booking/view/1" }));
    assertBooked(r);
    assert.ok(r.after <= PROMPT_MS, `took ${r.after} ms`);
  });

  test(`${way}: the URL becomes a confirmation URL during the wait -> booked`, async () => {
    const r = await outcome(open((t, at) => at(6000, () => push(t.window, "/booking/view/1"))));
    assertBooked(r);
    assert.equal(r.booked, `${ORIGIN}/booking/view/1`);
  });

  test(`${way}: text never comes -> one 'unclear result', after waiting about 15 s`, async () => {
    const r = await outcome(open(() => {}));
    assertUnclear(r);
    assert.match(r.failed, /\/booking\/processing/);
    assert.ok(r.after >= 10000, `gave up after only ${r.after} ms`);
    assert.ok(r.after <= 30000, `gave up only after ${r.after} ms`);
  });

  test(`${way}: sign-in page -> 'sign in again'`, async () => {
    const r = await outcome(open((t) => addLine(t.window, "Sign in"), { to: "/authenticate/login" }));
    assert.match(r.failed, SIGN_IN);
  });

  test(`${way}: moves on to a sign-in page during the wait -> 'sign in again'`, async () => {
    const r = await outcome(open((t, at) => at(4000, () => push(t.window, "/authenticate/login"))));
    assert.match(r.failed, SIGN_IN);
  });

  // Signing in has confirmations of its own ("You're all set!", /authenticate/confirm-code): never a booking.
  test(`${way}: confirmation wording on a sign-in page -> 'sign in again', not booked`, async () => {
    for (const text of ["You're all set!", CONFIRMED, "Reservation confirmed"]) {
      for (const ms of [0, 8000, 14900]) {
        const r = await outcome(open((t, at) => at(ms, () => addLine(t.window, text, "h1")), { to: "/authenticate/login" }));
        assert.match(r.failed || "booked", SIGN_IN, `${text} after ${ms} ms`);
      }
      const r = await outcome(open((t) => addLine(t.window, text, "h1"), { to: "/authenticate/login" }));
      assert.match(r.failed || "booked", SIGN_IN, `${text} already there`);
    }
  });

  test(`${way}: a sign-in URL with "confirm" in it -> 'sign in again', not booked`, async () => {
    const CODE = "/authenticate/confirm-code";
    for (const [from, ms] of [[CODE, 0], ["/authenticate/login", 8000], [NEXT, 8000]]) {
      const r = await outcome(open((t, at) => at(ms, () => push(t.window, CODE)), { to: from }));
      assert.match(r.failed || "booked", SIGN_IN, `from ${from}`);
    }
  });

  test(`${way}: through a sign-in page to the booking's own page -> booked`, async () => {
    const r = await outcome(open((t, at) => at(3000, () => push(t.window, "/booking/view/1")), { to: "/authenticate/login" }));
    assertBooked(r);
    assert.equal(r.booked, `${ORIGIN}/booking/view/1`);
  });

  // Signed in within the wait, and on to a page that greets the account: that says nothing about the booking.
  const signIn = (to, text) => open((t, at) => at(3000, () => {
    push(t.window, to);
    t.window.document.body.innerHTML = "";
    if (text) addLine(t.window, text, "h1");
  }), { to: "/authenticate/start" });

  test(`${way}: signed in, then "You're all set" or an account URL -> 'sign in again', not booked`, async () => {
    for (const [to, text] of [["/", "You're all set, Sam!"], ["/", "You\u2019re all set!"], [NEXT, "You're all set, Sam!"],
                              ["/account/confirm-email", null], ["/", null]]) {
      assert.match((await outcome(signIn(to, text))).failed || "booked", SIGN_IN, `${to} ${text}`);
    }
  });

  test(`${way}: signed in, then wording or a URL of the booking -> booked`, async () => {
    for (const [to, text] of [[NEXT, "Reservation confirmed"], ["/", CONFIRMED], ["/booking/confirmation", null],
                              [NEXT, "You're all set, Sam! Your reservation is confirmed."]]) {
      assertBooked(await outcome(signIn(to, text)), `${to} ${text}`);
    }
  });

  test(`${way}: the form comes back during the wait -> not clicked again, one report, not booked`, async () => {
    const form = `<h2>Some Restaurant</h2><button ${COMPLETE.slice(1, -1)}>Complete reservation</button>`;
    const r = await outcome(open((t, at) => at(4000, () => { push(t.window, "/booking/details"); t.window.document.body.innerHTML = form; })));
    assert.ok(r.failed, JSON.stringify(r));
  });

  // ---------------------------------------------------------------- 2. pending gone, replaced, or bot stopped
  test(`${way}: bot stopped during the wait -> the late confirmation is still booked, once`, async () => {
    const r = await outcome(open((t, at) => {
      at(3000, () => { t.bot.active = false; });
      at(9000, () => addLine(t.window, CONFIRMED));
    }));
    assertBooked(r);
  });

  for (const [what, next] of [["gone", null], ["replaced", { target: "u", slot: "2099-01-03T19:30", restaurants: ["Other"], clicked: false }]]) {
    for (const [ending, end] of [
      ["the text shows", (t) => addLine(t.window, "Reservation confirmed", "h1")],
      ["a sign-in page shows", (t) => push(t.window, "/authenticate/login")],
      ["nothing shows", () => {}],
    ]) {
      test(`${way}: pending booking ${what} during the wait, then ${ending} -> nothing reported`, async () => {
        const t = open((t, at) => {
          at(3000, () => { t.bot.pending = next; });
          at(6000, () => end(t));
        });
        await t.run();
        assert.deepEqual(t.reports, []);
        assert.equal(t.clicks, t.wantClicks);
      });
    }
  }

  // "right after the URL changes": the first second, whatever the page goes on to show.
  for (const [what, next] of [["dropped", null], ["replaced", { target: "u", slot: "2099-01-03T19:30", restaurants: ["Other"], clicked: false }]]) {
    for (const [ending, to, end] of [
      ["the text is already there", NEXT, (t) => addLine(t.window, "Reservation confirmed", "h1")],
      ["the text shows later", NEXT, (t, at) => at(1500, () => addLine(t.window, "Reservation confirmed", "h1"))],
      ["it is a confirmation URL", "/booking/view/1", () => {}],
      ["it is a sign-in page", "/authenticate/login", () => {}],
      ["nothing shows", NEXT, () => {}],
    ]) {
      test(`${way}: pending booking ${what} within a second of the URL change, ${ending} -> nothing reported from then on, no error`, async () => {
        const wrong = [];
        for (const ms of [0, 100, 300, 500, 700, 900, 990]) {
          const t = open((t, at) => { at(ms, () => { t.bot.pending = next; }); end(t, at); }, { to });
          try { await t.run(); } catch (e) { wrong.push(`${ms} ms: threw ${e.message}`); }
          // The outcome may have been reported before the booking went, while it was still pending; never after.
          const bad = t.reports.filter((r) => r.t > t.opened + ms || !r.booked && !SIGN_IN.test(r.failed));
          if (bad.length || t.reportedAfterDrop.length || t.reports.length > 1) wrong.push(`${ms} ms: ${JSON.stringify(t.reports)}`);
          assert.equal(t.clicks, t.wantClicks);
        }
        assert.deepEqual(wrong, []);
      });
    }
  }

  // ---------------------------------------------------------------- throttled background tab
  test(`${way}, throttled tab: a confirmation rendered during the wait -> booked, once`, async () => {
    for (const ms of [0, 1000, 5000, 14000]) {
      assertBooked(await outcome(throttled(open((t, at) => at(ms, () => addLine(t.window, CONFIRMED, "h1"))))), `after ${ms} ms`);
    }
  });

  test(`${way}, throttled tab: no confirmation -> one 'unclear result'`, async () => {
    assertUnclear(await outcome(throttled(open(() => {}))));
  });

  // ---------------------------------------------------------------- 3. wording
  test(`${way}: every confirmation wording is recognised when it renders late`, async () => {
    for (const text of [
      "Your booking is confirmed", "Your reservation is confirmed", "Reservation confirmed", "Booking confirmed",
      "You're all set", "You\u2019re all set!", "YOUR BOOKING IS CONFIRMED", "Your  booking is\u00a0confirmed!",
      "Your booking is confirmed for Fri, Jan 2 at 7:30 PM",
      "Your reservation has been confirmed", "Your booking has been confirmed.", "Your reservation is now confirmed!",
      "Your booking is now confirmed", "Your reservation has now been confirmed", "Reservation has been confirmed",
      "R\u00e9servation confirm\u00e9e", "R\u00c9SERVATION CONFIRM\u00c9E", "R\u00e9servation confirm\u00e9e\u00a0!",
      "Votre r\u00e9servation est confirm\u00e9e", "Votre r\u00e9servation a \u00e9t\u00e9 confirm\u00e9e.",
      "Votre r\u00e9servation a bien \u00e9t\u00e9 confirm\u00e9e", "Votre r\u00e9servation est maintenant confirm\u00e9e",
    ]) {
      assertBooked(await outcome(open((t, at) => at(5000, () => addLine(t.window, text)))), text);
    }
  });

  for (const text of [CONFIRMED, "Your reservation is confirmed", "Reservation confirmed", "Booking confirmed", "You're all set"]) {
    test(`${way}: "${text}" already on the page -> booked promptly`, async () => {
      const r = await outcome(open((t) => addLine(t.window, text)));
      assertBooked(r);
      assert.ok(r.after <= PROMPT_MS, `took ${r.after} ms`);
    });
  }

  // ---------------------------------------------------------------- 4. no false confirmations
  test(`${way}: conditional wording and questions shown during the wait don't count`, async () => {
    for (const text of NOT_CONFIRMED) {
      assertUnclear(await outcome(open((t, at) => at(5000, () => addLine(t.window, text)))), text);
    }
  });

  test(`${way}: a real confirmation next to conditional wording in another sentence counts`, async () => {
    for (const text of STILL_CONFIRMED) {
      assertBooked(await outcome(open((t, at) => at(5000, () => addLine(t.window, text)))), text);
    }
  });

  test(`${way}: conditional wording first, the real confirmation later -> booked when the real one shows`, async () => {
    const r = await outcome(open((t, at) => {
      at(2000, () => addLine(t.window, "Once your booking is confirmed, you can add guests."));
      at(9000, () => addLine(t.window, CONFIRMED));
    }));
    assertBooked(r);
    assert.ok(r.after >= 9000, `booked at ${r.after} ms, before the real confirmation`);
  });

  test(`${way}: a line of the form that shows again during the wait doesn't count`, async () => {
    for (const note of ["Reservation confirmed by text message only.", "Your booking is confirmed by text message only.", CONFIRMED]) {
      assertUnclear(await outcome(open((t, at) => at(5000, () => addLine(t.window, note)), { notes: [note] })), note);
    }
  });

  test(`${way}: a line of the form shown again, then a new confirmation -> booked`, async () => {
    const note = "Your booking is confirmed by text message only.";
    const r = await outcome(open((t, at) => {
      at(2000, () => addLine(t.window, note));
      at(8000, () => addLine(t.window, CONFIRMED, "h1"));
    }, { notes: [note] }));
    assertBooked(r);
    assert.ok(r.after >= 8000);
  });

  // A re-render can hold the old and the new copy of a line for a moment. The page is looked at every
  // 400 ms, so 390 ms is seen at most once; the start is shifted so that some of them are seen.
  for (const [when, starts] of [
    ["during the wait", [0, 1000, 2000, 3000, 5000, 5050, 5100, 5150, 5200, 5250, 5300, 5350, 9000, 13000]],
    ["as the wait ends", Array.from({ length: 41 }, (_, i) => 14500 + 50 * i)],  // the last look is a single look too
  ]) {
    test(`${way}: a line of the form briefly shown twice ${when} doesn't count`, async () => {
      const wrong = [];
      for (const start of starts) {
        const r = await outcome(open((t, at) => {
          if (way === "full page load") addLine(t.window, CONFIRMED);
          at(start, () => { const copy = addLine(t.window, CONFIRMED); at(390, () => copy.remove()); });
        }, { notes: [CONFIRMED], keepForm: true }));
        if (!UNCLEAR.test(r.failed || "")) wrong.push(start);
      }
      assert.deepEqual(wrong, [], "reported as booked when shown twice from these times (ms)");
    });
  }

  test(`${way}: a line of the form shown twice for 900 ms doesn't count`, async () => {
    const wrong = [];
    for (let start = 3000; start < 3400; start += 50) {
      const r = await outcome(open((t, at) => {
        if (way === "full page load") addLine(t.window, CONFIRMED);
        at(start, () => { const copy = addLine(t.window, CONFIRMED); at(900, () => copy.remove()); });
      }, { notes: [CONFIRMED], keepForm: true }));
      if (!UNCLEAR.test(r.failed || "")) wrong.push(start);
    }
    assert.deepEqual(wrong, []);
  });

  test(`${way}: a line of the form briefly shown twice, several times over, doesn't count`, async () => {
    for (const shift of [0, 100, 200, 300]) {
      assertUnclear(await outcome(open((t, at) => {
        if (way === "full page load") addLine(t.window, CONFIRMED);
        for (const start of [3000, 5000, 7000, 9000]) {
          at(start + shift, () => { const copy = addLine(t.window, CONFIRMED); at(390, () => copy.remove()); });
        }
      }, { notes: [CONFIRMED], keepForm: true })), `shift ${shift}`);
    }
  });

  test(`${way}: a lasting second copy of a line of the form counts`, async () => {
    for (const ms of [0, 5000, 5200, 12000]) {
      const r = await outcome(open((t, at) => {
        if (way === "full page load") addLine(t.window, CONFIRMED);
        at(ms, () => addLine(t.window, CONFIRMED, "h1"));
      }, { notes: [CONFIRMED], keepForm: true }));
      assertBooked(r, `from ${ms} ms`);
      assert.ok(r.after >= ms && r.after <= ms + PROMPT_MS, `took ${r.after - ms} ms`);
    }
  });

  test(`${way}: the bar says it waits for the confirmation; the same text on the page doesn't count`, async () => {
    let t = open(() => {});
    assertUnclear(await outcome(t));
    const during = t.bar.filter((b) => b.t >= t.opened && b.t <= t.opened + 3000 && WAITING.test(b.text));
    assert.ok(during.length, `bar: ${JSON.stringify(t.bar)}`);
    const said = during[0].text;
    t = open((t, at) => at(2000, () => addLine(t.window, said)));
    assertUnclear(await outcome(t), said);
  });
}

const NOT_CONFIRMED = [
  "Once your booking is confirmed, you can add guests.",
  "When your booking is confirmed we'll email you.",
  "We'll email you when your booking is confirmed.",
  "After your booking is confirmed you can cancel online.",
  "Please keep this page open while your booking is confirmed.",
  "Please wait until your booking is confirmed.",
  "Until your booking is confirmed, don't close this page.",
  "Once your reservation is confirmed, you can add guests.",
  "Your booking is confirmed once you verify your phone number.",
  "Your booking is confirmed when the restaurant replies.",
  "Your booking is confirmed if you get an email from us.",
  "Your booking is confirmed only after you pay the deposit.",
  "Your booking is confirmed after you pay the deposit.",
  "Your booking is confirmed only when the restaurant replies.",
  "Your booking is confirmed only if the restaurant replies.",
  "Your reservation is confirmed once you verify your phone number.",
  "Is your booking confirmed?",
  "Is your reservation confirmed?",
  "Your booking is confirmed?",
  "Your booking is not confirmed.",
  "No booking is confirmed until you receive our email.",
  "A booking is confirmed, once the deposit is paid",
  "Your booking is confirmed (once you pay)",
  "Your booking is confirmed - once you pay the deposit",
  "Your booking is confirmed upon receipt of the deposit",
  "Your booking is confirmed subject to payment of the deposit",
  "Your booking is confirmed, subject to availability",
  "Your booking is confirmed provided that you pay the deposit",
  "Your booking is confirmed, provided that you pay the deposit",
  "Please make sure your booking is confirmed before travelling.",
  "You will receive an email saying your booking is confirmed.",
  "Upon payment of the deposit, your booking is confirmed.",
  "Subject to availability, your booking is confirmed.",
  "Provided the deposit is paid, your booking is confirmed.",
  "Reservation Confirmed Once You Pay The Deposit",
  "RESERVATION CONFIRMED ONCE YOU PAY THE DEPOSIT",
  "Once your reservation has been confirmed, you can add guests.",
  "We'll email you when your booking has been confirmed.",
  "You will receive an email saying your reservation has been confirmed.",
  "Please make sure your reservation has been confirmed before travelling.",
  "No reservation has been confirmed yet.",
  "Your reservation has not been confirmed.",
  "Your reservation is not yet confirmed.",
  "Has your reservation been confirmed?",
  "Your reservation has been confirmed?",
  "Your reservation has been confirmed ?",
  "Your reservation is now confirmed once you pay the deposit",
  "Your booking is now confirmed, subject to availability",
  "Your reservation has been confirmed only when the restaurant replies.",
  "Upon payment of the deposit, your reservation is now confirmed.",
  "Pre-booking has been confirmed by phone only",
  "Pre-booking is confirmed by phone only",
  "Une fois votre réservation confirmée, vous pouvez ajouter des invités.",
  "Une fois la réservation confirmée, l'acompte n'est pas remboursable.",
  "Une fois l'acompte payé, votre réservation est confirmée.",
  "Lorsque votre réservation est confirmée, vous recevez un courriel.",
  "Nous vous écrirons dès que votre réservation est confirmée.",
  "Dès réception de l'acompte, votre réservation est confirmée.",
  "Après paiement, votre réservation est confirmée.",
  "S'il reste une table, votre réservation est confirmée.",
  "S’il reste une table, votre réservation est confirmée.",
  "Sous réserve de disponibilité, votre réservation est confirmée.",
  "À condition de payer l'acompte, votre réservation est confirmée.",
  "Votre réservation est confirmée si le restaurant répond.",
  "Votre réservation est confirmée après paiement de l'acompte.",
  "Votre réservation est confirmée uniquement après paiement.",
  "Réservation confirmée une fois l'acompte payé",
  "Réservation confirmée, sous réserve de disponibilité",
  "Réservation confirmée (à réception de l'acompte)",
  "Réservation Confirmée Une Fois L'acompte Payé",
  "Votre réservation est confirmée dès le paiement de l'acompte",
  "Votre réservation est confirmée dès paiement de l'acompte",
  "Votre réservation est confirmée dès le règlement de l'acompte",
  "En cas de paiement, votre réservation est confirmée",
  "Votre réservation est confirmée dès lors que l'acompte est payé",
  "Votre réservation est confirmée dès l’acompte payé",
  "Votre réservation est confirmée dès que l'acompte est payé",
  "Votre réservation est confirmée à la réception de l'acompte",
  "À la réception de l'acompte, votre réservation est confirmée",
  "Aussitôt l'acompte payé, votre réservation est confirmée",
  "Votre réservation est confirmée aussitôt l'acompte payé",
  "Votre réservation est confirmée lorsque le restaurant répond",
  "Votre réservation est confirmée quand le restaurant répond",
  "Votre réservation est confirmée, en attente du paiement",
  "Votre réservation est confirmée seulement par le restaurant",
  "Votre réservation est confirmée sauf avis contraire",
  "Votre réservation est confirmée en cas de paiement",
  "Votre réservation est confirmée moyennant un acompte",
  "Votre réservation est confirmée pourvu que l'acompte soit payé",
  "Si l'acompte est payé, votre réservation est confirmée.",
  "Quand l'acompte est payé, votre réservation est confirmée.",
  "Sauf avis contraire, votre réservation est confirmée.",
  "Pre\u2011booking has been confirmed by phone",
  "Votre réservation est confirmée ?",
  "Réservation confirmée\u00a0?",
  "Votre réservation a-t-elle été confirmée ?",
  "Votre réservation n'est pas confirmée.",
  "Votre réservation n'a pas été confirmée.",
  "Réservation non confirmée",
  "Aucune réservation confirmée",
  "Vos réservations confirmées",
  "Pré-réservation confirmée par téléphone",
  "Vous recevrez un courriel : « Réservation confirmée »",
  "You will get an email: « Your booking is confirmed »",
  "Chez Sam, si l'acompte est payé : réservation confirmée",
  "Votre réservation confirmée sera envoyée par courriel.",
  "Votre réservation confirmée ne peut être annulée que 24 h à l'avance.",
  "Réservation confirmée sous 24 h",
  "Réservation confirmée (sous 24h)",
  "Votre réservation est confirmée sous 48 heures.",
  "Votre réservation est confirmée sous 24 à 48\u00a0h",
  "Votre réservation est confirmée sous 2 jours",
  "Sous 24 h, votre réservation est confirmée.",
  "Réservation confirmée dans les 24 h",
  "Réservation confirmée (dans les 24 h)",
  "Votre réservation est confirmée dans un délai de 24 h",
  "Votre réservation est confirmée dans les prochaines 24 heures",
  "Votre réservation est confirmée dans les 24 prochaines heures",
  "Votre réservation est confirmée dans 24 h",
  "Réservation confirmée d'ici 24 h",
  "Votre réservation est confirmée d’ici 24 à 48 h",
  "Dans les 24 h, votre réservation est confirmée",
  "Dans un délai de 24 h, votre réservation est confirmée",
  "D'ici 24 h, votre réservation est confirmée",
  "Votre réservation est confirmée tant que l'acompte est payé",
  "Votre réservation est confirmée, tant qu'un acompte est payé",
  "Tant que l'acompte est payé, votre réservation est confirmée",
  "Votre réservation est confirmée (après paiement)",
  "Votre réservation est confirmée, après paiement de l'acompte",
  "Votre réservation est confirmée, après le versement de l'acompte",
  "Votre réservation est confirmée (après la validation du paiement)",
  "Votre réservation est confirmée dès validation du paiement",
  "Votre réservation est confirmée dès la validation du paiement",
  "Votre réservation est confirmée sous 1 semaine",
  "Votre réservation est confirmée sous 2 semaines",
  "Votre réservation est confirmée dans les 30 minutes",
  "Votre réservation est confirmée sous 30 min",
];
const STILL_CONFIRMED = [
  "Your booking is confirmed. Once your booking is confirmed, you can add guests.",
  "Your booking is confirmed! When you arrive, ask for the host.",
  "Your booking is confirmed. If you need to cancel, call us.",
  "Once you arrive, check in with the host. Your booking is confirmed.",
  "Once your booking is confirmed, we email you. Your booking is confirmed.",
  "Need to change it? Your booking is confirmed.",
  "Your booking is confirmed. Need to change it?",
  "Booking is confirmed!",
  "Thanks, Sam! Your booking is confirmed.",
  "Great news, your booking is confirmed",
  "Your booking is confirmed, if you need to cancel call us",
  "Your reservation is confirmed for 7:30 PM",
  "While We Were Young: booking confirmed",
  "Newcastle upon Tyne: reservation confirmed",
  "The Dirty Duck, Stratford-upon-Avon: booking confirmed",
  "Based on the details provided, your reservation is confirmed",
  "Subject to our cancellation policy, your reservation is confirmed for 7:30 PM",
  "Your reservation is confirmed until 7:45 PM, then the table is released",
  "Your reservation is confirmed - once you arrive, check in with the host",
  "Reservation confirmed, pending charges will drop off your card in 3 days",
  "Reservation confirmed When you arrive, ask for the host.",
  "Reservation Confirmed When you arrive, ask for the host.",
  "RESERVATION CONFIRMED If you need to cancel, call us.",
  "Reservation confirmed When Sam arrives, ask for the host.",
  "You're all set Once you arrive, check in with the host.",
  "You're all set when you arrive",
  "Your booking is confirmed After you arrive, check in with the host.",
  "Your reservation has been confirmed. Once your reservation has been confirmed, you can add guests.",
  "Thanks, Sam! Your reservation has been confirmed.",
  "Great news, your booking is now confirmed for 7:30 PM",
  "Your reservation has been confirmed, if you need to cancel call us",
  "Your reservation has been confirmed When you arrive, ask for the host.",
  "Merci, Sam ! Votre réservation est confirmée.",
  "Chez Sam : réservation confirmée",
  "Chez Si Bon : réservation confirmée",
  "Great news-your booking is confirmed",
  "Great news\u2011your reservation has been confirmed",
  "Bonne nouvelle-votre réservation est confirmée",
  "Réservation confirmée pour cet après-midi, 2 personnes",
  "Cet après-midi, votre réservation est confirmée",
  "Votre réservation est confirmée dès maintenant",
  "Votre réservation est confirmée, en cas de retard, appelez-nous",
  "Votre réservation est confirmée dès 19 h",
  "Votre réservation est confirmée à 19 h",
  "Réservation confirmée. Si vous devez annuler, appelez-nous.",
  "Réservation confirmée Une fois sur place, adressez-vous à l'hôte.",
  "Votre réservation est confirmée, si vous devez annuler, appelez-nous",
  "Votre réservation est confirmée, sous 24 h vous recevrez un courriel",
  "Réservation confirmée sous 12345",
  "Votre réservation est confirmée, dans les 24 h vous recevrez un courriel",
  "Rendez-vous dans 2 jours : votre réservation est confirmée",
  "Réservation confirmée dans les jardins, 2 personnes",
  "Votre réservation est confirmée, après votre arrivée, adressez-vous à l'hôte",
  "Votre réservation est confirmée, dans les 30 minutes vous recevrez un courriel",
];

test("full page load with the text already there, gone 300 ms later -> booked", async () => {
  const r = await outcome(WAYS["full page load"]((t, at) => {
    const el = addLine(t.window, "Reservation confirmed", "h1");
    at(300, () => el.remove());
  }));
  assertBooked(r);
});

// The confirmation shows only for a moment, then the page moves on: it was booked all the same.
const goHome = (t) => { push(t.window, "/"); t.window.document.body.innerHTML = "<h1>Find your table</h1>"; };
for (const [what, end] of [
  ["the text goes away", (t, el) => el.remove()],
  ["the page moves home", goHome],
]) {
  test(`still on the form's URL: confirmation text, 1.5 s later ${what} -> booked`, async () => {
    for (const ms of [0, 100, 300, 1000, 5000, 5250]) {
      const t = setup();
      t.wantClicks = 1;
      t.onClick = () => {
        t.opened = t.clock.t;
        t.clock.at(ms, () => { const el = addLine(t.window, "Reservation confirmed", "h1"); t.clock.at(1500, () => end(t, el)); });
      };
      const r = await outcome(t);
      assertBooked(r, `text after ${ms} ms`);
      assert.ok(r.after < ms + 1500, `text after ${ms} ms: reported only after ${r.after} ms`);
    }
  });
}

test("in-page navigation to a page with the text, home 1.5 s later -> booked", async () => {
  for (const ms of [0, 100, 300, 5000, 5250]) {
    const t = setup();
    t.wantClicks = 1;
    t.onClick = () => t.clock.at(ms, () => {
      t.opened = t.clock.t;
      push(t.window, NEXT);
      addLine(t.window, "Reservation confirmed", "h1");
      t.clock.at(1500, () => goHome(t));
    });
    assertBooked(await outcome(t), `URL after ${ms} ms`);
  }
});

test("a confirmation URL needs one look: home 1.2 s (or 450 ms) later -> booked, with the confirmation's link", async () => {
  for (const stay of [1200, 450]) {
    for (const ms of [0, 100, 300, 5000, 5250]) {
      const t = setup();
      t.wantClicks = 1;
      t.onClick = () => t.clock.at(ms, () => {
        t.opened = t.clock.t;
        push(t.window, "/booking/confirmation");
        t.clock.at(stay, () => goHome(t));
      });
      const r = await outcome(t);
      assertBooked(r, `URL after ${ms} ms, for ${stay} ms`);
      assert.equal(r.booked, `${ORIGIN}/booking/confirmation`);
    }
  }
});

// A confirmation URL alone is held for a moment, as the page may still be loading and say no.
const REFUSAL = "You already have a reservation confirmed at this time.";
for (const [way, open] of Object.entries(WAYS)) {
  const at = (script) => outcome(open(script, { to: "/booking/view/1" }));

  test(`${way}: a refusal up to 1 s after a confirmation URL -> unclear, also if it goes away again`, async () => {
    for (const ms of [0, 50, 300, 700, 1000]) {
      for (const stays of [Infinity, 1000]) {
        const r = await at((t, later) => later(ms, () => {
          const el = addLine(t.window, REFUSAL);
          if (stays !== Infinity) later(ms + stays, () => el.remove());
        }));
        assertUnclear(r, `after ${ms} ms, for ${stays} ms`);
      }
    }
  });

  test(`${way}: confirmation text beside a late refusal -> booked`, async () => {
    for (const ms of [50, 3000, 10000]) {
      assertBooked(await at((t, later) => {
        later(50, () => addLine(t.window, REFUSAL));
        later(ms, () => addLine(t.window, "Reservation confirmed", "h1"));
      }), `text after ${ms} ms`);
    }
  });

  test(`${way}: a confirmation URL with its text, home soon after -> booked`, async () => {
    for (const ms of [100, 300, 450]) {
      const r = await at((t, later) => { addLine(t.window, "Reservation confirmed", "h1"); later(ms, () => goHome(t)); });
      assertBooked(r, `home after ${ms} ms`);
    }
  });

  test(`${way}: a confirmation URL, then another page within the hold -> booked, with the confirmation's link`, async () => {
    for (const to of ["/", "/authenticate/login"]) {
      const r = await at((t, later) => later(500, () => push(t.window, to)));
      assertBooked(r, to);
      assert.equal(r.booked, `${ORIGIN}/booking/view/1`);
    }
  });
}

test("throttled tab: a confirmation URL is booked, one with a late refusal is not", async () => {
  for (const [way, open] of Object.entries(WAYS)) {
    assertBooked(await outcome(throttled(open(() => {}, { to: "/booking/view/1" }))), way);
    assertUnclear(await outcome(throttled(open((t, at) => at(500, () => addLine(t.window, REFUSAL)), { to: "/booking/view/1" }))), way);
  }
});

test("still on the form's URL: 'Your booking is confirmed' in place counts, conditional wording and questions don't", async () => {
  let t = setup();
  t.wantClicks = 1;
  t.onClick = () => { t.opened = t.clock.t; t.clock.at(5000, () => addLine(t.window, CONFIRMED)); };
  assertBooked(await outcome(t));
  for (const text of NOT_CONFIRMED) {
    t = setup();
    t.wantClicks = 1;
    t.onClick = () => { t.opened = t.clock.t; t.clock.at(5000, () => addLine(t.window, text)); };
    assert.match((await outcome(t)).failed || "booked", /still on form/, text);
  }
});

test("still on the form's URL, throttled tab: a confirmation rendered during the wait -> booked, once; none -> 'still on form', once", async () => {
  for (const ms of [0, 1000, 5000, 14000, null]) {
    const t = throttled(setup());
    t.wantClicks = 1;
    t.onClick = () => { t.opened = t.clock.t; if (ms !== null) t.clock.at(ms, () => addLine(t.window, CONFIRMED, "h1")); };
    const r = await outcome(t);
    if (ms === null) assert.match(r.failed || "booked", /still on form/);
    else assertBooked(r, `after ${ms} ms`);
  }
});

test("throttled tab: the URL changes some time after the click, then the text -> booked, once", async () => {
  for (const [url, text] of [[3000, 3000], [3000, 8000], [10000, 20000]]) {
    const t = throttled(setup());
    t.wantClicks = 1;
    t.onClick = () => {
      t.clock.at(url, () => { t.opened = t.clock.t; push(t.window, NEXT); });
      t.clock.at(text, () => addLine(t.window, CONFIRMED, "h1"));
    };
    assertBooked(await outcome(t), `URL after ${url} ms, text after ${text} ms`);
  }
});

test("still on the form's URL: 'Your booking is confirmed' that was there before the click doesn't count", async () => {
  const t = setup();
  t.wantClicks = 1;
  addLine(t.window, CONFIRMED);
  t.onClick = () => { t.opened = t.clock.t; };
  assert.match((await outcome(t)).failed || "booked", /still on form/);
});

test("still on the form's URL: its line briefly shown twice doesn't count, a lasting second copy does", async () => {
  for (const [lasting, starts] of [[false, [1000, 5000, 5100, 5200, 5300, 24500, 24700, 24900]], [true, [1000, 5000, 5200, 20000]]]) {
    for (const start of starts) {
      const t = setup();
      t.wantClicks = 1;
      addLine(t.window, CONFIRMED);
      t.onClick = () => {
        t.opened = t.clock.t;
        t.clock.at(start, () => {
          const copy = addLine(t.window, CONFIRMED);
          if (!lasting) t.clock.at(390, () => copy.remove());
        });
      };
      const r = await outcome(t);
      if (lasting) assertBooked(r, `from ${start} ms`);
      else assert.ok(r.failed, `booked, from ${start} ms`);
    }
  }
});

test("in-page navigation keeping the form's note on the page all along -> unclear, not booked", async () => {
  assertUnclear(await outcome(WAYS["in-page navigation"](() => {}, { notes: [CONFIRMED], keepForm: true })));
});

test("slow URL change, then slow text: the wait for the text starts at the URL change", async () => {
  const t = setup();
  t.wantClicks = 1;
  t.onClick = () => {
    t.clock.at(20000, () => { t.opened = t.clock.t; push(t.window, NEXT); });
    t.clock.at(32000, () => addLine(t.window, CONFIRMED));
  };
  assertBooked(await outcome(t));
});

test("the adapter itself asks for a wait of several seconds after the page changed", async () => {
  for (const [way, open] of Object.entries(WAYS)) {
    const waits = [];
    const t = open(() => {});
    for (const name of ["waitFor", "sleep"]) {
      const real = t.window.TW[name];
      t.window.TW[name] = (...a) => {
        if (t.opened !== undefined && t.clock.t >= t.opened) waits.push(name === "waitFor" ? a[1] : a[0]);
        return real(...a);
      };
    }
    await outcome(t);
    assert.ok(Math.max(0, ...waits) >= 10000, `${way}: longest wait asked for: ${Math.max(0, ...waits)} ms`);
  }
});

// ---------------------------------------------------------------- the real content.js + background.js
const CONTENT = fs.readFileSync(path.join(__dirname, "..", "..", "content.js"), "utf8")
  .replaceAll("location.assign(", "window.__twNavigate(");

function realBot(ctx, looks = [["t", "2099-01-02"], ["u", "2099-01-02"]]) {
  const clock = makeClock();
  const events = [];
  const plan = { mode: "book", not_before: "", page_gap_ms: [6e6, 6e6], round_gap_ms: [6e6, 6e6],
                 checks: looks.map(([target, date]) => ({ target, date, url: `${ORIGIN}/r/${target}` })) };
  const pending = { target: "t", slot: "2099-01-02T19:30", href: `${DETAILS}?x=1`, restaurants: ["Some Restaurant"], clicked: false };
  const world = makeWorld({
    storage: { bot: { tabId: 1, armed: true, st: { armed: true, plan, idx: 0, origin: ORIGIN, pending, unsent: [] } } },
    tabs: [{ id: 1, url: DETAILS }, { id: 2, url: `${ORIGIN}/` }],
    server: (p, body) => {
      if (p === "/plan") return structuredClone(plan);
      if (p === "/event") events.push(body);
      return { ok: true };
    },
  });
  const windows = [];
  ctx.after(() => windows.forEach((w) => w.close()));
  const s = {
    clock, world, clicks: 0,
    // A page load in tab 1, replacing the page there.
    open(url = DETAILS, body) {
      if (s.window) { clock.drop(s.window); s.window.close(); }
      const { window } = load("booking-details.html", url);
      windows.push(window);
      s.window = window;
      clock.install(window);
      if (body !== undefined) window.document.body.innerHTML = body;
      window.__twNavigate = () => {};
      window.chrome = { runtime: { id: "x", getManifest: () => ({ version: "0" }), onMessage: { addListener: (f) => { s.message = f; } },
        sendMessage: (m) => world.send(JSON.parse(JSON.stringify(m)), 1) } };
      window.document.addEventListener("click", (e) => { if (e.target.closest(COMPLETE)) s.clicks++; }, true);
      window.eval(CONTENT);
    },
    bar: () => s.window.document.querySelector("#tablewatch-bar span").textContent,
    outcomes: () => events.filter((e) => e.type === "booked" || e.type === "failed"),
    planTargets: async (tab) => (await world.send({ op: "api", path: "/plan" }, tab)).data.checks.map((c) => c.target),
    interrupt: {
      "nothing pressed": async () => {},
      "Stop": async () => { s.window.document.querySelector("#tablewatch-bar button").click(); await flush(); },
      "Start in another tab": async () => {
        await world.send({ op: "start", origin: ORIGIN }, 2);
        s.message({ op: "disarmed" }, { id: "x" });
        await flush();
        assert.deepEqual(await s.planTargets(2), ["u"], "outcome unknown: don't book the target again");
      },
    },
  };
  return s;
}

const WAIT_PAGE = "<h1>Please wait</h1><p>We are talking to the restaurant about your table.</p>";
for (const way of ["in-page navigation", "full page load"]) {
  for (const what of ["nothing pressed", "Stop", "Start in another tab"]) {
    const toWait = async (ctx) => {
      const s = realBot(ctx);
      s.open();
      await s.clock.run(20000, () => s.clicks > 0);
      assert.equal(s.clicks, 1, "the Complete click");
      if (way === "full page load") s.open(ORIGIN + NEXT, WAIT_PAGE); else push(s.window, NEXT);
      await s.clock.run(4000);
      assert.deepEqual(s.outcomes(), [], "still waiting");
      assert.match(s.bar(), WAITING);
      await s.interrupt[what]();
      await s.clock.run(5000);
      assert.match(s.bar(), WAITING);
      assert.deepEqual(s.outcomes(), [], "still waiting");
      return s;
    };

    test(`real bot, ${way}, ${what} during the wait: the late confirmation is booked, once`, async (ctx) => {
      const s = await toWait(ctx);
      addLine(s.window, CONFIRMED, "h1");
      await s.clock.run(GIVE_UP_MS);
      assert.equal(s.outcomes().length, 1, JSON.stringify(s.outcomes()));
      const [ev] = s.outcomes();
      assert.equal(ev.type, "booked");
      assert.equal(ev.target, "t");
      assert.equal(ev.slot, "2099-01-02T19:30");
      assert.equal(s.clicks, 1);
    });

    test(`real bot, ${way}, ${what} during the wait: no confirmation -> one 'check your reservations'`, async (ctx) => {
      const s = await toWait(ctx);
      await s.clock.run(GIVE_UP_MS);
      assert.equal(s.outcomes().length, 1, JSON.stringify(s.outcomes()));
      const [ev] = s.outcomes();
      assert.equal(ev.type, "failed");
      assert.equal(ev.unknown, true);
      assert.match(ev.message, UNCLEAR);
      assert.equal(s.clicks, 1);
    });
  }
}

// The sign-in is remembered across page loads, also once the tab is no longer the bot.
for (const what of ["nothing pressed", "Stop", "Start in another tab"]) {
  for (const when of ["before", "after"]) {
    for (const [text, type] of [["You're all set, Sam!", "failed"], ["Reservation confirmed", "booked"]]) {
      test(`real bot, ${what} ${when} the sign-in page, signed in, full page load with "${text}" -> ${type}`, async (ctx) => {
        const s = realBot(ctx);
        s.open();
        await s.clock.run(20000, () => s.clicks > 0);
        if (when === "before") await s.interrupt[what]();
        s.open(`${ORIGIN}/authenticate/start`, "<h1>Sign in</h1><p>Enter the code we have sent to your phone.</p>");
        await s.clock.run(3000);
        if (when === "after") await s.interrupt[what]();
        await s.clock.run(3000);
        s.open(`${ORIGIN}/`, `<h1>${text}</h1><p>Find your table for any occasion.</p>`);
        await s.clock.run(GIVE_UP_MS);
        assert.deepEqual(s.outcomes().map((e) => e.type), [type], JSON.stringify(s.outcomes()));
        if (type === "failed") assert.match(s.outcomes()[0].message, SIGN_IN);
        assert.equal(s.clicks, 1);
      });
    }
  }
}

// The hold goes on across page loads: what the confirmation URL said isn't lost with its page.
for (const [what, refusal, type] of [["no refusal", null, "booked"], ["a refusal", REFUSAL, "failed"]]) {
  for (const seen of ["at once", "during the wait"]) {
    test(`real bot: a confirmation URL seen ${seen}, ${what}, another page load within the hold -> ${type}, once`, async (ctx) => {
      const s = realBot(ctx);
      s.open();
      await s.clock.run(20000, () => s.clicks > 0);
      s.open(ORIGIN + (seen === "at once" ? "/booking/view/1" : NEXT), "<div>Loading</div>");
      if (seen !== "at once") { await s.clock.run(3000); push(s.window, "/booking/view/1"); }
      await s.clock.run(500);
      if (refusal) addLine(s.window, refusal);
      await s.clock.run(500);
      assert.deepEqual(s.outcomes(), []);
      s.open(`${ORIGIN}/`, "<h1>Find your table</h1>");
      await s.clock.run(GIVE_UP_MS);
      assert.deepEqual(s.outcomes().map((e) => e.type), [type], JSON.stringify(s.outcomes()));
      assert.equal(s.clicks, 1);
    });
  }
}

// Nor with a page that would end the booking as unclear: the form again, a block or busy page, or no page at all.
const DENIED = "<h1>Access Denied</h1><p>Reference errors.edgesuite.net</p>";
const LOST = {
  "the form again": (s) => s.open(DETAILS),
  "Access Denied": (s) => s.open(`${ORIGIN}/`, DENIED),
  "the busy page": (s) => s.open("https://cdn.otstatic.com/busy.html", "<h1>We are busy</h1>"),
  "the tab closed": async (s) => { s.clock.drop(s.window); await s.world.closeTab(1); },
};
for (const [then, lose] of Object.entries(LOST)) {
  for (const what of ["nothing pressed", "Stop", "Start in another tab"]) {
    for (const [refusal, type] of [[null, "booked"], [REFUSAL, "failed"]]) {
      test(`real bot, ${what}: a confirmation URL${refusal ? " with a refusal" : ""}, ${then} within the hold -> ${type}, once`, async (ctx) => {
        const s = realBot(ctx);
        s.open();
        await s.clock.run(20000, () => s.clicks > 0);
        s.open(`${ORIGIN}/booking/view/1`, "<div>Loading</div>");
        await s.clock.run(500);
        await s.interrupt[what]();
        if (refusal) addLine(s.window, refusal);
        await s.clock.run(500);
        assert.deepEqual(s.outcomes(), []);
        await lose(s);
        await s.clock.run(GIVE_UP_MS);
        assert.deepEqual(s.outcomes().map((e) => e.type), [type], JSON.stringify(s.outcomes()));
        if (type === "booked") assert.equal(s.outcomes()[0].href, `${ORIGIN}/booking/view/1`);
        assert.equal(s.clicks, 1);
      });
    }
  }
}

test("real bot: a refusal on the form that is back within the hold -> not booked, once, and not clicked again", async (ctx) => {
  const s = realBot(ctx);
  s.open();
  await s.clock.run(20000, () => s.clicks > 0);
  s.open(`${ORIGIN}/booking/view/1`, "<div>Loading</div>");
  await s.clock.run(500);
  s.open(DETAILS);
  await s.clock.run(300);
  addLine(s.window, REFUSAL);
  await s.clock.run(GIVE_UP_MS);
  assert.deepEqual(s.outcomes().map((e) => e.type), ["failed"], JSON.stringify(s.outcomes()));
  assert.equal(s.clicks, 1);
});

test("real bot: Access Denied within the hold still clears the browsing data and backs off", async (ctx) => {
  const s = realBot(ctx);
  s.open();
  await s.clock.run(20000, () => s.clicks > 0);
  s.open(`${ORIGIN}/booking/view/1`, "<div>Loading</div>");
  await s.clock.run(500);
  s.open(`${ORIGIN}/`, DENIED);
  await s.clock.run(5000);
  assert.deepEqual(s.outcomes().map((e) => e.type), ["booked"]);
  assert.ok(s.world.log.browsingData > 0);
  assert.match(s.bar(), /cleared browsing data .*retrying in/);
});

test("real bot: the page is replaced by another load during the wait -> booked from the last page, once", async (ctx) => {
  const s = realBot(ctx);
  s.open();
  await s.clock.run(20000, () => s.clicks > 0);
  s.open(ORIGIN + NEXT, WAIT_PAGE);
  await s.clock.run(5000);
  s.open(`${ORIGIN}/booking/almost-there`, WAIT_PAGE);
  await s.clock.run(7000);
  assert.deepEqual(s.outcomes(), []);
  addLine(s.window, CONFIRMED, "h1");
  await s.clock.run(GIVE_UP_MS);
  assert.deepEqual(s.outcomes().map((e) => e.type), ["booked"]);
  assert.equal(s.clicks, 1);
});

// Its text and URL first seen at the last look, and gone at the second one: booked by the URL, but through the "unclear"
// way out, which goes on with the round. The target's next date must not be booked too.
test("real bot: a confirmation seen only at the last look -> booked, and the round skips the target's other dates", async (ctx) => {
  const wrong = [];
  let lastLook = 0;
  for (let ms = 14000; ms <= 16000; ms += 100) {
    const s = realBot(ctx, [["t", "2099-01-02"], ["t", "2099-01-03"], ["u", "2099-01-02"]]);
    s.open();
    await s.clock.run(20000, () => s.clicks > 0);
    s.open(ORIGIN + NEXT, WAIT_PAGE);
    await s.clock.run(ms);
    if (s.outcomes().length) continue;  // over before the confirmation
    push(s.window, "/booking/view/1");
    const line = addLine(s.window, CONFIRMED, "h1");
    await s.clock.run(500);
    push(s.window, "/");
    line.remove();
    await s.clock.run(5000);
    const got = s.outcomes().map((e) => `${e.type} ${e.target}`);
    if (got[0] !== "booked t" || got.length !== 1) continue;  // never seen: unclear
    const { idx, plan } = s.world.store.bot.st;
    if (idx === 0) continue;  // the usual way: a new round follows
    lastLook++;
    if (plan.checks[idx].target !== "u") wrong.push(`${ms} ms: next is ${plan.checks[idx].target} ${plan.checks[idx].date}`);
  }
  assert.ok(lastLook > 0, "no start hit the last look");
  assert.deepEqual(wrong, []);
});

// Text on a restaurant's page may be a review, or the real confirmation just before its URL: a short wait tells. What
// it said isn't lost meanwhile either.
const RESTAURANT = "/r/some-restaurant";
for (const [way, open] of Object.entries(WAYS)) {
  const at = async (script) => {
    const t = open((t, later) => { addLine(t.window, CONFIRMED, "h1"); script(t, later); }, { to: RESTAURANT });
    const p = t.bot.pending;
    const r = await outcome(t);
    assertBooked(r);
    return { ...r, unverified: p.unverified };
  };

  test(`${way}: text on a restaurant page, then a confirmation URL -> verified`, async () => {
    for (const ms of [100, 700, 2500]) {
      for (const keepText of [true, false]) {
        const r = await at((t, later) => later(ms, () => {
          push(t.window, "/booking/view/1");
          if (!keepText) t.window.document.body.innerHTML = "<div>Loading</div>";
        }));
        assert.equal(r.unverified, false, `URL after ${ms} ms, text kept: ${keepText}`);
        assert.equal(r.booked, `${ORIGIN}/booking/view/1`);
      }
    }
  });

  test(`${way}: text on a restaurant page and no confirmation URL -> unverified, after a short wait`, async () => {
    const clear = (t) => { t.window.document.body.innerHTML = "<div>Menu</div>"; };
    for (const [what, script] of [["text stays", () => {}], ["text goes", (t, later) => later(1000, () => clear(t))],
                                  ["another page", (t, later) => later(1000, () => { push(t.window, NEXT); clear(t); })]]) {
      const r = await at(script);
      assert.equal(r.unverified, true, what);
      assert.equal(r.booked, ORIGIN + RESTAURANT, what);
      assert.ok(r.after <= 4500, `${what}: ${r.after} ms`);
    }
  });
}

for (const [then, lose] of Object.entries({ ...LOST, "another page load": (s) => s.open(`${ORIGIN}/`, "<h1>Find your table</h1>") })) {
  for (const what of ["nothing pressed", "Stop"]) {
    test(`real bot, ${what}: text on a restaurant page, ${then} within the wait -> booked but unverified, once`, async (ctx) => {
      const s = realBot(ctx);
      s.open();
      await s.clock.run(20000, () => s.clicks > 0);
      s.open(ORIGIN + RESTAURANT, `<h1>${CONFIRMED}</h1>`);
      await s.clock.run(500);
      await s.interrupt[what]();
      await s.clock.run(500);
      assert.deepEqual(s.outcomes(), []);
      await lose(s);
      await s.clock.run(GIVE_UP_MS);
      assert.deepEqual(s.outcomes().map((e) => [e.type, e.unverified, e.href]), [["booked", true, ORIGIN + RESTAURANT]]);
      assert.equal(s.clicks, 1);
    });
  }
}
