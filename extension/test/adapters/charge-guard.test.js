// OpenTable's charge guard: book mode must not press Complete when the form would take money now, and must
// still press it for an ordinary reservation or a card hold. Synthetic page only; nothing real is booked.
const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./load.js");

const COMPLETE = "[data-test='complete-reservation-button']";
const { site, window } = load("booking-details.html", "https://www.opentable.ca/booking/details");
window.TW.sleep = () => new Promise((r) => setTimeout(r, 1));
const FORM = window.document.body.innerHTML;
const CARD = "<input autocomplete='cc-number'>";

// One run over a fresh copy of the form with `html` added; `onEvent` can change the page mid-booking.
async function run(html, { mode = "book", check = {}, onEvent, onConfirming, wrap = (form) => form, restaurants = ["Some Restaurant"] } = {}) {
  const { document } = window;
  document.body.innerHTML = wrap(FORM);
  document.body.insertAdjacentHTML("beforeend", html.startsWith("<") ? html : `<p>${html}</p>`);
  const r = { clicks: 0, outcome: null, charge: undefined };
  document.querySelector(COMPLETE).addEventListener("click", () => {
    r.clicks++;
    document.body.innerHTML = "<h1>Reservation confirmed</h1>";
  });
  const bot = {
    mode, active: true, check,
    pending: { target: "t", slot: "2026-12-20T19:30", href: null, restaurants },
    ui() {}, async save() {}, brokenPage: () => null, handleBroken() {},
    async event(e) { if (e.type === "booking_page") r.charge = e.charge; if (onEvent) onEvent(document); },
    async confirming() { bot.pending.clicked = true; if (onConfirming) onConfirming(document); return true; },
    async unconfirm() { bot.pending.clicked = false; },
    failed: async (m) => { r.outcome = m; r.clicked = !!bot.pending.clicked; },
    skip: async () => { r.outcome = "skipped"; },
    rehearsed: async () => { r.outcome = "rehearsed"; },
    booked: async () => { r.outcome = "booked"; },
  };
  await site.routeBooking(bot);
  return r;
}

// opentable.ca writes "CA$190.00": every page with a "$190" is also run that way, with the same result.
const eachCurrency = (check) => (html) => {
  check(html);
  const ca = html.replace(/(?<![a-z$])\$(?=\d)/gi, "CA$$");
  if (ca !== html) check(ca);
};
const blocks = eachCurrency((html) => test(`blocks: ${html}`, async () => {
  const r = await run(html);
  assert.equal(r.clicks, 0);
  assert.match(r.outcome, /may charge you now/);
  assert.ok(r.charge);
}));
const books = eachCurrency((html) => test(`books: ${html}`, async () => {
  const r = await run(html);
  assert.equal(r.charge, null);
  assert.equal(r.clicks, 1);
  assert.equal(r.outcome, "booked");
}));

// ---------------------------------------------------------------- money moves now
[
  "Total due today: $85.00",
  "A $50 per person deposit is charged at time of booking",
  "This experience is non-refundable, $40 per person",
  "Tickets are prepaid",
  "Please buy tickets to reserve",
  "$50 per person is required to reserve",
  "Payment is due now",
  // charged / billed
  "You will be charged $50 at booking",
  "You will be charged $50.00 per person when you book.",
  "Your card will be charged $50.",
  "Your card will be charged $95 plus tax and gratuity.",
  "By clicking Complete reservation, your card will be charged.",
  "Your credit card will be billed CA$120.00 immediately.",
  "We'll charge your card $50 today",
  "You will be charged $50 at booking even if you cancel.",
  "You will be charged $50 per person, refundable if you cancel 48 hours ahead.",
  "You will be charged $95 per person and a no-show fee of $25 applies.",
  "You will be charged $95 per person; the no-show fee is $25.",
  "You will be charged $50, with the balance payable at the restaurant.",
  "Your card will not be charged until you complete your reservation.",
  // deposit
  "Deposits are required",
  "This restaurant requires a deposit.",
  "$50.00 per person deposit",
  "Deposit: $50.00",
  "We take a deposit for all bookings.",
  "Reservations cannot be held without a deposit.",
  "Deposits are not refundable; $50 charged today.",
  "No cancellations: deposit required.",
  "You will not be charged a booking fee, but a $50 deposit is due now.",
  // prepayment
  "A prepayment is needed",
  "Guests must prepay",
  "Pre-payment required",
  "Prepaid experience, $0 booking fee",
  // paying / buying
  "Payment is required to confirm your reservation.",
  "Full payment will be collected at the time of booking.",
  "Must be paid in advance.",
  "Pay $85.00",
  "<button type='button'>Confirm and pay</button>",
  "<button type='button'>Complete purchase</button>",
  "2 x $95.00",
  "Total: $190.00",
  "A $5 booking fee applies.",
  // how the page is built
  "<p>Total due today: <span>$85.00</span></p>",
  "<p>You will be <b>charged</b> <b>$50</b> at booking</p>",
  "<div>A deposit<br>is required</div>",
  "<div><div>Total</div><div>$190.00</div></div>",
  "<form><header><h3>Prepaid experience</h3></header></form>",
  "<main><footer><span>Due today</span> <span>$85.00</span></footer></main>",
  `<p>${"By booking you accept our house rules, ".repeat(15)} and a $50 per person deposit is charged at time of booking.</p>`,
  `<p>${"Welcome to our dining room. ".repeat(20)}A $50 per person deposit is charged at time of booking.</p>`,
  // French (opentable.ca)
  "Un dépôt de 50 $ par personne est requis.",
  "Un acompte est exigé pour réserver.",
  "Votre carte sera débitée de 50,00 $ maintenant.",
  "Vous serez facturé 50 $ au moment de la réservation.",
  "Montant dû aujourd’hui : 85,00 $",
  "Prépaiement obligatoire",
  "Payer maintenant",
  "Paiement requis pour confirmer la réservation.",
  // more wordings, tried after the rules were written
  "Your card will be charged a total of $240.00 upon confirmation.",
  "The full amount of $120 will be charged to your card.",
  "Payment of $75 per person will be taken when you book.",
  "We will charge $30 per guest to your card now.",
  "This booking requires full prepayment.",
  "A non-refundable payment of $45 per person is required.",
  "You are purchasing 2 tickets for $180.",
  "$65 per guest, charged at checkout",
  "Your card will be charged today. If you cancel 24 hours ahead we refund you.",
  "If you cancel, the $50 you pay today is lost.",
  "If you cancel within 48 hours, your $50 payment will not be returned.",
  "Amount payable now: £40",
  "Pay £20 now to secure your table",
  "Subtotal $150.00",
  "<table><tr><td>Total (CAD)</td><td>$150.00</td></tr></table>",
  "<div>Amount due</div><div>$60.00</div>",
  "$25 per person will be charged to your card and applied to your final bill.",
  "The $25 per person charge will be applied toward your bill.",
  "No payment is taken at the restaurant; you will be charged $95 now.",
  "You will not be charged a no-show fee. Your card is charged $95 per person.",
  "No deposit, no reservation.",
  "Your card won't be charged until your reservation is confirmed.",
  "Your card will not be charged until you click Complete reservation.",
  "Reservations are not confirmed without prepayment.",
  "Non-refundable. $50 per person.",
  "Price: $95.00 per person, paid online",
  "Your payment will be processed immediately.",
  "Payment due: $80",
  "Due now $50",
  "Due at booking: $50",
  "You'll pay $190.00 today",
  "<button type='button'>Pay $190.00 and complete reservation</button>",
  "Le montant de 50 $ sera débité de votre carte.",
  "Votre carte sera débitée immédiatement.",
  "Total : 190,00 $",
  "Des arrhes de 20 € vous seront demandées.",
  "Un paiement de 40 $ est requis pour réserver.",
  "Dépôt : 50 $",
  "Your card will be charged for the full amount unless you have a gift card.",
  "There is a $20 per person fee to reserve this table.",
  "Your card will be charged $50 today, not on arrival.",
  "You will be charged 50.00 CAD per person.",
  "You will be charged $60 for this experience.",
  "Your card will be charged in full upon booking.",
  "A $20 deposit per guest is applied to your bill.",
  "Charged at booking: $80.00",
  "Payment is collected when you reserve",
  "$35 per person will be charged at the time you book",
  "Your bank card will be debited £30 straight away",
  "We charge $50 per person at the time of booking.",
  "This is a prepaid menu",
  "You'll be charged $95.00 (CAD) per guest",
  "A one-time charge of $30 will be made to your card.",
  "$100 charge",
  "Checkout total $210.50",
  "Total price: $190",
  "Estimated total: $190.00",
  "<dl><dt>Experience</dt><dd>$95.00</dd><dt>Total</dt><dd>$190.00</dd></dl>",
  "<ul><li>2 guests</li><li>$95.00 per person</li><li>Pay now</li></ul>",
  "By completing this reservation you authorize us to charge your card $50.",
  "I agree to be charged $50 per person",
  "I authorize a charge of $80",
  "Tax: $12.00 Total: $92.00",
  "Full prepayment is non-refundable if you cancel or no-show.",
  "A deposit is not optional.",
  "Payment not refundable: $50",
  "Cancel within 24 hours for a full refund of your $50.",
  "Your $50 is non-refundable",
  "Guests cannot book without paying $50.",
  "You will be charged regardless of cancellation.",
  "Vous paierez 95 $ par personne au moment de la réservation",
  "Le paiement sera prélevé immédiatement",
  "Expérience prépayée",
  "Montant total : 95 $",
  "50 $ par personne seront facturés à la réservation",
  "Reserve and pay $85.00",
  "Your selected experience costs $85 per person and is charged when booking.",
  "This restaurant takes payment at the time of reservation.",
  "Your Visa ending 4242 will be charged $170.00.",
  "Prepay $50 per guest",
  "Guests pay a $30 booking fee.",
  "Deposit due",
  "Deposit required: CA$25.00 per guest. You will not be charged the remaining balance today.",
  "No refunds. You will be charged $50 per person.",
  "This is a paid event. $50 due.",
  "Charge today: $50.00",
  "Today's charge: $50.00",
  "You pay today: $50.00",
  "You're paying $50 now",
  "Amount charged: $50.00",
  "We require $25 per person to hold your table.",
  "A $25 per person fee is required to hold the table and will be charged now.",
  "$25 per person will be deducted from your card.",
  "Your card will be charged $50 per person, and will be credited to your bill.",
  "Not free: $50 is charged now.",
  // collected / taken
  "$95 per person will be collected at booking.",
  "The restaurant collects $50 per person at booking.",
  "The full cost of the menu is taken from your card at the time of booking.",
  "$95 per person will be collected.",
  "A $25 no-show fee applies and $95 per person is collected at booking.",
  // only the site's own header and footer are skipped
  "<div role='dialog'><footer>Total due today $190</footer></div>",
  "<div><div><header>Total due today $190</header></div></div>",
  // a total apart from its amount
  "<div>Total</div><div>(2 guests)</div><div>$190.00</div>",
  "<div>Total</div><div>CA$190.00 incl. tax</div>",
  "<div>Total</div><div><span>$</span><span>190</span><span>.00</span></div>",
  // other wordings
  "Non-refundable booking. $95 per person.",
  "Booking requires payment.",
  "Advance payment of $50",
  "Upfront cost: $50 per person",
  "Order summary: 2 x Chef's Counter $190.00",
  "<button type='button'>Purchase</button>",
  // "in advance", "in full" and "p.m." must not excuse a real charge
  "Your card will be charged $50 in advance.",
  "Full payment is taken 3 days in advance.",
  "You will be charged in full even if you cancel.",
  "Your card will be charged in full, non-refundable if you cancel.",
  "Cancel before 5 p.m. You will be charged $95 per person.",
  "Cancellations are non-refundable. $95 is charged.",
  // a booking that can't be cancelled is no hold
  "You will be charged $50 per person for this experience and cannot cancel",
  "You will be charged $50 per person for this experience and can't cancel.",
  "You will be charged $50 per person for this experience and may not cancel.",
  "You will be charged $50 per person for this experience and can cancel up to 24 hours before.",
  "You will be charged $50 per person for the tasting menu, no cancellations",
  "You will be charged $50 per person for two seats, no changes or cancellations.",
  "You will be charged $50 per person for this non-cancellable booking.",
  "You will be charged $50 per person for this class, cancellations are final.",
  "Cancellations are not accepted and you will be charged $50 per person.",
  "Bookings cannot be cancelled. After that, you will be charged $50.",
  "You will be charged $50 per person, cancel by 5pm otherwise it is kept.",
  "Free cancellation until 5pm. You will be charged $50 per person.",
  "Free cancellation until 5pm for a full refund. After that, the $50 charged is kept.",
  "You will not be charged a deposit until you complete your reservation.",
  "You will not be charged a deposit today, but you will be charged $50 per person.",
  // "don't", "aren't"
  "Your $50 is non-refundable if you don't show up.",
  "You will be charged $50 per person, non-refundable if you don't show up.",
  "Cancellations aren't allowed and you will be charged $50 per person.",
  // the block above explains only what follows on from it
  "<p>Free cancellation until 5pm.</p><p>You will be charged $50 per person.</p>",
  "<p>Free cancellation until 5pm.</p><p>After that, a $25 fee will be charged.</p><p>You will be charged $50 per person.</p>",
  "<p>Free cancellation until 5pm for a full refund.</p><p>After that, the $50 charged is kept.</p>",
  "<p>Bookings cannot be cancelled.</p><p>After that, you will be charged $50.</p>",
  // a policy heading doesn't cover the price of the booking
  "<h3>No-show policy</h3><p>You will be charged $50 at booking.</p>",
  "<h3>No-show policy</h3><p>A $50 deposit is required.</p>",
  "<h3>No-show policy</h3><p>Total: $190.00</p>",
  "<h3>No-show policy</h3><p>Your card will be charged $95 per person and a $25 no-show fee applies.</p>",
  "<h3>Cancellation policy</h3><p>Your card will be charged $95 per person.</p>",
  "<h3>No-show policy</h3><p>You will be charged $95 per person for this experience.</p>",
  "<h3>No-show policy</h3><p>You will be charged $95 per person. No cancellations.</p>",
  "<h3>No-show policy</h3><p>You will be charged $95 per person, non-refundable.</p>",
  "<h3>No cancellations</h3><p>You will be charged $95 per person.</p>",
  "<h3>No-show policy</h3><p>We hold tables for 15 minutes.</p><h3>Payment</h3><p>You will be charged $95 per person.</p>",
  // the total after its amount
  "$190 total",
  "$95 per person, $190.00 CAD in total",
  "$190 for 2 guests (total)",
  // "+" and "and" that do add to a charge
  "Your card will be charged $95 + gratuity.",
  "Your card will be charged $95 for parties of 6+, gratuity extra.",
  "You will be charged for the menu and gratuity.",
  // arriving late doesn't explain the price of the booking
  "You will be charged $50 per person, if you arrive late your table may be released.",
  "You will be charged $50 per person and if you arrive late a $25 fee will be charged.",
  "You will be charged $50 per person even if you arrive late.",
  "If you arrive late, the $50 you were charged is kept.",
  "You will be charged $50 per person for the late seating.",
  // <span>s displayed as separate lines: the first doesn't explain the second
  "<div><span style='display:block'>No-show fee may apply</span><span style='display:block'>Your card will be charged $95 per person</span></div>",
  "<div><span style='display:flex'>No-show fee may apply</span><span style='display:flex'>Your card will be charged $95 per person</span></div>",
  "<style>.line { display: block }</style><div><span class='line'>No-show fee may apply</span><span class='line'>Your card will be charged $95 per person</span></div>",
  "<div style='display:flex; flex-direction:column'><span>No-show fee may apply</span><span>Your card will be charged $95 per person</span></div>",
  "<div style='display:grid'><span>No-show fee may apply</span><span>Your card will be charged $95 per person</span></div>",
  // one row laid out by flex
  "<div style='display:flex'><span>$190</span><span>total</span></div>",
  "<div>Total</div><div style='display:flex'><span>$</span><span>190</span><span>.00</span></div>",
  "<div style='display:flex'><span>$5</span><span>booking fee</span></div>",
  // a cancellation in the sentence that isn't what's charged
  "Menus with free cancellations are charged $95 per person.",
  "Same-day cancellations are charged $25 and you will be charged $95 per person at booking.",
  "This menu allows cancellations and will be charged $95 per person.",
  "Within 24 hours of your reservation, no cancellations and you will be charged $50.",
  // a payment line, and amounts processed at booking
  "Full payment at time of booking: $95 per person",
  "Payment at booking: $95",
  "Payment upon booking.",
  "$95 per person at time of booking",
  "At time of booking: $95 per person",
  "Payment: $190.00",
  "Payment amount: CA$190.00",
  "<div>Payment</div><div>$190.00</div>",
  "Paiement : 190,00 $",
  "$190 will be processed at booking",
  "We process a payment of $190 at booking.",
  "$190 will be captured when you book.",
  // short notice doesn't explain the price of the booking
  "Bookings made with less than 24 hours notice will be charged $50 per person.",
  "Less than 24 hours notice will be charged $25 per person at booking.",
  "You will be charged $95 per person and less than 24 hours notice will be charged $25.",
  "Your card will be charged $95 per person. 24 hours notice of cancellation, otherwise no refund.",
  "You will be charged $95, 24 hours notice of cancellation, otherwise it is forfeited.",
  "24 hours notice of cancellation, otherwise your card will be charged $50 at booking.",
  "24 hours notice of cancellation. Your card will be charged $95 per person.",
  // shown, whatever is around it
  "<div style='visibility:hidden'><p style='visibility:visible'>Deposit required</p></div>",
  "<select><option>Standard</option><option selected>Chef's counter, deposit required</option></select>",
  // the final button takes the payment
  "<button type='button'>Pay and complete reservation</button>",
  "<button type='button'>Pay &amp; complete reservation</button>",
  "<button type='button'>Pay</button>",
  "<button type='button'>Submit payment</button>",
  "<button type='button'>Book and pay</button>",
  "<button type='button'>Payer</button>",
  "<button type='button'>Payer et réserver</button>",
  "<button type='button'>Réserver et payer</button>",
  // applied to the card
  "$50 will be applied to your card at booking",
  "$50 per person will be applied to your credit card.",
  "A refundable $50 will be applied to your card at booking.",
  // "until you dine" excuses only itself
  "Your card won't be charged until you dine, but a $50 deposit is due now.",
  "Your card won't be charged until you confirm.",
  // a notice period doesn't cover the price of the booking
  "24-hour cancellation policy. $50 per person will be charged at booking.",
  "24-hour cancellation policy. $95 per person will be charged for this experience.",
  "24-hour cancellation policy. $50 per person will be charged, non-refundable.",
  "Dinner is $95. 24-hour cancellation policy. $95 per person will be charged.",
  "Cancellation policy. $50 per person will be charged.",
  // "we bill / debit your card"
  "We will debit your card $95 now",
  "We'll bill your card $95 per person.",
  "By booking you authorize us to debit your card $95.",
  "We will bill you $95 at booking.",
  "OpenTable bills your card $95 now.",
  "We will deduct $95 from your card today.",
  // "no tickets" excuses only itself
  "No tickets required, but your card will be charged $95 per person.",
  "You don't need to buy tickets, a $50 deposit is due now.",
  "You don't need to buy tickets until you confirm.",
  "No tickets, no reservation: tickets required.",
  "No tickets sold at the door",
  "Tickets sold at the door or online at checkout",
  "Music tickets sold separately at the door, dinner tickets are prepaid.",
  // a party-size fee doesn't cover the price of the booking
  "You will be charged $95 per person and changes to party size within 24 hours will be charged $25.",
  "Changes to party size will be charged $25 and your card will be charged $95 per person.",
  "Changes to party size within 24 hours will be charged $25 per person at booking.",
  "You will be charged $95 per person even if you change your party size.",
  "You will be charged $95 per person, changes to party size are not allowed.",
  "Your card will be charged $95 per person, based on your party size.",
  "If you change your party size, we will adjust the $95 per person you are charged and your card will be charged $95.",
  // a no-show fee after the price of the booking
  "Your card will be charged $95 per person and no-shows are charged $25",
  "Your card will be charged $95 per person, and no-shows will be charged $25.",
  "Your card will be charged $95 per person, no-shows are charged $25.",
  "Your card will be charged $95 per person and cancellations within 24 hours are charged $25.",
  // "upon completing"
  "$95 per person will be processed upon completing your reservation.",
  "Your payment will be processed upon completing the booking.",
  "Your card will be charged upon confirming.",
  "Payment processed upon completing",
  "Your card will be processed upon completing your reservation.",
  // "the card used at booking" says which card, not that the booking is free
  "You will be charged $95 per person to the card used at booking.",
  "Your card is charged $95 at booking, no-shows are charged to the card used at booking.",
  // nor does "the card on file at booking", whatever else the sentence says
  "You will be charged $95 per person to the card on file at booking.",
  "You will be charged $95 per person to the card on file at booking and no-shows $25.",
  "You will be charged $95 per person to the card on file at booking, plus $25 if you no-show.",
  "You will be charged $95 per person to the card on file at booking plus a $25 fee if you no-show.",
  "You will be charged $95 per person to the card on file at booking, plus a no-show fee of $25.",
  "You will be charged $95 per person to the card on file at booking, or $25 for a no-show.",
  "You will be charged $95 per person to the card used at booking and $25 if you no-show.",
  "Your card on file at booking will be charged $95 per person, plus $25 if you no-show.",
  // deposits are taken, just not that way
  "We do not accept deposits by phone.",
  "We do not accept deposits, only full prepayment.",
  "We do not accept bookings without a deposit.",
  // free cancellation, said cancel first: it doesn't explain the amount
  ...["If you cancel by 5pm you will not be charged", "If you cancel by 5:30 p.m., you won't be charged.", "Cancel by 5pm and you will not be charged.",
    "Guests who cancel 24 hours ahead will not be charged.", "If you need to cancel before 5pm, there is no charge.",
  ].map((s) => `${CARD}<p>$95 per person</p><p>${s}</p>`),
  `${CARD}<p>$95 per person, if you cancel by 5pm you will not be charged</p>`,
  "You will be charged $95 per person to the card on file at booking, no-shows are charged $25.",
  "No-shows are charged $25 and you will be charged $95 per person to the card on file at booking.",
  "No-shows are charged $25 and your card on file at booking will be charged $95 per person at booking.",
  // a cancellation fee with words before it, after the price of the booking
  "Your card will be charged $95 per person and all cancellations are charged $25",
  "Your card will be charged $95 per person and same-day cancellations are charged $25",
  "Your card will be charged $95 per person and all cancellations (or same-day cancellations) are charged $25",
  "Your card will be charged $95 per person, late cancellations will be charged $25.",
  "Your card will be charged $95 per person, but last minute cancellations incur a $25 fee.",
  // near "or your card", "don't make it", French cancellations and paying at the restaurant
  "You will be charged $95 and can cancel by phone or your account page.",
  "You will be charged $95 if you don't make changes.",
  "Vous serez facturé 95 $ et toute annulation sera facturée 25 $.",
  "Toute annulation sera facturée 25 $ et votre carte sera débitée de 95 $.",
  "Toute annulation est gratuite et l'expérience sera facturée 95 $.",
  "Aucune annulation, la réservation sera facturée 95 $.",
  `${CARD}<p>$125 per person</p><p>You'll pay the balance at the restaurant.</p>`,
  `${CARD}<p>$125 per person</p><p>You'll pay at the restaurant for drinks.</p>`,
  `${CARD}<p>$125 per person</p><p>You won't pay at the restaurant.</p>`,
  `${CARD}<p>$125 per person</p><p>Gratuity is paid at the restaurant.</p>`,
  `${CARD}<p>$125 per person</p><p>Pay at the restaurant</p>`,
  `${CARD}<p>$125 per person</p><p>Free parking at the restaurant.</p>`,
  // "in full" that isn't paid at the restaurant
  "The bill must be paid in full when you book.",
  "The menu must be paid in full before you dine at the restaurant.",
  "Your card will be charged in full, drinks are paid at the restaurant.",
  "Your card will be charged in full at the end of the booking process.",
  "The bill must be paid in full at the restaurant when you book.",
  "$50 is charged now, the rest must be paid in full at the restaurant.",
  // an on-site extra explains only a sentence of its own
  "You will be charged $95, valet parking $20.",
  "Your card will be charged $95 with valet parking.",
  "Valet parking is charged at $20 at booking.",
  "Kids under 10 are charged $25 and adults are charged $95.",
  "Kids under 10 are charged $25 to your card.",
  "Adults are charged $95, kids under 10 are charged $25.",
  "Split plates are charged $10. Your card will be charged $95.",
  `${CARD}<p>$95 per person</p><p>Parking $20</p>`,
  `${CARD}<p>$95 per person with valet parking</p>`,
  `${CARD}<p>$95 per person, parking $20</p>`,
  `${CARD}<div>Kids</div><div>$25.00</div>`,
  // the day of the booking, not of the visit
  "The bill must be paid in full on the day you book.",
  "The bill must be paid in full on the day of booking.",
  "Payment in full is due on the day of booking.",
  "Your card will be charged $95 on the day you book.",
  "Your card will be charged $95 on the day of booking.",
  "Your card will be charged $95 on the day your reservation is made.",
  "You will be charged $95 on the day you make your reservation.",
  // a late-cancellation fee after the charge doesn't excuse it
  "You will be charged $95 per person and reservations cancelled within 24 hours are charged $25.",
  "You will be charged $95 per person, and bookings cancelled within 24 hours will be charged $25.",
  "You will be charged $95 per person and guests who cancel within 24 hours are charged $25.",
  // a deposit for this party, or a charge after a checkout timer
  "A deposit may be required.",
  "For parties of 8 or more, a deposit may be required. A deposit of $50 is due.",
  "For parties of 8 or more, a deposit may be required and your card will be charged $95.",
  "For parties of 2 or more, a deposit is required.",
  "Your table is held for 5 minutes, after which your card will be charged $95.",
  "Your table is held for 5 minutes while you check out, after which a $95 fee is charged.",
  "Tables are held for 15 minutes, after which a $25 fee is charged at booking.",
  "You will be charged $95. Tables are held for 15 minutes, after which a $25 fee is charged.",
  `${CARD}<p>$95 per person</p><p>For parties of 8 or more, a deposit may be required.</p>`,
  // a final sale
  "All sales are final. $95 per person.",
  "$95 per person. All sales are final.",
  "<p>$95 per person</p><p>All ticket sales are final</p>",
  "Toutes les ventes sont finales. 95 $ par personne.",
  `${CARD}<p>Total: $125</p><p>You'll pay at the restaurant.</p>`,
  // a card surcharge or an outside dessert doesn't explain the price of the booking
  "Your card will be charged $95 plus a 3% surcharge.",
  "Your card will be charged $95 with a 3% surcharge on credit card payments.",
  "A 3% surcharge will be charged on credit card payments. Your card will be charged $95.",
  "Outside desserts are charged $5 and your card will be charged $95.",
  `${CARD}<p>$95 per person</p><p>Outside desserts are charged $5</p>`,
  `${CARD}<p>$95 per person</p><p>A 3% surcharge will be charged on credit card payments</p>`,
  // nor does a kind of payment that isn't taken
  "We cannot take payment by American Express, your card will be charged $95.",
  "We cannot take payment by phone when you book.",
  "We cannot take reservations without a deposit.",
  `${CARD}<p>$95 per person</p><p>We cannot take payment by American Express</p>`,
  // "when your reservation is confirmed" is the click
  "Payment will be processed when your reservation is confirmed",
  "Payment is taken once your booking is confirmed.",
  "Once your reservation is confirmed, payment will be processed.",
  "$95 per person will be collected as soon as your reservation is confirmed.",
  "You will be charged $95 per person, no cancellations once your reservation is confirmed.",
  "Your card will be charged $95 when your reservation is confirmed and no-shows are charged $25.",
  // tickets, counted
  "You are purchasing 2 tickets",
  "You're buying two tickets.",
  "By continuing you agree to purchase 2 tickets",
  // how the bill is paid doesn't excuse when, or another charge
  "Bills must be paid by card at booking.",
  "Bills must be paid by card when your reservation is confirmed.",
  "The menu must be paid by card.",
  "Bills must be paid by card and your card will be charged $95.",
  // a deposit for a party size, when the target's isn't known
  "For parties of 8 or more, a deposit is required.",
].forEach(blocks);

// The final button itself, relabelled.
for (const label of ["Pay and complete reservation", "Pay", "Submit payment", "Payer et réserver"]) {
  test(`blocks: the Complete button says "${label}"`, async () => {
    const r = await run("", { wrap: (form) => {
      const page = window.document.createElement("div");
      page.innerHTML = form;
      page.querySelector(COMPLETE).textContent = label;
      return page.innerHTML;
    } });
    assert.equal(r.clicks, 0);
    assert.match(r.outcome, /may charge you now/);
    assert.equal(r.charge, label);
  });
}

["<button type='button'>Pay $190.00</button>", "Pay US$190.00", "Pay A$190.00", "We require A$25 per person to hold your table",
  // a balance due
  "Balance due: $190", "Balance due $190.00", "<div>Balance due</div><div>$190.00</div>",
  // the "if" is about booking, not about a no-show: the $95 is charged at booking
  "If you book this menu, no-shows are charged $25 and you will be charged $95 to the card on file at booking.",
  "If you select this menu, a no-show fee applies and you will be charged $95 to the card on file at booking.",
  "When you book, late cancellations are charged $25, and you will be charged $95 to the card used at booking.",
  // near "... will be applied otherwise"
  "Should you need to cancel, please let us know 24 hours in advance. A charge of $95 per guest will be applied.",
  "Should you need to cancel, please let us know 24 hours in advance. A charge of $95 per guest will be applied at booking.",
  "Please cancel 24 hours in advance. You will be charged $95 unless stated otherwise.",
  "Please cancel 24 hours in advance. The $95 charge is non-refundable otherwise.",
  "Please cancel 24 hours in advance. You will be charged $95 today, no refunds otherwise.",
  "If you no-show, you will be charged $25. You will be charged $95 otherwise.",
  "Please arrive on time. You will be charged $95 per guest otherwise.",
  // sold in advance
  "Must be purchased in advance. $95 per person.",
  `${CARD}<p>Must be purchased in advance. $95 per person.</p>`,
  "This experience must be purchased in advance.",
  "Seats need to be purchased online.",
  "This menu must be pre-purchased.",
  // near "for private events"
  "A deposit is required for this private event.",
  "For private events, a deposit is required. A deposit is required.",
  "For private events, a deposit is required and your card will be charged $95.",
  "For private events and all reservations, a deposit is required.",
  // near "won't be charged unless you don't show. The restaurant may charge a fee ..."
  "The restaurant may charge a fee of $25.00 per person.",
  "You won't be charged unless you don't show. Your card will be charged $95.",
  "You won't be charged unless you don't show. The restaurant will charge a fee of $95 per person at booking.",
  "You won't be charged unless you don't show. The restaurant will charge a booking fee of $25.",
  "You won't be charged unless you complete your reservation. The restaurant may charge a fee of $25 per person.",
  "You won't be charged a fee unless you don't show. The restaurant will charge a fee of $95 for the menu.",
  // near a cover charge
  "A $10 cover charge is charged at booking.",
  "Your card will be charged a $10 cover charge.",
  "A $95 cover charge applies for New Year's Eve dinner.",
  "A $10 cover charge applies on Fridays and your card will be charged $95.",
  `${CARD}<p>$95 per person</p><p>A $10 cover charge applies on Fridays.</p>`,
].forEach(blocks);

// A card form next to an amount nobody explains can't be told from a payment form.
blocks(`${CARD}<p>$50.00</p>`);
blocks(`${CARD}<div>Card number</div><div>$50 per person</div>`);
blocks(`${CARD}<p>No cancellations</p><p>$50 per person</p>`);
blocks(`${CARD}<p>$50 minimum spend</p><p>$95 per person</p>`);
blocks(`${CARD}<p>Minimum 2 guests, $95 per person</p>`);
blocks(`${CARD}<p>Price: $190</p><p>Cancellation fee may apply</p>`);
blocks(`${CARD}<p>Price: $190</p><p>24-hour cancellation policy. $50 per person will be charged.</p>`);
blocks(`${CARD}<div>Price</div><div>$190.00</div><p>A $25 no-show fee applies.</p>`);
blocks(`${CARD}<p>$190 for 2 guests</p><p>Cancellation fee may apply</p>`);
// A discount or a menu's price explains itself, not the amount next to it.
blocks(`${CARD}<p>Use 1,000 points to get $10 off</p><p>$95 per person</p>`);
blocks(`${CARD}<p>$95 per person, $10 off with points</p>`);
blocks(`${CARD}<p>Prix fixe $65 per person</p><p>$130.00</p>`);
blocks(`${CARD}<p>Prix fixe $65 per person, paid at booking</p>`);
blocks(`${CARD}<p>Prix fixe menu: $130 for 2 guests</p>`);
blocks(`${CARD}<p>Prix fixe $130.00 for 2 guests</p>`);
blocks(`${CARD}<p>$130 prix fixe menu for 2 guests</p>`);

// A corkage or cake fee explains only its own amount, and "no tickets" explains none.
blocks(`${CARD}<p>Corkage: $35 per bottle</p><p>$95 per person</p>`);
blocks(`${CARD}<p>$95 per person, corkage $35 per bottle</p>`);
blocks(`${CARD}<p>$95 per person, corkage included</p>`);
blocks(`${CARD}<p>$95 per person corkage included</p>`);
blocks(`${CARD}<p>$95 per person plus $5 cake fee</p>`);
blocks(`${CARD}<p>Cake decorating class $95 per person</p>`);
blocks(`${CARD}<p>No tickets required</p><p>$95 per person</p>`);

// A late-cancellation amount explains only itself.
blocks(`${CARD}<p>24 hours notice of cancellation, otherwise your card will be charged $50</p><p>$95 per person</p>`);

// Nor does a cancellation policy's amount or a notice period explain another amount.
blocks(`${CARD}<p>24-hour cancellation policy: $25 per person</p><p>$95 per person</p>`);
blocks(`${CARD}<h3>24-hour cancellation policy</h3><p>$25 per person</p><p>$95 per person</p>`);
blocks(`${CARD}<p>$95 per person</p><h3>24-hour cancellation policy</h3><p>$25 per person</p>`);
blocks(`${CARD}<h3>24-hour cancellation policy</h3><p>$190 for 2 guests</p>`);
blocks(`${CARD}<h3>24-hour cancellation policy</h3><p>$95 per person at booking</p>`);
blocks(`${CARD}<h3>24-hour cancellation policy</h3><p>$190.00</p>`);
blocks(`${CARD}<p>24 hours notice is required, otherwise a $25 per person fee applies</p><p>$95 per person</p>`);
blocks(`${CARD}<p>24 hours notice is required to book, otherwise $95 per person</p>`);

// Nor do cancellation words that name no fee: a policy's heading or link, free cancellation, a Cancel button.
for (const s of ["<h3>Cancellation policy</h3>", "<a href='#'>Cancellation policy</a>", "<button type='button'>Cancel</button>",
  "<p>Cancellation policy applies.</p>", "<p>Free cancellation until 5pm.</p>", "<p>Cancellation is free until 5pm.</p>",
  "<p>Cancel free of charge until 5pm.</p>", "<p>Cancel without penalty up to 24 hours before.</p>", "<p>Cancel for free within 24 hours of booking.</p>",
  "<p>If you need to cancel, please call us.</p>", "<p>Annulation gratuite jusqu'à 17 h</p>", "<p>Annulation sans frais</p>"]) {
  blocks(`${CARD}<p>Experience, $125 per person</p>${s}`);
  blocks(`${CARD}${s}<p>Experience, $125 per person</p>`);
}
// Terms that name the fee still do.
for (const s of ["<h3>Cancellation policy</h3><p>A $25 fee applies if you cancel within 24 hours.</p>",
  "<h3>Cancellation policy</h3><p>No-shows will be charged.</p>", "<p>Cancellation fee may apply</p>", "<p>Late cancellation policy</p>"]) books(`${CARD}<p>Experience, $125 per person</p>${s}`);
books(`${CARD}<p>If you cancel within 24 hours:</p><p>$25 per person</p>`);
books(`${CARD}<p>Cancellations within 24 hours</p><p>$25 per person</p>`);

// Free to cancel says nothing about the price.
for (const s of ["You won't be charged if you need to cancel.", "Your card won't be charged if you cancel.",
  "We won't charge your card if you need to cancel.", "No charge if you need to cancel.",
  "You won't be charged a fee should you need to cancel."]) blocks(`${CARD}<p>$95 per person</p><p>${s}</p>`);

blocks(`${CARD}<p>$95 per person, won't be charged if you need to cancel</p>`);

// Only text saying no money is taken now explains the amount, not a heading or a fee that isn't charged.
for (const other of [
  "Payment method", "Payment details", "Payment information", "Payment options", "No payment method on file",
  "We don't require payment details by phone.", "Deposit policy", "Prepaid cards are not accepted.",
  "Booking fee: $0.00", "You won't be charged a booking fee.", "We don't charge you a booking fee.",
  "You will not be charged more than the price shown.", "We won't charge your card until you confirm.",
  "You can cancel free of charge until 5pm.", "You do not need to print anything.", "Modification sans frais",
]) blocks(`${CARD}<h3>${other}</h3><p>$95 per person</p>`);

// ---------------------------------------------------------------- ordinary reservations and card holds
[
  "",
  CARD,
  "Your card will not be charged today",
  "You will not be charged today; no payment due now",
  "Cancellation policy: no deposit required",
  "Gift cards and tickets available",
  "Cancellations are non-refundable within 24h",
  "Payment now accepted: Visa",
  "You won't be charged today.",
  "You won’t be charged now.",
  "A cancellation fee of $25 per person applies if you cancel.",
  "$25 no-show fee",
  "No deposit required",
  "No deposit or prepayment required.",
  "A deposit is not required.",
  "We do not require a deposit.",
  "Book without a deposit.",
  "No payment is required today.",
  "This is not a prepaid reservation.",
  "Deposit: none",
  "Due today: $0.00",
  "<div>Due today</div><div>$0.00</div>",
  "You will <b>not</b> be charged today",
  "Prepaid cards are not accepted.",
  "Your card will not be charged unless you cancel late or don't show up.",
  "Your card will only be charged if you cancel within 24 hours.",
  "You will be charged $25 per person if you cancel less than 24 hours before.",
  "If you no-show, you will be charged $50 per person.",
  "If you do not arrive and you have not cancelled, you will be charged $50 per person.",
  "If you cancel within 24 hours, a cancellation fee applies and your card will be charged $25.",
  "If you no-show, you will be charged the amount shown at booking.",
  "No-shows will be charged $50.00 per person.",
  "Reservations cancelled within 24 hours will be charged $25 per guest.",
  "Cancel up to 24 hours before. After that, your card will be charged $25 per person.",
  "A credit card is required to hold your table; a $25 per person no-show fee applies.",
  "A payment method is required to confirm your reservation.",
  "Card details are collected at the time of booking.",
  "A temporary hold of $50 will be placed on your card.",
  "A minimum spend of $100 per person is required.",
  "An 18% gratuity will be charged for parties of 6 or more.",
  "Payment is due at the restaurant.",
  `${CARD}<p>A $25 per person no-show fee applies.</p>`,
  `${CARD}<p>You will not be charged today.</p><p>Prix fixe menu: $65 per person</p>`,
  `${CARD}<p>$30 and under</p><p>$$ 4.5 stars</p>`,
  "<footer><p>Tickets are prepaid. Deposit required.</p></footer>",
  "<nav><p>Tickets are prepaid. Deposit required.</p></nav>",
  "<header><p>Tickets are prepaid. Deposit required.</p></header>",
  "<script type='text/plain'>Deposit required</script>",
  // French
  "Aucun dépôt requis",
  "Aucun acompte n’est exigé.",
  "Aucun paiement n’est requis aujourd’hui.",
  "Votre carte ne sera pas débitée aujourd’hui.",
  "Vous ne serez pas facturé maintenant.",
  "Des frais de 25 $ par personne seront facturés en cas de non-présentation.",
  "Si vous annulez moins de 24 heures avant, votre carte sera débitée de 25 $.",
  // more wordings, tried after the rules were written
  "Your credit card is only used to hold the reservation.",
  "We will not charge your card unless you fail to show up.",
  "Your card won't be charged unless you cancel with less than 24 hours notice.",
  "A charge of $40 per person applies to no-shows.",
  "Late cancellations will incur a $25 per person charge.",
  "In the event of a no-show, your card will be charged $25 per person.",
  "Failure to cancel 24 hours in advance will result in a $50 charge.",
  "Please cancel at least 24 hours in advance to avoid a $25 per person charge.",
  "Failure to show will result in your card being charged $25 per person.",
  "You must cancel 24 hours in advance or you will be charged $25 per person.",
  "To avoid being charged, cancel 24 hours in advance.",
  "Should you need to cancel, please do so 48 hours in advance to avoid a $50 fee.",
  "Nothing is due today.",
  "No charge today.",
  "You will not be charged at this time.",
  "No charge will be made to your card at the time of booking.",
  "We don't take deposits.",
  "We do not accept deposits.",
  "We don't accept deposits or prepayments for this restaurant.",
  "Deposits are not accepted.",
  "We do not accept deposits at this restaurant.",
  `${CARD}<p>$95 per person</p><p>We do not accept deposits.</p>`,
  "No deposits.",
  "No pre-payment needed",
  "There is no deposit required for this reservation.",
  "Your card details are required to secure your reservation. No payment will be taken now.",
  "No money will be taken from your card at booking.",
  "No upfront payment required",
  "No immediate payment required.",
  "Credit card required",
  "A credit card is required to complete this reservation.",
  "You will only be charged for a no-show.",
  "Payment will be taken at the restaurant.",
  "Cancellation fee: $25.00 per person",
  "<div>No-show fee</div><div>$25.00</div>",
  "Your card will not be charged when you book.",
  "We ask for a credit card to secure your booking; nothing will be charged now.",
  "Neither a deposit nor a prepayment is required.",
  "You don't pay anything now.",
  "Pay nothing today",
  "You won't pay anything today",
  "This is not a charge.",
  "This is a hold, not a charge.",
  "The restaurant does not require a deposit or prepayment.",
  "Cancellations made less than 24 hours before will be charged $25 per person.",
  "Guests who do not cancel within 24 hours will be charged $30.",
  "Cancel for free up to 24 hours before; later cancellations are charged $25 per person.",
  "For no-shows we charge $25 per person.",
  "Corkage fee is $30 per bottle",
  "Payment by cash or card at the restaurant",
  "Votre carte ne sera débitée qu'en cas de non-présentation.",
  "Aucuns frais ne seront prélevés aujourd'hui.",
  "Aucun montant ne sera débité maintenant.",
  "Vous ne paierez rien aujourd'hui.",
  "Une carte de crédit est requise pour garantir la réservation.",
  "<input autocomplete='cc-number'><p>Your card is only charged for no-shows.</p><p>$25.00</p>",
  "If you need to cancel, do so by 5 PM, otherwise your card will be charged $25 per person.",
  "$25/person will be charged if cancelled after Dec 19.",
  "Fee for late cancellation: $25 per person",
  "A late cancellation or no-show will result in a charge of $25 per person to the card on file.",
  "A $25 cancellation charge per person applies within 24 hours.",
  "You may cancel free of charge until 7 PM.",
  "The card will only be charged should you not honour your booking.",
  "Card is held as a guarantee only and is not charged.",
  "Your card is safe: we never charge it for bookings.",
  "Your card will not be charged for this reservation.",
  "Your card will not be charged now, only if you no-show.",
  "There will be no charge unless you no-show.",
  "Reservations without cancellation notice will be charged $25.",
  "By confirming you agree that a $25 fee may be charged for no-shows.",
  "Parties that arrive short will be charged $25 per missing guest.",
  "We hold tables for 15 minutes.",
  "Tasting menu $95 per person",
  "Kids eat free today",
  "Please pay your bill in one payment",
  "We are cash only.",
  "Allergies must be declared in advance.",
  "Gift cards can be purchased online.",
  "Book now, pay later at the restaurant.",
  "No booking fee.",
  "Booking fee: $0.00",
  "$0 due now",
  "Total: $0.00",
  "Free cancellation",
  "Your reservation is free.",
  "Cancellation fees are charged at $25 per person.",
  "Dépôt non requis",
  "Aucun prépaiement nécessaire",
  "Des frais d'annulation de 25 $ par personne s'appliquent.",
  "Vous serez facturé 25 $ si vous ne vous présentez pas.",
  "La carte sert uniquement de garantie.",
  "Annulation gratuite jusqu'à 24 h avant, sinon 25 $ par personne seront facturés.",
  "No-show or late cancellation: $25 per person",
  "You will not be charged unless you do not show up.",
  "Your credit card will be charged $50 per person for no shows or cancellations within 24 hours.",
  "A valid card is required. The restaurant may charge $25 per person for no-shows.",
  "Your card will not be charged at the time of booking. However, a $25 fee will be charged if you cancel late.",
  "We don't charge anything until you dine.",
  "No deposit required!",
  "No deposit is required for this booking.",
  "No deposit needed today",
  "Zero deposit",
  "You are not required to pay a deposit.",
  "Deposits are not required.",
  "There's no charge to book.",
  "Payment is made at the restaurant.",
  "You will pay at the restaurant.",
  "Points will be added after your visit.",
  "Get a $20 reward after 2 bookings",
  "Your card is not charged at booking",
  // notice given "N hours in advance", "in full" for a no-show, "p.m." mid-sentence
  "Your card will be charged $25 per person for cancellations made less than 24 hours in advance.",
  "A $25 per person fee is charged for no-shows and cancellations made less than 48 hours in advance.",
  "$25 per person will be charged for reservations not cancelled 24 hours in advance.",
  "No-shows will be charged the menu price in full.",
  "If you cancel after 7:00 p.m. on Dec 19 you will be charged $50 per person",
  "If you cancel after 7:00 P.M. EST you will be charged $50 per person",
  // free cancellation up to a time, then a fee
  "Free cancellation until 5pm. After that, a $25 fee will be charged.",
  "Free cancellation until 5pm. After 5pm, a $25 fee will be charged.",
  "Free cancellation until 5 p.m. After that, a $25 fee will be charged.",
  "Free cancellation until 5pm, after that a $25 fee will be charged.",
  "You may cancel until 5pm. After that, a $25 fee will be charged.",
  "You can cancel free of charge until 5pm. After that, your card will be charged $25 per person.",
  "You can cancel up to 24 hours before, after which you will be charged $25 per person.",
  "If you cannot cancel 24 hours before, you will be charged $25 per person.",
  "You will be charged $25 per person for late arrivals, no-shows and cancellations.",
  "You will not be charged a deposit today",
  "You won't be charged any deposit or prepayment.",
  `${CARD}<p>$50 minimum spend</p>`,
  `${CARD}<p>Minimum spend: $50 per person</p>`,
  // near the wordings that block
  "If you no-show, $25 per person will be collected.",
  "The $95 menu price is not collected at booking.",
  "No upfront costs.",
  "<div><span>$</span><span>0</span><span>.00</span> due today</div>",
  // "don't", "aren't"
  "If you don't show up, you will be charged $50.",
  "If you don’t arrive, your card will be charged $50 per person.",
  "You will be charged $50 per person if you didn't show up.",
  "Tables that weren't cancelled will be charged $25 per person.",
  // the cancellation is what's charged
  "Same-day cancellations are charged $25",
  "Same-day cancellations will be charged $25 per person.",
  "Same-day cancellations incur a $25 charge.",
  "Within 24 hours of your reservation, cancellations will be charged $50",
  "Within 24 hours of your reservation, cancellations and no-shows will be charged $50 per person.",
  "On weekends, cancellations made within 48 hours are charged $50 per person.",
  // <span>s displayed as separate lines
  "<div><span style='display:block'>No-show policy</span><span style='display:block'>You will be charged $50 per person.</span></div>",
  "<div><span style='display:block'>Free cancellation until 5pm.</span><span style='display:block'>After that, a $25 fee will be charged.</span></div>",
  "<div><span style='display:block'>Tickets available</span><span style='display:block'>$20 reward</span></div>",
  "<div style='display:flex'><span>No-show fee</span><span>$25.00</span></div>",
  "<p>You will <span style='display:inline-block'>not</span> be charged today</p>",
  // a condition in the block above
  "<p>Free cancellation until 5pm.</p><p>After that, a $25 fee will be charged.</p>",
  "<ul><li>You may cancel until 5pm</li><li>After that, your card will be charged $25 per person.</li></ul>",
  "<h3>No-show policy</h3><p>You will be charged $50 per person.</p>",
  "<h3>No-show &amp; late cancellation policy</h3><div><p>We hold tables for 15 minutes. Your card will be charged $25 per person.</p></div>",
  "<h3>Cancellation and no-show policy:</h3><p>A $25 per person fee will be charged.</p>",
  // not shown
  "<div hidden>Deposit required</div>",
  "<div style='display:none'><p>Deposit required</p></div>",
  "<style>.off { display: none }</style><p class='off'>Total due today: $85.00</p>",
  "<p style='visibility:hidden'>Deposit required</p>",
  "<select><option>Standard</option><option>Chef's counter, deposit required</option></select>",
  // gratuity for a party size
  "20% gratuity will be charged for parties of 6+",
  "A 20% gratuity will be charged for parties of 6 and up.",
  "Parties of 6+ will be charged a 20% gratuity.",
  "A 20% gratuity will be charged for 6+ guests.",
  "An 18% gratuity and service charge will be charged for parties of 8+.",
  // arriving late
  "If you arrive late, a $25 fee will be charged",
  "If you arrive more than 15 minutes late, you will be charged $25 per person.",
  "A $25 fee will be charged if you arrive late.",
  "Late arrivals will be charged $25 per person.",
  "Guests arriving more than 15 minutes late will be charged $25 per person.",
  "If you arrive 15+ minutes late, a $25 fee will be charged.",
  "Guests who are 15 minutes late will be charged $25.",
  // short notice is a late cancellation
  "Less than 24 hours notice will be charged $25 per person.",
  "Less than 24 hours' notice will be charged $25 per person.",
  "Your card will be charged $25 per person with less than 48 hours notice.",
  "Without 24 hours notice, your card will be charged $25 per person.",
  "24 hours notice of cancellation, otherwise your card will be charged $50",
  "We require 24 hours' notice of cancellation, otherwise your card will be charged $50 per person.",
  "Please give at least 48 hours notice to cancel, otherwise you will be charged $50.",
  "24 hours cancellation notice is required. Otherwise, your card will be charged $50.",
  `${CARD}<h3>Payment details</h3><p>24 hours notice of cancellation, otherwise your card will be charged $50</p>`,
  `${CARD}<p>24 hours notice of cancellation. Otherwise, your card will be charged $50.</p>`,
  // near the payment lines that block
  "No payment at time of booking.",
  "Payment at booking is not required.",
  "Payment on completion of your meal.",
  "No-show payment: $25",
  "If you no-show, $25 per person will be processed.",
  "Payment at the restaurant: $65 per person",
  "Refunds of $50 are processed in 5 days.",
  // near the pay buttons and "applied to your card"
  "Apple Pay",
  "Submit payment details to hold your table.",
  "Book and pay at the restaurant.",
  "A $50 hold will be applied to your card at booking.",
  "A $25 fee will be applied to your card if you no-show.",
  // charged only after the meal
  "Your card won't be charged until you dine",
  "You will not be charged until after your meal.",
  "Nothing is due until you dine.",
  // a notice period says the charge is for cancelling late
  "24-hour cancellation policy. $50 per person will be charged.",
  "<h3>24-hour cancellation policy</h3><p>$50 per person will be charged.</p>",
  "No-show policy. You will be charged $50 per person.",
  `${CARD}<p>24-hour cancellation policy. $50 per person will be charged.</p>`,
  // a card form and an amount that isn't the price of the booking
  `${CARD}<p>Use 1,000 points to get $10 off</p>`,
  `${CARD}<p>Save $10 with points</p>`,
  `${CARD}<p>Redeem 2,000 points for a $20 reward</p>`,
  `${CARD}<p>Prix fixe $65 per person</p>`,
  `${CARD}<p>Prix fixe menu: $65.00 per person</p>`,
  `${CARD}<p>$65 per person prix fixe</p>`,
  `${CARD}<p>$65 3-course menu</p>`,
  // a card form, an amount and text saying no money is taken now
  ...["You will not be charged today.", "You won't be charged now.", "We will not charge your card today.", "No deposit required",
    "No payment is required today.", "A deposit is not required.", "We do not require a deposit.", "Nothing is due today.",
    "Due today: $0.00", "$0 due now", "Deposit: none", "This is a hold, not a charge.", "Your card won't be charged until you dine.",
    "Aucun acompte n’est exigé.", "Aucuns frais ne seront prélevés aujourd'hui.", "Votre carte ne sera pas débitée aujourd’hui.",
  ].map((s) => `${CARD}<h3>Payment method</h3><p>$95 per person</p><p>${s}</p>`),
  `${CARD}<h3>Payment method</h3>`,
  `${CARD}<h3>Payment method</h3><p>A $25 per person no-show fee applies.</p>`,
  // a card form, a price that isn't the checkout's and a hold
  `${CARD}<p>Tasting menu $95 per person</p><p>Cancellation fee may apply</p>`,
  `${CARD}<p>Menu price: $95</p><p>A $25 no-show fee applies.</p>`,
  `${CARD}<p>Price: $31 to $50</p><p>Cancellation fee may apply</p>`,
  `${CARD}<p>Save A$10 with points</p>`,
  "Balance due: $0.00",
  "No-show fee due: $25",
  `${CARD}<p>Price: $95 per person</p><p>You will only be charged if you no-show.</p>`,
  // no tickets
  "No tickets required",
  "No ticket is needed for this reservation.",
  "Tickets are not required.",
  "You don't need to buy tickets",
  "You do not need a ticket.",
  "You do not need to purchase tickets in advance.",
  "This isn't a ticketed event.",
  "Music tickets sold separately at the door",
  "Live music tonight, tickets are sold at the door.",
  // a fee for changing the party size
  "Changes to party size within 24 hours will be charged $25",
  "Changes to your party size within 24 hours will be charged $25 per person.",
  "Party size reductions within 24 hours will be charged $25 per guest.",
  "Within 24 hours, changes to party size will be charged $25.",
  "Changes to party size and cancellations within 24 hours will be charged $25.",
  "If you reduce your party size within 24 hours, you will be charged $25 per person.",
  "A $25 fee will be charged if your party size changes within 24 hours.",
  "You will be charged $25 per person for changes to party size within 24 hours.",
  `${CARD}<p>Changes to party size within 24 hours will be charged $25</p>`,
  // a card form and an extra paid at the restaurant
  `${CARD}<p>Corkage: $35 per bottle</p>`,
  `${CARD}<p>Corkage fee is CA$35</p>`,
  `${CARD}<p>Corkage (750ml): $35</p>`,
  `${CARD}<div>Corkage</div><div>$35.00</div>`,
  `${CARD}<p>$35 corkage per bottle, $70 per magnum</p>`,
  `${CARD}<p>Cake cutting fee: $5 per person</p>`,
  `${CARD}<p>Cake fee $5 per person</p>`,
  `${CARD}<p>A $5 per person cake fee applies.</p>`,
  `${CARD}<p>$5 per person for outside cakes</p>`,
  // near "we bill / debit your card"
  "If you no-show, we will debit your card $25 per person.",
  "We will bill your card $25 for late cancellations.",
  "We will not debit your card today.",
  "Your $10 reward is applied to your final bill.",
  "Credit and debit cards accepted now",
  // the card used at booking
  "No-shows will be charged $25 per person to the card used at booking",
  "If you no-show, the card you provided at the time of booking will be charged $25 per person.",
  "No-shows will be charged $25 per person to the card on file at booking",
  "Late cancellations and no-shows will be charged $25 per person to the card on file at the time of booking.",
  "If you no-show, the card on file at booking will be charged $25 per person.",
  "We will charge the card on file at booking $25 per person if you no-show.",
  "If you cancel within 24 hours, a cancellation fee applies and you will be charged $25 to the card used at booking.",
  "No-shows will be charged $25 per person or $50 per table to the card on file at booking.",
  "No-shows will be charged $25, or $50 for same-day cancellations, to the card on file at booking.",
  "We will charge the card on file at booking $25 per person if you no-show, or $50 if you cancel the same day.",
  "The card on file at booking will be charged $25 plus tax if you no-show.",
  "The card on file at booking will be charged for a late cancellation or no-show.",
  // cancel first, and what happens otherwise
  `${CARD}<p>If you cancel by 5pm you will not be charged, otherwise $25 per person.</p>`,
  `${CARD}<p>If you cancel by 5pm you will not be charged. Otherwise, a $25 per person fee applies.</p>`,
  `${CARD}<p>If you cancel by 5pm you will not be charged. After that, a $25 per person fee applies.</p>`,
  `${CARD}<p>$25 per person</p><p>If you cancel by 5pm you will not be charged, but no-shows will be charged.</p>`,
  `${CARD}<p>$95 per person</p><p>Cancel any time, you will not be charged today.</p>`,
  // cancellations with words before them
  "Late cancellations are charged $25, same-day cancellations are charged $50.",
  "You will be charged $25 per person for no-shows and same-day cancellations.",
  "A $25 fee for no-shows and same-day cancellations will be charged.",
  "You will be charged $25 per person, if cancellations are made within 24 hours.",
  // a card form and a late-cancellation amount
  `${CARD}<h3>24-hour cancellation policy</h3><p>$25 per person</p>`,
  `${CARD}<h3>48 hour cancellation policy:</h3><div>CA$25.00 per guest</div>`,
  `${CARD}<div>24-hour cancellation policy. $25 per person</div>`,
  `${CARD}<p>24-hour cancellation policy: $25 per person</p>`,
  `${CARD}<p>24 hours notice is required, otherwise a $25 per person fee applies</p>`,
  `${CARD}<p>24 hours' notice is required. Otherwise, a $25 per person fee applies.</p>`,
  // near the wordings that block
  "Your card will be charged $25 per person for late arrivals and no-shows.",
  "Payment upon completing your meal.",
  "You will not be charged upon completing your reservation.",
  `${CARD}<p>$95 per person</p><p>You won't be charged unless you cancel late.</p>`,
  `${CARD}<p>$95 per person</p><p>You won't be charged now, only if you cancel late.</p>`,
  `${CARD}<p>You won't be charged if you cancel 24 hours in advance, otherwise $25 per person.</p>`,
  `${CARD}<p>You won't be charged if you cancel 24 hours in advance. Otherwise, a $25 per person fee applies.</p>`,
  "Your card details will be processed at booking.",
  `${CARD}<p>You won't be charged if you cancel up to 24 hours before. After that, a $25 per person fee applies.</p>`,
  // cancel "or your card will be charged"
  "Please cancel 24 hours in advance or your card will be charged $25 per person",
  "Please cancel 24 hours in advance or your credit card will be charged a $25 fee.",
  `${CARD}<p>Cancel 24 hours in advance or your card will be charged $25 per person.</p>`,
  // not making it is a no-show
  "Your card will be charged $25 if you don't make it",
  "If you can’t make it, you will be charged $25 per person.",
  "If you cannot make it, you will be charged $25 per person.",
  // French: the cancellation is what's charged
  "Toute annulation à moins de 24 h sera facturée 25 $",
  "Toute annulation ou non-présentation sera facturée 25 $ par personne.",
  "Les annulations tardives seront facturées 25 $ par personne.",
  // a card form, a price and paying at the restaurant
  `${CARD}<p>$125 per person</p><p>You'll pay at the restaurant</p>`,
  `${CARD}<p>$125 per person</p><p>You will pay at the restaurant after your meal.</p>`,
  `${CARD}<p>$125 per person</p><p>Payment will be taken at the restaurant.</p>`,
  `${CARD}<p>125 $ par personne</p><p>Vous paierez au restaurant.</p>`,
  // the bill, "in full", at the restaurant
  "The bill must be paid in full at the restaurant.",
  "The bill must be paid in full at the end of the meal.",
  "Bills must be paid in full by cash or credit card at the restaurant.",
  "The bill must be paid at the restaurant in full.",
  "Payment in full is due at the restaurant.",
  "Payment in full is required at the end of your meal.",
  // the day of the visit
  "The bill must be paid in full on the day.",
  "The bill must be paid in full on the day of your visit.",
  "Your card will be charged $95 on the day of your reservation.",
  // reservations cancelled late, on their own
  "Reservations cancelled within 24 hours are charged $25.",
  "No-shows are charged $50 and reservations cancelled within 24 hours are charged $25.",
  // a deposit for larger parties
  "For parties of 8 or more, a deposit may be required",
  "A deposit may be required for parties of 8+.",
  `${CARD}<p>For parties of 8 or more, a $25 per person deposit may be required.</p>`,
  // the table is given up after a while
  "Your table will be held for 15 minutes, after which a $25 fee is charged.",
  "Your table will be held for 15 minutes after your reservation time, after which a $25 per person fee will be charged.",
  "Tables are held for 15 minutes. After that, a $25 fee is charged.",
  "There is a 15-minute grace period, after which a $25 late fee may be charged.",
  `${CARD}<p>Your table will be held for 15 minutes, after which a $25 fee is charged.</p>`,
  // extras on the restaurant's bill
  "Split plates are charged $10",
  "Split plates will be charged $10 each.",
  "Splitting a plate will incur a $10 charge.",
  "A $10 charge applies to split plates.",
  "A $10 split plate fee will be charged.",
  "We charge $10 for split plates.",
  "Kids under 10 are charged $25",
  "Children aged 4 to 12 will be charged $25 per child.",
  "Kids (under 10) pay $25.",
  "We charge $25 for kids under 10.",
  "Valet parking is charged at $20",
  "Parking is charged at $20 per vehicle.",
  "$20 will be charged for valet parking.",
  `${CARD}<p>Parking $20</p>`,
  `${CARD}<div>Valet parking</div><div>$20.00</div>`,
  `${CARD}<p>Valet parking is available for $20 per car.</p>`,
  `${CARD}<p>Split plates are charged $10</p>`,
  `${CARD}<p>$10 split plate fee</p>`,
  `${CARD}<p>Kids under 10 are charged $25</p>`,
  "Gift card sales are final.",
  "Outside desserts are charged $5",
  "Outside cakes will be charged $5 per person.",
  "A $5 per person fee will be charged for outside desserts.",
  `${CARD}<p>Outside dessert fee: $5</p>`,
  // a surcharge on the restaurant's bill
  "3% surcharge will be charged on credit card payments",
  "A 2.5% surcharge is charged on all credit card transactions.",
  "Credit card payments will be charged a 3% processing fee.",
  // a kind of payment that isn't taken
  "We cannot take payment by American Express",
  "We are unable to take payment by cheque.",
  // how the restaurant's bill is paid
  "Bills must be paid by card",
  "The bill must be paid by credit or debit card.",
  "All bills must be paid in cash or by card at the restaurant.",
  "Your bill must be paid with one card.",
  // near "when your reservation is confirmed" and "purchasing 2 tickets"
  "No payment will be taken when your reservation is confirmed.",
  "You will be charged $25 for cancellations made after your reservation is confirmed.",
  "No-shows will be charged $25 per person to the card provided when your reservation is made.",
  "Payment details are collected once your reservation is confirmed.",
  "You are not purchasing tickets.",
  // "otherwise" at the end of the sentence
  ...["Should you need to cancel, please let us know 24 hours in advance. A charge of $25 per guest will be applied otherwise.",
    "Please cancel 24 hours in advance. You will be charged $25 per person otherwise.",
    "We ask for 24 hours' notice to cancel. A $25 per person fee applies otherwise.",
    "Please let us know 24 hours in advance if you need to cancel; your card will be charged $25 per guest otherwise.",
  ].flatMap((h) => [h, `${CARD}<p>${h}</p>`]),
  // an "if" about booking with only a no-show fee, and an "if" about being late
  "If you book this menu, no-shows are charged $25 to the card on file at booking.",
  "If you need to cancel within 24 hours, a fee applies and you will be charged $25 to the card on file at booking.",
  "If you are more than 15 minutes late, a fee applies and you will be charged $25 to the card on file at booking.",
  // a deposit for private events
  "For private events, a deposit is required.",
  "A $500 deposit is required for private events.",
  "Private parties require a deposit.",
  `${CARD}<p>For private events, a deposit is required.</p>`,
  // "not charged unless you don't show", then the fee
  ...["You won't be charged unless you don't show or cancel after 7:30 PM. The restaurant may charge a fee of $25.00 per person.",
    "You won’t be charged unless you don’t show or cancel after 7:30 p.m. The restaurant may charge a fee of $25.00 per person.",
    "Your card will not be charged unless you cancel late. A $25 per person fee will be charged.",
    "You will only be charged if you no-show. You will be charged a fee of $25 per person.",
  ].flatMap((h) => [h, `${CARD}<p>${h}</p>`]),
  "<p>You won't be charged unless you don't show or cancel after 7:30 PM.</p><p>The restaurant may charge a fee of $25.00 per person.</p>",
  // a cover charge at the restaurant
  "A $10 cover charge applies on Fridays.",
  "A $10 per person cover charge applies on Fridays and Saturdays.",
  "There is a $10 cover charge for live music on weekends.",
  "On Fridays, a $10 cover charge will be added to your bill.",
  "Cover charge: $10 per person",
  "A cover charge of $10 applies on Friday nights.",
  `${CARD}<p>A $10 cover charge applies on Fridays.</p>`,
  // not the booking that is bought
  "Gift cards must be purchased in advance.",
  "Tickets do not need to be purchased in advance.",
  "Tickets don't need to be purchased in advance.",
  "Drinks must be purchased at the restaurant.",
].forEach(books);

for (const html of [
  "For parties of 8 or more, a deposit may be required.",
  "For parties of 8 or more, a deposit is required",
  "For parties of 8 or more, a deposit will be required.",
  "For groups of 8+ guests, a deposit of $25 per person will be charged.",
  "Parties of 8 or more require a deposit",
  "Parties of 8 or more will require a $25 per person deposit.",
  "A deposit is required for parties of 8 or more.",
  `${CARD}<p>Parties of 8 or more require a $25 deposit.</p>`,
  "For parties of eight or more, a deposit is required.",
  "Parties of eight or more guests require a $25 per person deposit.",
  "A deposit is required for groups larger than 7.",
  "Groups of more than seven people require a deposit.",
  "For parties over 7, a deposit will be required.",
  "Parties of 8-12 require a deposit.",
  "A deposit is required for groups of 8 to 10 guests.",
  "For groups between 8 and 12, a deposit is required.",
]) {
  test(`counts only when the target's party is that large: ${html}`, async () => {
    for (const [party_size, clicks] of [[2, 1], [7, 1], [8, 0], [10, 0]]) {
      const r = await run(html, { check: { party_size } });
      assert.equal(r.clicks, clicks, `party of ${party_size}`);
    }
  });
}

// "Larger parties" without a number: from 5 it may be about this table.
for (const html of [
  "For larger parties, a deposit may be required.",
  "A deposit may be required for larger parties.",
  "Larger parties may require a deposit.",
  "For large groups, a deposit is required.",
  "Large parties require a $25 per person deposit.",
  `${CARD}<p>For larger parties, a $25 per person deposit may be required.</p>`,
]) {
  test(`counts only for a party of 5 or more: ${html}`, async () => {
    for (const [party_size, clicks] of [[1, 1], [2, 1], [4, 1], [5, 0], [8, 0]]) {
      const r = await run(html, { check: { party_size } });
      assert.equal(r.clicks, clicks, `party of ${party_size}`);
    }
  });
}

test("a deposit for larger parties of 8 or more counts from 8", async () => {
  for (const [party_size, clicks] of [[2, 1], [7, 1], [8, 0]]) {
    const r = await run("For larger parties of 8 or more, a deposit is required.", { check: { party_size } });
    assert.equal(r.clicks, clicks, `party of ${party_size}`);
  }
});

test("a deposit for parties of 6-10 or larger than 8 counts from 6 and from 9", async () => {
  for (const [html, from] of [["Parties of 6-10 require a deposit.", 6], ["Groups larger than 8 require a deposit.", 9]]) {
    for (const party_size of [2, from - 1, from]) {
      const r = await run(html, { check: { party_size } });
      assert.equal(r.clicks, party_size < from ? 1 : 0, `${html} party of ${party_size}`);
    }
  }
});

test("a large party's deposit doesn't excuse another charge for a party of 2", async () => {
  for (const html of [
    "Parties of 8 or more require a deposit. Your card will be charged $95.",
    "Parties of 8 or more require a deposit and your card will be charged $95.",
    "For parties of 8 or more, a deposit is required, smaller parties prepay in full.",
    "For parties of 2 or more, a deposit is required.",
    "For parties of two or more, a deposit is required.",
    "Parties of 2-6 require a deposit.",
    "Groups larger than 1 require a deposit.",
    "For larger parties, a deposit may be required. A deposit is required.",
    "For larger parties, a deposit is required and your card will be charged $95.",
    "Groups larger than 8 require a deposit and your card will be charged $95.",
    "A deposit is required.",
  ]) {
    const r = await run(html, { check: { party_size: 2 } });
    assert.equal(r.clicks, 0, html);
    assert.match(r.outcome, /may charge you now/);
  }
});

test("books: a hidden block next to the app's root element doesn't make the site's header count", async () => {
  const r = await run("", { wrap: (form) => `<div id="root"><header>Deposit required</header>${form}</div><div hidden>Menu</div>` });
  assert.equal(r.charge, null);
  assert.equal(r.clicks, 1);
});

// The site's header and footer usually sit in one wrapper around the whole page.
test("books: site chrome inside the app's root element", async () => {
  const r = await run("", { wrap: (form) => `<div id="root"><div><header>Deposit required</header>${form}` +
    "<footer>Tickets are prepaid</footer></div></div><script></script>" });
  assert.equal(r.charge, null);
  assert.equal(r.clicks, 1);
});

// The bot's own bar (content.js puts it first in <body>) shows the target's name.
const BAR = "<div id='tablewatch-bar'><span>🤖 tablewatch [book]: booking page Ticketed Diner 2026-12-20T19:30...</span></div>";
test("books: the tablewatch bar names a target called Ticketed Diner", async () => {
  const r = await run("", { wrap: (form) => BAR + form });
  assert.equal(r.charge, null);
  assert.equal(r.clicks, 1);
});
test("books: the tablewatch bar next to the app's root element doesn't make the site's header count", async () => {
  const r = await run("", { wrap: (form) => `${BAR}<div id="root"><header>Deposit required</header>${form}</div><script></script>` });
  assert.equal(r.charge, null);
  assert.equal(r.clicks, 1);
});

// A restaurant whose own name reads like a charge.
for (const name of ["The Deposit", "Ticketed Diner"]) {
  const restaurants = [name, name.toLowerCase(), `${name.toLowerCase()} toronto`, name.toLowerCase().replace("the ", "")];
  const named = (html) => run(html, { restaurants, wrap: (form) => form.replace("Some Restaurant", name) });
  test(`books: a restaurant called ${name}`, async () => {
    for (const html of ["", CARD, `<p>${name}</p>`, `<h2>${name}</h2><p>$30 and under</p>`, `<h3>A note from ${name}</h3>`,
      `Your table at ${name} is held for 15 minutes.`, "No deposit required"]) {
      const r = await named(html);
      assert.equal(r.charge, null, html);
      assert.equal(r.clicks, 1, html);
    }
  });
  test(`blocks: a charge at a restaurant called ${name}`, async () => {
    for (const html of ["The deposit is $50 per person", "Deposit: $50", "<div>Deposit:</div><div>$50 per person</div>", "<div>The Deposit</div><div>$50 per person</div>",
      "Tickets are prepaid", "This is a ticketed event", `A deposit is required at ${name}.`, `You will be charged $50 by ${name}`]) {
      const r = await named(html);
      assert.equal(r.clicks, 0, html);
      assert.match(r.outcome, /may charge you now/);
    }
  });
}
test("blocks: a name that isn't the target's still counts", async () => {
  assert.equal((await run("<h3>Ticketed Diner</h3>")).clicks, 0);
});

// ---------------------------------------------------------------- when it is checked
test("a charge line that appears while the booking step is being reported still stops the click", async () => {
  const r = await run("", { onEvent: (d) => d.body.insertAdjacentHTML("beforeend", "<p>Total due today: $85.00</p>") });
  assert.equal(r.clicks, 0);
  assert.match(r.outcome, /may charge you now.*85/);
});

test("a total that appears while the click is being recorded stops the click, and the click is forgotten", async () => {
  const r = await run("", { onConfirming: (d) => d.body.insertAdjacentHTML("beforeend", "<p>Total due today: $85.00</p>") });
  assert.equal(r.clicks, 0);
  assert.match(r.outcome, /may charge you now.*85/);
  assert.equal(r.clicked, false);  // "book it manually", not "check your reservations"
});

test("rehearse still completes on a prepaid page, reporting the charge notice", async () => {
  const r = await run("Total due today: $85.00", { mode: "rehearse" });
  assert.equal(r.outcome, "rehearsed");
  assert.equal(r.clicks, 0);
  assert.match(r.charge, /due today/);
});
