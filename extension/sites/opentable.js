// OpenTable adapter (opentable.com, .ca, .co.uk, ...). The interface is described in lib.js.
//
// Approach adapted from Nohren/Open-Table-Bot (ISC): use OpenTable's data-test hooks, back off on its
// "busy" page (cdn.otstatic.com). Booking goes restaurant page -> slot -> [seating options] ->
// /booking/details (the form with "Complete reservation") -> confirmation.

(() => {
  const SEL_SLOTS = "[data-test='time-slots']";
  const SEL_COMPLETE = "[data-test='complete-reservation-button']";
  const SEL_CARD = "iframe[src*='spreedly' i], iframe[title*='card' i], [data-test*='credit-card' i], " +
                   "input[autocomplete='cc-number']";
  const FORM_PATH = "/booking/details";
  const SEATING_PATH = "/booking/seating-options";
  const BUTTON_WAIT_MS = 20000;
  const CONFIRM_WAIT_MS = 25000;
  const RESULT_WAIT_MS = 15000;  // for the confirmation text, once the click has led to another page
  // A page that keeps reloading restarts that wait: stop once both are exceeded. Not on time alone, as a bank's check
  // or a slow load can take minutes and the page after it still needs the full wait.
  // Since the first page after the click, but with at most RESULT_WAIT_MS from one page to the next: a longer gap was
  // spent elsewhere (at the bank).
  const RESULT_LIMIT_MS = 120000;
  const RESULT_PAGES = 5;
  // Past both, a URL not seen since the click is the flow moving on, not the loop: it gets the full wait. Only this
  // many URLs, so one that changes on every reload ends too (and the pending booking stays small).
  const RESULT_URLS = 10;
  const COPY_HOLD_MS = 1000;  // a second copy of a line of the form must stay this long

  // ---------------------------------------------------------------- restaurant page
  const pagePath = () => location.pathname.replace(/\/$/, "");

  function slotTime(el, date) {
    // Prefer the datetime in a booking link; fall back to the visible text / aria-label.
    const href = el.getAttribute("href");
    if (href) {
      try {
        const u = new URL(href, location.origin);
        const dt = u.searchParams.get("datetime") || u.searchParams.get("dateTime");
        if (dt) return dt.slice(0, 16).replace(" ", "T");  // "2026-12-20 19:30" is the same slot
      } catch { /* not a URL */ }
    }
    return TW.parseTime(`${el.innerText || ""} ${el.getAttribute("aria-label") || ""}`, date);
  }

  // Every clickable, enabled element in the box that carries a time, deduped by time
  // (an <a> wrapping a <button> would otherwise count twice).
  function slotsIn(box, date) {
    const seen = new Map();
    for (const el of box.querySelectorAll("a, button, [role='button'], [role='link']")) {
      if (TW.isDisabled(el)) continue;
      const when = slotTime(el, date);
      if (when && !seen.has(when)) seen.set(when, el);
    }
    return [...seen].map(([when, el]) => ({ when, el, href: el.href || null }));
  }

  // OpenTable's own way of showing a fully booked day: only disabled times, or a "Notify me" button.
  // Not markup drift, so readSlots sends no markup for it.
  function fullyBooked(box, date) {
    return [...box.querySelectorAll("a, button, [role='button'], [role='link']")].some((el) =>
      /^\s*notify me\s*$/i.test(el.innerText || el.textContent || "") || (TW.isDisabled(el) && slotTime(el, date)));
  }

  // Restaurant pages also show "Restaurants you may also like" cards with the same times-box markup.
  // A box is this restaurant's only if BOTH:
  //  - its card doesn't link to another restaurant (a same-site link that isn't this page or /booking),
  //  - the nearest block holding the "Make a reservation" widget (heading or party-size picker) holds
  //    no other times box, i.e. it's the widget's own, not a card next to it.
  function foreignLink(box) {
    let card = box;
    for (let i = 0; i < 6; i++) {
      const up = card.parentElement;
      if (!up || up === document.body || up.querySelectorAll(SEL_SLOTS).length > 1) break;
      card = up;
    }
    for (const a of card.querySelectorAll("a[href]")) {
      let u;
      try { u = new URL(a.href, location.origin); } catch { continue; }
      if (u.origin !== location.origin) continue;
      const path = u.pathname.replace(/\/$/, "");
      // This page or below it. Whole segments only: /r/nobu-malibu is not part of /r/nobu.
      const here = path === pagePath() || path.startsWith(pagePath() + "/");
      if (path && !here && !/^\/booking\b/.test(path)) return path;
    }
    return null;
  }
  const RE_WIDGET = /make a reservation|faire une réservation|réserver/i;
  const isWidget = (el) => RE_WIDGET.test(el.innerText || "") ||
    !!el.querySelector("select, [data-test*='party' i], [data-testid*='party' i]");
  function inOwnWidget(box) {
    for (let el = box.parentElement; el && el !== document.body; el = el.parentElement) {
      if (isWidget(el)) return el.querySelectorAll(SEL_SLOTS).length === 1;
    }
    return false;
  }
  // Every times box on the page, and why it was used or ignored (logged, for debugging).
  const slotBoxes = () => [...document.querySelectorAll(SEL_SLOTS)].map((el) => {
    const foreign = foreignLink(el);
    const own = !foreign && inOwnWidget(el);
    return { el, own, why: foreign ? `card links to ${foreign}` : own ? "own widget" : "not in the booking widget" };
  });

  // Name candidates, checked against the booking page before completing: the heading, the <title>
  // ("Some Restaurant - Toronto, ON | OpenTable") and the URL slug ("some-restaurant-toronto").
  function restaurantNames() {
    const title = document.title.split(/ [-|–] /)[0];
    const slug = pagePath().split("/").pop().replace(/-/g, " ");
    const city = (document.title.match(/ - ([^,|–]+)/) || [])[1];  // "Some Restaurant - Toronto, ON | OpenTable"
    const names = [(document.querySelector("h1") || {}).innerText, title,
                   title.replace(/\b(restaurant|bar|ristorante)\b/gi, ""), slug, city && TW.stripSuffix(slug, city)];
    return [...new Set(names.map((n) => (n || "").replace(/\s+/g, " ").trim()).filter((n) => TW.norm(n).length >= 3))];
  }

  // Signed out, the header shows a "Sign in" button.
  const RE_SIGN_IN = /^(sign in|log in|sign in \/ sign up|sign in or sign up|se connecter|connexion)$/i;
  const signInButton = () => [...document.querySelectorAll("a, button, [role='button']")].find((el) =>
    !TW.inBar(el) && TW.visible(el) && RE_SIGN_IN.test((el.innerText || el.getAttribute("aria-label") || "").trim()));

  // ---------------------------------------------------------------- booking
  const findCompleteButton = () => document.querySelector(SEL_COMPLETE) ||
    [...document.querySelectorAll("button")].find((b) => /complete reservation/i.test(b.innerText || ""));

  // Lines of the page that read like a confirmation. The restaurant's own notes can too, so these don't count:
  // - a condition before the phrase ("Once your reservation is confirmed, ...") or right after it ("... is confirmed
  //   once you pay"), or a question mark right after it. "You're all set when you arrive" is real, though;
  // - "booking is confirmed", "... has been/is now confirmed" and the French wordings in the middle of a sentence ("No
  //   booking is confirmed until ...", "make sure your booking is confirmed", "Une fois votre réservation confirmée"),
  //   quoted (“...”, « ... ») or after "pre-"/"pré-". Any other hyphen may be a dash: "Great news-your booking is confirmed";
  // - "votre réservation confirmée" without a verb ("Votre réservation confirmée sera envoyée par courriel");
  // - lines the form already had before the click (completeBooking keeps those in `p.notes`), unless there are more
  //   of them now.
  const RE_CONFIRMED = /you['’]re all set|reservation (?:is )?confirmed|booking confirmed|(?<=^|[^\p{L}\p{N}\s"'“‘«(]\s*)(?<!(?<!\p{L})pr[eé][-‑])(?:(?:your )?(?:booking is|(?:reservation|booking) (?:is now|has (?:now )?been)) confirmed|(?:(?:votre )?réservation (?:est|a)(?: bien| maintenant| désormais)?(?: été)?|réservation) confirmée(?!\p{L}))/giu;
  const RE_CONDITIONAL = /\b(once|when|after|before|if|until|unless|as soon as)\b[^.!?]*$/i;
  const RE_CONDITION_NEXT = /^(?: ?\?| (?:only )?(?:once|when|if|unless|as soon as)\b| only after\b)/i;
  // Stricter for the other wordings, which notes use more loosely. Not for these: "Newcastle upon Tyne: reservation
  // confirmed" and "Reservation confirmed until 7:45 PM" are real, and missing one risks a second booking.
  const RE_LOOSE = /^(?:reservation (?:is )?confirmed|booking confirmed)$/i;
  const RE_BOOKING_CONDITIONAL = /\b(upon|subject to|provided)\b[^.!?]*$/i;
  const RE_BOOKING_CONDITION_NEXT = /^(?: (?:after|until)\b|[\s,(–—-]+(?:only (?:once|when|after|if|upon)|once|as soon as|upon|subject to|provided|pending)\b)/i;
  // The same for the French wordings (\b doesn't know accented letters). "Chez Si Bon" is a name, not a condition.
  const FR_CONDITION = "une fois|aussitôt|sous (?:réserve|condition)|à (?:condition|(?:la )?réception)|pourvu qu|tant qu|moyennant|sauf";
  // "sous 24 h", "dans les 24 à 48 heures", "d'ici 2 jours": a promise. After a comma it is about something else ("...,
  // sous 24 h vous recevrez").
  const FR_TIME = "\\d+ ?(?:(?:à|ou|-) ?\\d+ ?)?(?:prochaines? |prochains? )?(?:h|heures?|min|minutes?|jours?|semaines?)(?!\\p{L})";
  const FR_WITHIN = "(?:sous|d['’]ici|dans (?:les(?: prochaine?s)?|un délai de)) " + FR_TIME;
  const RE_FR_CONDITIONAL = new RegExp("(?<!\\p{L}|chez )(?:(?:lorsque|quand|après|avant|si|en cas de|dès)(?![\\p{L}-])|(?:lorsqu|jusqu)['’]|s['’]il|" +
    FR_CONDITION + "|" + FR_WITHIN + ")[^.!?]*$", "iu");
  const FR_STEP = "(?:(?:la )?(?:réception|validation)|(?:le )?(?:paiement|versement|règlement))(?!\\p{L})";
  // "confirmée dès maintenant" and "dès 19 h" are real. "dans 24 h" counts only here: "Rendez-vous dans 2 jours : ..." is real.
  const RE_FR_CONDITION_NEXT = new RegExp("^(?: (?:lorsqu|quand|après|avant|si |en cas de|s['’]il)| \\(?(?:" + FR_WITHIN + "|dans " + FR_TIME + ")|[\\s,(–—-]+(?:" + FR_CONDITION +
    "|dès (?:que|qu['’]|lors|l['’]|" + FR_STEP + ")|après " + FR_STEP + "|en attente|seulement|uniquement))", "iu");
  // "Reservation confirmed When you arrive, ...": a capital starts a new sentence, except in a title ("Reservation
  // Confirmed Once You Pay").
  const newSentence = (phrase, next) => /^ \p{Lu}\p{Ll}/u.test(next) &&
    !(/\p{Lu}\p{Ll}+$/u.test(phrase) && /^ \S+ \p{Lu}/u.test(next));
  // A refusal can hold the same words: "You already have a reservation confirmed at this time", "We couldn't get your
  // reservation confirmed", "another reservation is confirmed". Only within the clause ("Not to worry - reservation
  // confirmed" is real), and not before a full sentence ("We can't wait to see you and your reservation is confirmed").
  const RE_NEGATED = /(?<!\p{L})(?:already|not|cannot|never|unable|failed|\p{L}{2,6}n['’]t|can['’]t)(?!\p{L})(?:(?! [-–—] )[^.!?:;,])*$/iu;
  const RE_OTHER_BOOKING = /(?<!\p{L})(?:no|without|another|other|existing|previous|earlier)\s+(?:\p{L}+\s+)?$/iu;
  // Unless the word starts a name, all capitals up to the phrase: "The Other Place reservation confirmed", "Not Just
  // Burgers reservation confirmed". Not in a title ("Could Not Get Your Reservation Confirmed").
  const RE_NAME = /^\p{Lu}\S*(?: (?:\p{Lu}\S*|\d+|&|and|of|the|a|in|on|to))*? (?!OpenTable )\p{Lu}\S* $/u;
  const negated = (phrase, before) => [RE_OTHER_BOOKING, /^(?:reservation|booking) confirmed$/i.test(phrase) && RE_NEGATED]
    .some((re) => {
      const m = re && before.match(re);
      return m && !(/ confirmed$/.test(phrase) && RE_NAME.test(m[0]));
    });
  function confirms(line, m) {
    const before = line.slice(0, m.index), rest = line.slice(m.index + m[0].length);
    const next = newSentence(m[0], rest) ? "" : rest;
    if (RE_CONDITIONAL.test(before) || negated(m[0], before.slice(-200))) return false;
    if (/all set/i.test(m[0])) return true;
    if (RE_CONDITION_NEXT.test(next)) return false;
    if (RE_LOOSE.test(m[0])) return true;
    const fr = /confirmée$/i.test(m[0]);
    return !(fr ? RE_FR_CONDITIONAL : RE_BOOKING_CONDITIONAL).test(before) &&
      !(fr ? RE_FR_CONDITION_NEXT : RE_BOOKING_CONDITION_NEXT).test(next);
  }
  // The site saying that it did not book. While such a line shows, nothing on the page counts as a confirmation, not
  // even its URL: the other wording can be about the earlier reservation ("You already have a reservation at this time" /
  // "Reservation confirmed, 7:00 PM"). The outcome is then unclear and the user is asked to check, never told "booked".
  // Only wording about this booking or its time: "You've already earned points for this reservation", "Your table was
  // just booked!" and a guest's review ("We already had a reservation") are on real confirmation pages.
  const NOT = String.raw`(?:cannot|can['’]t|(?:is|was|has|could|can|did|were|are|do|does) ?(?:not|n['’]t)|not)`;
  const BOOKING = String.raw`(?:reservation|booking)(?!\p{L})`;
  const PLACE = String.raw`(?<!\p{L})(?:time|slot|table|reservation|booking)(?: [^\s.!?]+){0,3}?`;
  const NOT_LARGE = String.raw`(?! (?:online )?for (?:groups|part(?:y|ies) (?:of (?:more|over)|over|larger|bigger|above)|large|larger|big|bigger)(?!\p{L}))`;
  const RULE = String.raw`(?:after|before|past|beyond|until|till|when|if|unless|during|outside|(?:earlier|later) than|prior to|(?:from|between) (?:\d|noon|midnight)|on (?:weekends|weekdays|holidays|\p{L}+days))(?!\p{L})`;
  const NOT_A_RULE = String.raw`(?! (?:online )?(?:${RULE}|for (?:groups|more than|longer than|over|walk[- ]?ins?)(?!\p{L})))${NOT_LARGE}`;
  const NOT_BY_PHONE = String.raw`(?! (?:by|over|via|through|on) (?:the )?(?:phone|telephone|e-?mail|text|sms))`;
  // "your table location", "a table preference": not the booking
  const NOT_WHICH = String.raw`(?! preference|(?<=table) (?:location|number|assignment|placement|position)s?(?!\p{L}))`;
  const RE_REFUSED = new RegExp([
    // you already have a / you've already made another / you have an existing reservation
    String.raw`(?<!\p{L})you(?:['’]ve| have)? (?:currently )?already (?:(?:have|hold|got|made|booked|reserved|placed) ){0,2}(?:(?:(?:a|an|another|one)(?: \p{L}+){0,3}? )?(?:reservations?|bookings?|table)|(?<=(?:booked|reserved) )this restaurant(?! (?:\p{L}+|\d+) times)|this (?:table|time)(?! (?:in|on) your))(?!\p{L})${NOT_WHICH}`,
    String.raw`(?<!\p{L})you(?:['’]re| are) already booked(?!\p{L})|(?<!\p{L})you have an? ${BOOKING}(?: [^\s.!?]+){0,4}? already(?!\p{L})`,
    String.raw`(?<!\p{L})you(?:['’]ve got| have| hold) (?:an? )?(?:existing|conflicting)(?: \p{L}+){0,2}? (?:reservations?|bookings?|table)(?!\p{L})${NOT_WHICH}`,
    // "You have another reservation on December 28" is only a reminder
    String.raw`(?<!\p{L})you(?:['’]ve got| have| hold) (?:another|other)(?: \p{L}+){0,2}? (?:reservations?|bookings?|table)(?: [^\s.!?]+){0,3}? (?:this|that|same) (?:time|day|date|evening|night)(?!\p{L})`,
    String.raw`${NOT} (?:have|hold|make|book|place) (?:two|multiple|several|more than one) (?:reservations|bookings|tables)(?!\p{L})`,
    String.raw`already (?:have|has|hold|holds) (?:an?|another)(?: \p{L}+){0,2}? ${BOOKING}(?: \p{L}+)? (?:at|for|around|during) (?:this|that|the same)(?!\p{L})`,
    String.raw`${BOOKING} already exists`,
    String.raw`(?<!\p{L})(?:another|existing) ${BOOKING}(?: is)? confirmed`,
    // we couldn't / weren't able to complete your reservation; your reservation can't be completed / failed
    String.raw`(?:unable to|failed to|${NOT}(?: able to)?) (?:\p{L}+ly )?(?:complete|confirm|book|process|finali[sz]e|place|submit) (?:your|the|this|that|an?|another|two)(?: \p{L}+)? (?:reservations?|bookings?|tables?)(?!\p{L})${NOT_WHICH}${NOT_BY_PHONE}${NOT_LARGE}`,
    // "make" only for the site: "you cannot make your reservation" is the cancellation policy
    String.raw`(?:(?<!\p{L})we ${NOT}(?: able to)?|unable to|failed to) (?:make|reserve|book|get)(?: you)? (?:your|the|this|that|an?)(?: \p{L}+)? (?:reservation|booking|table)(?!\p{L})${NOT_WHICH}${NOT_BY_PHONE}${NOT_LARGE}`,
    String.raw`problem (?:completing|processing|confirming|making|with) your ${BOOKING}|maximum number of (?:reservations|bookings)|card (?:was|has been) declined`,
    String.raw`${BOOKING} (?:request )?${NOT}(?: be| been| yet| go| gone)*(?: \p{L}+ly)? (?:confirmed|completed?|made|booked|processed|placed|successful|through)(?!\p{L})${NOT_BY_PHONE}`,
    String.raw`${BOOKING} (?:request )?(?:has |was )?(?:failed|declined|rejected|unsuccessful)(?!\p{L})`,
    // it conflicts with another one; the time is gone
    String.raw`(?:conflicts?|overlaps?) with (?:your|an|another|this|that)(?: \p{L}+){0,2}? (?:${BOOKING}|one(?!\p{L}))`,
    // Only this time or table, not a rule or the widget for another booking, which real confirmation pages have too:
    // "Online booking is not available for parties of more than 8", "The patio table is not available until 5 PM",
    // "No times available"
    String.raw`(?<!\p{L})(?:this|that|the|your)(?: (?!online )[^\s.!?]+){0,2}? ${PLACE} (?:(?:is|are|was) (?:no longer (?:available|open|free|offered)|unavailable)|${NOT}(?: longer)? available)(?!\p{L})${NOT_A_RULE}`,
    String.raw`(?<!\p{L})no (?:tables?|times?|slots?) (?:is|are) available (?:at|for|on) (?:this|that|the|your)(?!\p{L})`,
    String.raw`someone else (?:has )?(?:just |already )?(?:booked|reserved|taken|took)(?!\p{L})`,
    String.raw`${PLACE} (?:(?:has|is|was) )?(?:just |already )+(?:been )?(?:taken|(?:booked|reserved) by)(?!\p{L})`,
    String.raw`${PLACE} (?:has |is )?already (?:been )?(?:booked|reserved)(?!\p{L})`,
    String.raw`vous avez déjà (?:réservé(?! \d+ fois)|(?:une?|effectué une) (?:autre )?(?:\p{L}+ )?(?:réservation|table))(?!\p{L})`,
    String.raw`autre réservation (?:est )?(?:déjà )?confirmée|réservation est déjà confirmée pour une autre`,
    String.raw`(?:pas pu|impossible de) (?:\p{L}+ )?(?:confirmer|finaliser|effectuer|compléter|traiter) (?:votre|la|cette) réservation`,
    String.raw`réservation n['’](?:a|est) pas (?:pu |été |encore )*(?:être )?(?:confirmée|finalisée|effectuée|complétée|traitée|abouti)(?!\p{L})`,
    String.raw`(?:heure|créneau|table)(?: \p{L}+)? n['’]est (?:plus|pas) disponible(?! (?:avant|après|pendant|si|quand|lorsqu|jusqu|pour (?:les|plus)))|(?:table|créneau) vient d['’]être (?:réservée?|prise?)`,
  ].join("|"), "giu");
  // The same rules for the other wordings: "Your reservation is not confirmed until you receive an email". Not after what
  // happened to this booking: "We couldn't complete your reservation after several attempts".
  const RE_RULE_NEXT = new RegExp(String.raw`^ (?:online )?(?:${RULE}|(?:avant|après|pendant|si|quand|tant qu|sauf|à moins)|(?:lorsqu|jusqu))`, "iu");
  const RE_HAPPENED = /(?<!\p{L})(?:already|existing|could|was|were|did|has|had|failed|déjà|pas pu|n['’]a pas)/iu;
  // Nor a step this booking still needs: "We can't complete your reservation until you verify your phone".
  const RE_THIS_BOOKING = /(?<!\p{L})(?:your|this|votre|cette) [^.!?:;,]*$/iu;
  const RE_STEP_NEXT = new RegExp(String.raw`^ (?:(?:until|till|unless|before) (?:you(?:['’]ve| have)? (?:verif|enter|add|provide|sign|log|pa(?:y|id)|accept|agree|update|submit|complete|confirm(?:ed)? your (?:phone|mobile|number|e-?mail|identity|card|account))|` +
    String.raw`your (?:phone|mobile|number|e-?mail|identity|card|account|payment)(?: \p{L}+)? (?:is|has been) )|tant que vous n['’](?:avez|aurez) pas (?:vérifié|confirmé|validé|saisi|ajouté|fourni|payé|accepté))`, "iu");
  // "We cannot book a specific table", "... a table by the window": a wish, not the booking.
  const RE_WISH = /(?<!\p{L})an? (?:specific|particular|certain|preferred|window|patio|outdoor|indoor|corner) (?:tables?|reservations?|bookings?)$/iu;
  const RE_WISH_NEXT = /^ (?:near|next to|outdoors|of your choice|by (?:the|a) window|on the (?:patio|terrace))(?!\p{L})/iu;
  const RE_THIS_SLOT = /(?<!\p{L})(?:(?:this|that|same|selected|requested|chosen) (?:\p{L}+ )?(?:time|slot|day|date|evening|night|reservation|booking)|(?:cette|même) (?:heure|date|réservation|soirée)|ce (?:jour|soir|créneau))(?!\p{L})/iu;
  // "You already have an upcoming reservation at Bistro X": a reminder, unless it names this slot or restaurant.
  const RE_YOU_HAVE = /^(?:you|vous)(?!\p{L})(?!.*conflicting)/iu;
  const RE_AT_PLACE = /(?<!\p{L})(?:at|chez) (?:the )?\p{Lu}/u;
  function aboutOther(before, phrase, next, p) {
    const sentence = phrase + next.slice(0, 200).split(/[.!?](?: |$)/)[0];
    if (RE_THIS_SLOT.test(sentence)) return false;
    if (RE_YOU_HAVE.test(phrase)) {
      const words = ` ${TW.norm(sentence)} `;
      return RE_AT_PLACE.test(sentence) && !(p.restaurants || []).some((n) => TW.norm(n) && words.includes(` ${TW.norm(n)} `)) &&
        !(p.slot && TW.parseTime(sentence, p.slot.slice(0, 10)) === p.slot.slice(0, 16));
    }
    return RE_WISH.test(phrase) || (/ table$/i.test(phrase) && RE_WISH_NEXT.test(next)) ||
      (RE_RULE_NEXT.test(next) && !RE_HAPPENED.test(before.slice(-5) + phrase) &&
        !(RE_STEP_NEXT.test(next) && RE_THIS_BOOKING.test(before + phrase)));
  }
  // Not a condition ("If you already have a reservation, ...") nor a question of its own ("Do you already have a
  // reservation? Sign in"; but "You already have a reservation at this time, change it?" is a refusal).
  function refuses(line, m, p) {
    const before = line.slice(0, m.index).slice(-200), next = line.slice(m.index + m[0].length);
    return !RE_CONDITIONAL.test(before) && !RE_FR_CONDITIONAL.test(before) &&
      !/^(?:(?! [-–—] )[^.!?,;:])*\?/.test(next) && !aboutOther(before, m[0], next, p);
  }
  const textLines = () => (document.body.innerText || "").split("\n").map((l) => l.replace(/\s+/g, " ").trim());
  // The sentences of a line that refuse. Not whole lines: a note of the form can get a heading before it later on
  // ("A note from the restaurant: ...").
  const refusalsIn = (line, p) => [...line.matchAll(RE_REFUSED)].filter((m) => refuses(line, m, p)).map((m) => {
    const end = m.index + m[0].length;
    return line.slice(Math.max(0, m.index - 200), m.index).split(/[.!?:] /).pop() + m[0] +
      line.slice(end, end + 200).split(/[.!?](?: |$)/)[0];
  });
  // A sentence can be split over two blocks: "You already have" / "a reservation confirmed at this time". Joined only if
  // neither refuses by itself, else a note of the form would look new with another line after it.
  const refusals = (p) => textLines().filter(Boolean).flatMap((l, i, all) => {
    const own = refusalsIn(l, p), next = all[i + 1] || "";
    return own.length || !/^\p{Ll}/u.test(next) || /[.!?:;]$/.test(l) || refusalsIn(next, p).length ? own : refusalsIn(`${l} ${next}`, p);
  });
  // The form had this sentence before the click, maybe with other words before it or a new sentence after it. "You
  // already have a reservation" doesn't cover "You already have a reservation at this time".
  const onForm = (sentence, notes) => notes.some((n) => {
    const note = n.replace(/[.!?]+$/, ""), at = sentence.lastIndexOf(note);
    return at >= 0 && !/\p{L}$/u.test(sentence.slice(0, at)) && /^(?:$|[^\p{L}\p{N}\s]| [^\p{Ll}\p{N}])/u.test(sentence.slice(at + note.length));
  });

  // After a sign-in, "You're all set, Sam!" is about the account: only wording that names the booking counts.
  const confirmedLines = (signedIn = false) => textLines()
    .filter((l) => [...l.matchAll(RE_CONFIRMED)].some((m) => !(signedIn && /all set/i.test(m[0])) && confirms(l, m)));
  // Signing in has confirmations of its own ("You're all set!", /authenticate/confirm-code): never a booking.
  // They can also show on the page it leads to, so the pending booking remembers (`p.signIn`, kept across page loads).
  // Not a restaurant's page, whatever its name: /r/design-inn.
  const onLoginPage = () => /authenticate|login|sign-?in/i.test(location.pathname) &&
    !/^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?r\//i.test(location.pathname);
  const confirmedUrl = (p) => /confirm|\/booking\/view/i.test(location.pathname) &&
    (!p.signIn || /\/booking\//i.test(location.pathname));  // not /account/confirm-email
  // What confirms the booking on this page: "url", "text", "copy" (only one more of a line the form had), or null.
  function confirmed(bot, p) {
    if (onLoginPage()) {
      if (!p.signIn) { p.signIn = true; bot.save(); }
      return null;
    }
    if (refusals(p).some((s) => !onForm(s, p.refusals || []))) return null;
    if (confirmedUrl(p)) return "url";
    const now = confirmedLines(p.signIn), notes = p.notes || [];
    const count = (list, line) => list.filter((l) => l === line).length;
    const more = now.filter((l) => count(now, l) > count(notes, l));
    return !more.length ? null : more.some((l) => !notes.includes(l)) ? "text" : "copy";
  }

  // Wait for a confirmation: "confirmed" at once on a confirmation URL, else when the text holds for two looks in a row,
  // and a "copy" for COPY_HOLD_MS (while the page changes, a note of the form can briefly be there twice). "stopped" if
  // `stop()` or the pending booking is gone, null if the time is up.
  async function waitConfirmed(bot, p, ms, stop = () => false) {
    let since = null;  // when the text was first seen
    const look = () => {
      if (bot.pending !== p) return "stopped";
      const now = confirmed(bot, p);
      const sure = now === "url" || (now && since !== null && (now === "text" || Date.now() - since >= COPY_HOLD_MS));
      since = now ? since ?? Date.now() : null;
      return sure ? "confirmed" : stop() ? "stopped" : null;
    };
    const result = (await TW.waitFor(look, ms)) || look();
    if (result || since === null) return result;
    // Only there at the end (or Chrome slowed this tab's timers): look twice here too.
    await TW.sleep(COPY_HOLD_MS + 100);
    return look();
  }

  // After the click, once the page has changed. The confirmation can render well after the URL: give it time, as a
  // real booking called unclear is watched again later and could be booked twice.
  async function readResult(bot, p) {
    if (bot.pending !== p) return;
    bot.ui(`waiting for the confirmation of ${p.target} ${p.slot}...`, "#ffd700");
    p.pages = (p.pages || 0) + 1;
    const now = Date.now();
    p.waited = (p.waited || 0) + Math.min(now - (p.lastPageAt ?? now), RESULT_WAIT_MS);
    p.lastPageAt = now;
    const urls = p.urls || (p.urls = []);
    const fresh = urls.length < RESULT_URLS && !urls.includes(location.href);
    if (fresh) urls.push(location.href);
    const saved = bot.save();
    const reloading = !fresh && p.pages > RESULT_PAGES && p.waited > RESULT_LIMIT_MS;
    const result = await waitConfirmed(bot, p, reloading ? 0 : RESULT_WAIT_MS);
    await saved;  // a slow one must not land after the report's own save and bring the pending booking back
    if (bot.pending !== p) return;
    if (result === "confirmed") return bot.booked(location.href);
    if (!result) return notConfirmed(bot, p);
  }

  // Does the booking page name the same restaurant? Its headings hold the name
  // ("You're almost done! / Some Restaurant").
  function bookingPageMatches(names) {
    if (!names || !names.length) return false;  // can't verify -> don't book
    const heads = [...document.querySelectorAll("h1, h2, h3, h4")].map((h) => (h.innerText || "").trim())
      .filter((h) => TW.norm(h).length >= 3 && !/almost done|terms|note from|diner details|reservation details|credit card|regulars/.test(TW.norm(h)));
    return heads.some((h) => names.some((n) => TW.nameMatches(h, n)));
  }

  // The date (and time) in the booking form's URL when it isn't the slot's, else null. A time button without a link got
  // the date that was asked for (slotTime), which is wrong if the page showed another day. A UTC time can't be compared.
  // Only on the form's own URL: a form opened in place still has the restaurant page's, with the preferred time.
  function otherSlotInUrl(slot) {
    if (pagePath() !== FORM_PATH) return null;
    const q = new URLSearchParams(location.search);
    const dt = q.get("datetime") || q.get("dateTime") || "";
    const utc = /\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:z|[-+ ]00(?::?00)?)$/i.test(dt);  // an unescaped "+" reads as a space
    const m = utc ? null : dt.match(/^(\d{4}-\d\d-\d\d)(?:[T ](\d\d:\d\d))?/);
    const shown = m && (m[2] ? `${m[1]}T${m[2]}` : m[1]);
    return shown && !slot.startsWith(shown) ? shown : null;
  }

  // Some restaurants add a required "I agree to the restaurant's terms" checkbox. Tick only agreement
  // boxes, never marketing opt-ins ("Sign me up for offers and news...").
  const RE_AGREE = /\b(agree|accept|acknowledge|terms|policy|policies|conditions)\b/i;
  const RE_OPT_IN = /sign me up|offers|news|newsletter|marketing|promotion|subscribe|receive .*(email|text|sms)/i;
  const checkboxLabel = (el) => (
    (el.labels && el.labels[0] && el.labels[0].innerText) || (el.closest("label") || {}).innerText ||
    el.getAttribute("aria-label") ||
    (document.getElementById(el.getAttribute("aria-labelledby") || "") || {}).innerText ||
    (el.parentElement || {}).innerText || "").trim();
  const isChecked = (el) => el.checked === true || el.getAttribute("aria-checked") === "true";

  async function agreeToRequiredBoxes(bot, p) {
    const results = [];
    for (const box of document.querySelectorAll("input[type='checkbox'], [role='checkbox']")) {
      const label = checkboxLabel(box);
      if (bot.pending !== p) break;
      if (!RE_AGREE.test(label) || RE_OPT_IN.test(label)) continue;
      if (!isChecked(box)) {
        box.click();
        await TW.sleep(300);
        // a visually hidden input may ignore clicks; its label usually works
        if (bot.pending === p && !isChecked(box) && box.labels && box.labels[0]) { box.labels[0].click(); await TW.sleep(300); }
      }
      results.push({ label: label.slice(0, 120), checked: isChecked(box) });
    }
    return results;
  }

  // The restaurant's own terms (cancellation fees etc.), so the alert says what you agreed to.
  function restaurantTerms() {
    const h = [...document.querySelectorAll("h1, h2, h3, h4, h5, strong")]
      .find((el) => /terms and conditions|cancellation policy/i.test(el.innerText || ""));
    if (!h || !h.parentElement) return null;
    return h.parentElement.innerText.replace(h.innerText, "").trim().replace(/\s+/g, " ").slice(0, 300) || null;
  }

  // Prepaid / ticketed / deposit bookings take money at booking, unlike the usual card hold for no-shows.
  // Never press Complete on one: return the line that says so, for the alert. This matches text (English
  // and French), it doesn't detect charges. A missed charge costs more than a skipped booking, so:
  //  - reassurance ("not charged today", "no deposit required", "$0.00 due") is cut out of the sentence
  //    and the rest is still checked; it never excuses the whole sentence;
  //  - RE_CHARGE_NOW blocks whatever else the sentence says;
  //  - RE_CHARGE (no word on when) is excused by a no-show / cancellation condition, a card hold, a
  //    minimum spend or paying at the restaurant;
  //  - a card form alone is a normal hold. With an amount and nothing on the page explaining either, it blocks
  //    (a discount, a menu's price per person or a corkage or cake fee explains itself);
  //    "Price: $190" is only explained by saying when the card is charged, not by "Cancellation fee may apply".
  // Patterns run on plain(): lower case, no accents, straight apostrophes.
  const plain = (s) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, " ").trim().toLowerCase();
  const rx = (parts, flags) => new RegExp(parts.map((p) => p.source || p).join("|"), flags);
  const ZERO = String.raw`(?:[a-z]{0,3}[$€£]\s?0+(?:[.,]0+)?(?![.,]?\d)|(?<![\d.,])0+(?:[.,]0+)?\s?[$€£])`;
  const NUM = String.raw`(?!0+(?:[.,]0+)?(?![.,]?\d))\d[\d.,]*`;
  // "$190", and with the country before it as opentable.ca writes it: "CA$190.00", "US$95", "A$50".
  const PRICE = String.raw`(?:(?:\b(?:(?:cad?|usd?|aud?|nzd?)\s?|[ac]))?(?<!\$)[$€£]\s?${NUM}|\b(?:cad|usd|aud|gbp|eur)\s?${NUM}|(?<![\d.,])${NUM}\s?(?:[$€£]|(?:cad|usd|aud|gbp|eur|dollars|euros)\b))`;
  // "Payment will be processed when your reservation is confirmed": that's the click, not the visit.
  const WHEN_BOOKED = String.raw`(?:when|once|after|as soon as) (?:your|the) (?:reservation|booking|order|purchase) (?:is|has been|gets) (?:confirmed|made|placed|completed|submitted)\b`;
  const NOW = String.raw`(?:${WHEN_BOOKED}|today|now|immediately|right away|up ?front|in advance|in full|(?:at|upon|on|when|once|after) (?:the )?(?:time of )?(?:you )?(?:booking|reservation|reserving|purchase|checkout|confirmation|completion|book|reserve|confirm|complete|submit|(?:completing|confirming|submitting)(?! (?:your|the) (?:meal|visit|dinner)))\b|aujourd'hui|maintenant|immediatement|d'avance|a l'avance|(?:au moment de|lors de|a) (?:la |votre )?(?:reservation|confirmation))`;
  const AT_BOOKING = String.raw`(?:at|upon|on) (?:the )?(?:time of )?(?:booking|reservation|purchase|checkout)\b`;
  // "2", "two": tickets or guests.
  const COUNT_WORDS = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
  const COUNT = String.raw`(?:\d+|${COUNT_WORDS.join("|")})`;
  const TO_BOOK = String.raw`(?:to|in order to|pour) (?:reserve|book|secure|confirm|complete|hold|guarantee|reserver|confirmer|garantir)`;
  const MONEY = String.raw`(?:advance |full |partial |up ?front |immediate )?(?:deposits?|pre-?payments?|payments?|charges?)`;
  // "bill" and "debit" only as verbs: "we will debit your card", not "your final bill" or "debit cards".
  const WE_BILL = String.raw`(?<=\b(?:we|will|may|to|we'll) (?:(?:then|also|now|automatically|immediately) )?)(?:(?:bill|debit)(?= (?:you|your|the|this|an?|[a-z]{0,3}[$€£\d]))|deduct(?= .{0,40}\bfrom (?:your|the) (?:credit |debit |bank )?card\b))|\b(?:bills|debits)(?= (?:you|your)\b)`;
  const CHARGED = String.raw`(?:${WE_BILL}|charged?|billed|debited|deducted|debitee?s?|facturee?s?|prelevee?s?)`;
  const ACOMPTE = String.raw`(?:acomptes?|arrhes|depots?|pre-?paiements?|paiements?|frais|montants?)`;

  const COST = String.raw`(?:costs?|prices?|fees?|amounts?|sum|value)`;
  const TAKE = String.raw`(?:collect(?:s|ed|ing)?|tak(?:es?|en|ing)|(?<!\brefunds?\b.{0,40})process(?:es|ed|ing)|(?<=\b(?:we|will|to|'ll) )process|captur(?:ed?|es|ing))`;
  const NO_CLAUSE = String.raw`(?:(?!\b(?:if|unless|when|once|cancel)\b).)`;

  // "not charged until you dine" is paying at the restaurant; "until you confirm" is a charge at booking.
  const UNTIL = String.raw`(?:before|until(?! (?:you (?:dine|have dined|arrive)|after (?:you dine|your (?:meal|visit)))\b))`;

  // "We do not accept deposits.", "Deposits are not accepted", not "... by phone" or "... in cash": those are still taken.
  const NOT_ACCEPTED_END = String.raw`(?= ?[.,;!]| ?$| (?:and|but|so)\b| (?:for|on|at) (?:(?:this|any|our|your|all) )?(?:reservations?|bookings?|tables?|restaurant)\b)`;
  const NOT_ACCEPTED = String.raw`(?:\bnot|n't|\bnever) accept (?:an? |any )?${MONEY}(?: (?:or|nor) (?:an? |any )?${MONEY})*${NOT_ACCEPTED_END}` +
    String.raw`|\b${MONEY}(?: (?:or|and) ${MONEY})* (?:is|are)(?: not|n't| never) accepted${NOT_ACCEPTED_END}`;

  const REASSURANCE = rx([
    NOT_ACCEPTED,
    // "no deposit or prepayment required today" (but not "no deposit, no reservation")
    String.raw`\b(?:no|zero) ${MONEY}(?:(?:,| or| and| nor)+ (?:no )?${MONEY})*(?!,? no )(?: (?:is|are|will be))?(?: (?:required|needed|necessary|due|taken|collected|made))?(?: ${NOW})?`,
    String.raw`\bneither (?:an? )?${MONEY} nor (?:an? )?${MONEY} (?:is|are) (?:required|needed|due)`,
    String.raw`\bnothing (?:is |will be )?(?:due|charged|taken)\b(?! ${UNTIL})(?: ${NOW})?`,
    // "a deposit is not required"
    String.raw`\b(?:an? |any )?${MONEY}(?: ${NOW})? (?:is|are|will)(?: not|n't| never)(?: be)? (?:required|needed|necessary|taken|collected|due)(?: ${NOW})?`,
    // "will not be charged today" (but not "not be charged more than", nor "until you complete ...")
    String.raw`(?:\bnot|n't|\bnever) (?:be |been |yet )*(?:charged|billed|debited|collected|taken)\b(?! (?:more than|${UNTIL}))(?: (?:a |any |your )?(?:card|anything|booking fee|fee|${MONEY}(?: or (?:an? )?${MONEY})*(?! (?:until|before))\b))?(?: ${NOW})?`,
    String.raw`(?:\bnot|n't|\bnever) (?:charge|bill|debit|require|need|take|collect|ask for)\b(?! more than)(?: (?:an?|any|your))?(?: (?:card|${MONEY}(?: or (?:an? )?${MONEY})*))?(?: ${NOW})?`,
    // "We cannot take payment by American Express", not "... by phone when you book"
    String.raw`\b(?:cannot|unable to) (?:take|accept|process) (?:any )?payments? (?:by|with|via|from|over|in)\b(?!.*(?<![a-z])${NOW})`,
    String.raw`\bnot required to (?:pay|leave|make) (?:an? |any )?${MONEY}`,
    String.raw`\bnot an? (?:prepaid|pre-paid|ticketed|deposit|pre-?payment|payment|charge)\b`,
    // "without a deposit", unless it says you can't book without one
    String.raw`(?<!(?:not|n't|cannot|never|unable)\b.{0,60})\bwithout (?:an? |any |being )?(?:${MONEY}|charged)`,
    String.raw`\bfree of charge\b`,
    String.raw`(?<![a-z\d])(?:${MONEY}|total|amount|balance)?(?: ?(?:due|payable))?(?: ${NOW})?\s?:?\s?(?:none\b|${ZERO})(?: (?:is |will be )?(?:due|payable|charged))?(?: ${NOW})?`,
    // things that aren't a charge at all
    String.raw`\bdeposit policy\b|\bpre-?paid (?:gift |debit |credit |visa )*cards?\b|\bpayments? (?:methods?|details|information|cards?|options?)\b|\bpayments? now accepted\b`,
    // French
    String.raw`\b(?:aucuns?|aucune|pas de|pas d'|sans) ${ACOMPTE}(?: (?:ou|ni) ${ACOMPTE})*(?: (?:n'est|ne ser(?:a|ont)|n'est pas))?(?: (?:requis|exige|necessaire|du|${CHARGED}))?(?: ${NOW})?`,
    String.raw`\b${ACOMPTE} non (?:requis|exige|necessaire)`,
    String.raw`\b(?:ne |n')\w+ (?:pas|jamais) (?:etre )?${CHARGED}(?! (?:avant|plus de))(?: ${NOW})?`,
  ], "g");

  // The page says no money is taken now, which explains an amount next to a card form. Narrower than REASSURANCE, which
  // also cuts wording that says nothing about the booking's price: "Payment method", "Booking fee: $0.00",
  // "you won't be charged a booking fee", "cancel free of charge".
  const NOT_NOUN = String.raw`\b(?! (?:methods?|details|information|cards?|options?)\b)`;
  // "You won't be charged if you need to cancel" is about cancelling: it explains no amount, and is no hold either.
  const RE_FREE_CANCEL = new RegExp(String.raw`(?:(?:\bnot|n't|\bnever) (?:be )?(?:charged?|billed?|debit(?:ed)?)|\b(?:no|zero) (?:${MONEY}|fees?|penalty)|\bnothing (?:is |will be )?(?:due|charged|taken))\b` +
    String.raw`(?: (?!(?:only|but|unless|until|if|when)\b)[a-z]+){0,3} (?:if|when|should|for)(?: (?!(?:only|but|and|unless|until|not)\b)[a-z]+){0,5}? cancel\w*` +
    // the other way round: "If you cancel by 5pm you will not be charged", not "..., you will not be charged today / unless ..."
    String.raw`|\b(?:(?:if|when|should|who)(?: (?!(?:only|but|and|unless|until|not)\b)[a-z]+){0,5}? |^)cancel\w*(?:(?!\b(?:${CHARGED}|fee|penalty|only|but|unless|otherwise|not)\b|n't|:(?!\d)).){0,80}?` +
    String.raw`(?:(?:\bnot|n't|\bnever) (?:be )?(?:charged?|billed?|debit(?:ed)?)|\b(?:no|zero) (?:charges?|payments?|fees?|penalty)|\bnothing (?:is |will be )?(?:due|charged|taken))\b(?! (?:only|but|unless|until|if|when)\b)(?!.{0,30}(?<![a-z])${NOW})`, "g");
  const NOT_FEE = String.raw`\b(?! more than| twice| again| ${UNTIL})(?!(?: [a-z-]+){0,3} (?:fees?|tax(?:es)?|gratuity|corkage|extra)\b)`;
  const PREPAY = String.raw`(?:acomptes?|arrhes|depots?|pre-?paiements?|paiements?|montants?)`;
  const NOT_CHARGED = rx([
    NOT_ACCEPTED,
    String.raw`\b(?:no|zero) ${MONEY}${NOT_NOUN}(?!,? no )(?! (?:for|to) )`,
    String.raw`\bneither (?:an? )?${MONEY} nor (?:an? )?${MONEY} (?:is|are) (?:required|needed|due)`,
    String.raw`\bnothing (?:is |will be )?(?:due|charged|taken)\b(?! ${UNTIL})`,
    String.raw`\b${MONEY}(?: ${NOW})? (?:is|are|will)(?: not|n't| never)(?: be)? (?:required|needed|necessary|taken|collected|due)\b(?! ${UNTIL})`,
    String.raw`(?:\bnot|n't|\bnever) (?:be |been |yet )*(?:(?:charged|billed|debited)${NOT_FEE}|(?:collected|taken) ${NOW})`,
    String.raw`(?:\bnot|n't|\bnever) (?:charge|bill|debit) (?:you|it|anything|(?:your |the |any )?(?:credit |debit )?card)${NOT_FEE}`,
    String.raw`(?:\bnot|n't|\bnever) (?:charge|require|need|take|collect|ask for|required to (?:pay|leave|make)) (?:an? |any |your )?${MONEY}${NOT_NOUN}(?! ${UNTIL})`,
    String.raw`\bnot an? (?:prepaid|pre-paid|deposit|pre-?payment|payment|charge)${NOT_NOUN}`,
    // "Due today: $0.00", "Deposit: none", "$0 due now"
    String.raw`(?<![a-z\d])(?:(?:deposit|pre-?payment|payment|total|amount|balance)(?: (?:due|payable))?|due|payable)(?: ${NOW})? ?:? ?(?:none\b|${ZERO})`,
    String.raw`${ZERO} (?:is |will be )?(?:due|payable|charged)\b`,
    // French; "sans frais" is mostly about cancelling
    String.raw`\b(?:aucuns?|aucune|pas de|pas d'|sans) ${PREPAY}\b|\b${PREPAY} non (?:requis|exige|necessaire)|\baucuns? frais ne ser(?:a|ont) ${CHARGED}`,
    String.raw`\b(?:ne |n')\w+ (?:pas|jamais) (?:etre )?${CHARGED}(?! (?:avant|plus de|(?:de |des |d')?frais))`,
  ]);

  // "No tickets required", "You don't need to buy tickets". It says nothing about the card, so it
  // doesn't explain an amount next to a card form (NOT_CHARGED).
  const NO_TICKETS = rx([
    String.raw`\b(?:no|zero) tickets?(?: (?:is|are))? (?:required|needed|necessary)\b(?! ${UNTIL})`,
    String.raw`\btickets?(?: (?:is|are))?(?: not|n't) (?:required|needed|necessary)\b(?! ${UNTIL})`,
    String.raw`(?:\bnot|n't|\bnever) (?:need|have|required?)(?: to (?:buy|purchase|select|choose|reserve|book|have))? (?:an?y? )?tickets?\b(?! ${UNTIL})`,
    String.raw`n't an? ticketed\b`,
    // sold on site, not with the booking: "Music tickets sold separately at the door", not "No tickets sold at the door"
    String.raw`(?<!\b(?:no|zero) (?:[a-z]+ ){0,2})\btickets?(?: (?:is|are))? sold (?:separately )?at the door(?= ?[.,;!)]| ?$)`,
  ], "g");

  const RE_CHARGE_NOW = rx([
    String.raw`\bdue ${NOW}`,
    // charged ... now, with no other clause between ("charged the amount shown at booking" is a hold's wording)
    String.raw`\b${CHARGED}\b(?:(?!\b(?:if|unless|shown|stated|agreed|specified|listed|when|once|cancel|si)\b).){0,60}?(?<![a-z])${NOW}`,
    String.raw`\b(?:charged|billed|debited) (?:until|before)\b.{0,30}\b(?:complete|confirm|submit|finali[sz]e|book|reserv)`,
    String.raw`\b(?:pay|paid|payable) (?:${PRICE} )?${NOW}|\bpa(?:y|id) online\b|${PRICE} (?:per (?:person|guest) )?payment\b|\bpay(?:ment)? (?:and|&) (?:book|reserve|confirm|complete\b)|\b(?:complete|confirm|finish|proceed)\b(?: to| and| &| with| your| the)* (?:pay|payment|purchase)\b`,
    String.raw`\b(?:payments?|full amount|total|balance)\b.{0,30}\b(?:required|needed|due|taken|collected|processed|made)\b.{0,20}?(?:${NOW}|${TO_BOOK})`,
    String.raw`^${WHEN_BOOKED},? .{0,30}\bpayments? (?:is|will be) (?:automatically )?(?:due|taken|collected|processed)\b`,
    // "Full payment at time of booking: $95 per person", "$95 per person at booking", "At booking: $95"
    String.raw`\bpayments? ${NOW}(?! of (?:your|the) (?:meal|visit|dinner))`,
    String.raw`${PRICE}(?: per (?:person|guest))? ${AT_BOOKING}|^${AT_BOOKING} ?[:-]? ?[a-z]{0,3}${PRICE}`,
    String.raw`${PRICE}.{0,60}\b(?:required|needed) ${TO_BOOK}`,
    String.raw`\bcard (?:is|will be|gets) processed ${NOW}`,
    // "$95 / the full cost is collected at booking", "we take $50 at booking"
    String.raw`(?:${PRICE}|(?<!\b(?:no|any) )\b${COST}\b)${NO_CLAUSE}{0,60}\b${TAKE}\b${NO_CLAUSE}{0,40}?(?<![a-z])${NOW}`,
    String.raw`\b${TAKE}\b${NO_CLAUSE}{0,40}?(?:${PRICE}|(?<!\b(?:no|any) )\b${COST}\b)${NO_CLAUSE}{0,60}?(?<![a-z])${NOW}`,
    String.raw`(?<!\b(?:no|any|zero|without|or) )\b(?:advance|up[- ]?front) (?:payments?|${COST}|charges?)\b`,
    // "Must be purchased in advance. $95 per person.", not "Gift cards must be purchased in advance"
    String.raw`(?<!(?:\bnot|n't|\bgift (?:cards?|certificates?)|\b(?:parking|valet|cakes?|desserts?|flowers|pairings?|add-?ons?|merchandise)) )\b(?:must|needs? to|ha(?:s|ve) to) be (?:pre-?purchased|purchased (?:${NOW}|online\b|${TO_BOOK}))`,
    // buttons: "Pay", "Submit payment", "Book and pay" (not "Book and pay at the restaurant"), "Payer et réserver"
    String.raw`^(?:purchase|buy|pay|payer)(?: now)?$|\bsubmit (?:your |the )?payment\b|^(?:book|reserve|reserver|confirmer) (?:and|&|et) pay(?:er)?$|\bpayer (?:et|&) (?:reserver|confirmer|completer|finaliser)\b`,
    String.raw`\bdeposits?\b|\bpre-?pa(?:y|ys|id|ying|yments?)\b`,
    // it's a sale: "All sales are final. $95 per person.", not "Gift card sales are final"
    String.raw`\ball (?:ticket )?sales (?:are |is )?final\b|\btoutes les ventes sont (?:finales|definitives)\b`,
    String.raw`\b(?:buy|purchase|select|choose|reserve|book|requires?|required|your) tickets?\b|(?<!\bnot )\b(?:buy(?:ing)?|purchas(?:e|ing)) (?:${COUNT} )?tickets?\b|\btickets? (?:are |is )?(?:required|non-?refundable|sold|purchased|charged)\b|\bticketed\b|\btickets?\b.{0,40}${PRICE}|${PRICE}.{0,40}\btickets?\b`,
    // French
    String.raw`\b(?:acomptes?|arrhes|pre-?paiements?|prepayee?s?)\b|\b(?:un|votre|ce) depot\b|\bdepots?(?: ?:| (?:de|requis|exige|obligatoire|non)\b)`,
    String.raw`\bdue?s? ${NOW}|\b(?:payer|paye|payable|payez) ${NOW}|\bpaiement (?:de ${PRICE} )?(?:est )?(?:requis|exige|obligatoire|du)\b`,
  ]);
  const RE_CHARGE = rx([
    String.raw`\b(?:is|are|be|being|sera|seront|serez|soit) (?:automatically |also )?${CHARGED}\b`,
    String.raw`\b${CHARGED}\b.{0,40}${PRICE}|${PRICE}.{0,60}\b(?:required|due|payable|${CHARGED})\b`,
    String.raw`\b(?:pay(?:er|ing)?|paierez) ${PRICE}|\brefund(?:ed)?\b.{0,20}${PRICE}|\brequires? ${PRICE}|\btakes? (?:full )?payment\b|\bmust be paid\b|\bpayment (?:is )?(?:required|due|needed)\b`,
    String.raw`\b(?:booking|reservation) (?:fee|charge)\b.{0,20}${PRICE}|${PRICE}.{0,20}\b(?:booking|reservation) (?:fee|charge)\b`,
    String.raw`${PRICE}.{0,40}\b(?:fee|charge) ${TO_BOOK}`,
    String.raw`\b(?:non-? ?|not )(?:refundable|remboursable)\b.{0,60}${PRICE}|${PRICE}.{0,60}\b(?:non-? ?|not )(?:refundable|remboursable)\b`,
    String.raw`\b(?:sub)?total\b.{0,25}${PRICE}|^amount\b.{0,25}${PRICE}`,
    String.raw`^(?:[a-z]+ ){0,2}(?:payments?|paiements?)(?: (?:amount|of|de))? ?[:-]? ?[a-z]{0,3}${PRICE}`,
    // "Balance due: $190"
    String.raw`\b(?:due|payable)(?: ?[:-]| is)? ?${PRICE}`,
    String.raw`${PRICE}(?: for \d+(?: [a-z]+)?)?,? ?\(?(?:(?:cad|usd|in|au|grand) )*total\b`,
    String.raw`${PRICE}.{0,60}\b${TAKE}\b|\b${TAKE} (?:an? )?${PRICE}(?! off\b)|(?<!\b(?:no|any) )\b${COST}\b.{0,40}\b${TAKE} from\b`,
    // "$50 will be applied to your card", not "a $50 hold will be applied ..."
    String.raw`${PRICE}(?:(?!\b(?:hold|authori[sz]ation|discount|credit(?! card)|reward)\b).){0,60}\bapplied to (?:your|the) (?:credit |debit |bank )?card\b`,
    String.raw`\brequires? (?:an? |full |immediate )*payment\b|\border summary\b.{0,80}${PRICE}|\b\d+ ?[x×] .{1,60}${PRICE}`,
    String.raw`\b\d+ ?[x×] ?(?:[a-z]{0,2})${PRICE}|${PRICE} ?[x×] ?\d`,
  ]);

  // A hold's wording: charged only for a no-show or a late cancellation, or only held on the card.
  const NO_SHOW = String.raw`(?:no[- ]?shows?|cancel\w*|fail\w*|miss|missed|(?:(?:can)?not|[a-z]+n't) (?:show|arrive|honou?r|attend|turn up|make it)|annul\w*|non[- ]presentation|ne vous presentez|absence)`;
  // "If you arrive late, a $25 fee will be charged", not "..., if you arrive late your table may be released".
  const LATE = String.raw`(?:(?:arriv\w*|show(?:ing)? up|turn(?:ing)? up|is|are|be|runs?|running)(?: (?!(?:and|or|but)\b)[a-z\d+-]+){0,5} (?:late|en retard)|late arrivals?)\b`;
  const LATE_FEE = String.raw`(?!.*\b(?:kept|keep|lost|already|was|were)\b)(?=.{0,80}\b(?:fee|penalty|${CHARGED})\b|[.!]?$| (?:and|or) )`;
  // "Less than 24 hours notice will be charged $25", not "Bookings made with less than 24 hours notice ...".
  const SHORT_NOTICE = String.raw`(?<!\b(?:book|reserv|made|mak|order)[a-z]*\b.{0,60})\b(?:(?:less|fewer) than|under|without) (?:at least )?[a-z\d-]+[- ](?:hours?|hrs?|days?)'?s? (?:of |advance |prior )?notice\b`;
  // A fee for changing the party size late: "Changes to party size within 24 hours will be charged $25". Not when
  // the sentence charges something else before it, or after an "and": "$95 is charged and changes to party size ...".
  const PARTY_SIZE = String.raw`(?:(?:party|group) size|number of (?:guests|people|diners))`;
  const PARTY_CHANGE = String.raw`(?:(?:chang(?:es?|ed|ing)|reduc(?:es?|ed|ing|tions?)|decreas(?:es?|ed|ing)|modif(?:y|ied|ying|ications?)|lower(?:ed|ing)?) (?:(?:to|in|of|the|your) )*${PARTY_SIZE}|${PARTY_SIZE} (?:(?:is|has|was) )?(?:chang|reduc|reduction|decreas|modif|lower|drop)[a-z]*)\b`;
  const NOT_ALSO_CHARGED = String.raw`(?!.*\b(?:and|but) (?:you|your|we|the|an?)\b.*\b(?:${CHARGED})\b)`;
  const RE_HOLD = rx([
    String.raw`^(?:(?!${PRICE}|\b${CHARGED}\b|\bno\b).)*?\b${PARTY_CHANGE}${NOT_ALSO_CHARGED}(?:(?!\b(?:charg|bill|but|you|your|card|experience|menu)|[,;:]).){0,50}? (?:(?:is|are|(?:will|may|can) be) (?:automatically |also )?${CHARGED}|(?:(?:will|may) )?(?:incurs?|results? in)|(?:is|are|(?:will|may) be) subject to)\b`,
    String.raw`\b(?:if|when|should|for)\b (?:(?:you|your|the|any|late|last[- ]minute|need|to) )*${PARTY_CHANGE}${NOT_ALSO_CHARGED}(?: (?:within|after|on|less|with|under) [^,;]{0,40}?)?${LATE_FEE}`,
    SHORT_NOTICE,
    String.raw`\b(?:if|when|should|event|case|cas|si|who|for)\b(?:(?!\b(?:charg|bill|book|pay|with)).){0,50}?\b${LATE}${LATE_FEE}`,
    String.raw`^(?:an? )?late arrivals?\b${LATE_FEE}|^(?:guests|parties|diners) ${LATE}${LATE_FEE}|\blate[- ]arrival (?:fee|charge|penalty)\b`,
    String.raw`\b(?:if|when|unless|should|event|case|cas|si|who)\b(?:(?!\b(?:charg|bill|book|pay|with)).){0,50}?\b${NO_SHOW}\b`,
    // "for late arrivals and no-shows", not "for this experience and can cancel ..."
    String.raw`\b(?:for|upon)\b(?! (?:this|the|your|our|\d+) (?!late|last|no[- ]|cancel|miss|fail))(?:(?!\b(?:charg|bill|book|pay|with|can\b|may\b|experience|menu|dinner|meal)).){0,50}?\b${NO_SHOW}\b`,
    String.raw`^(?:an? )?(?:late |later |last[- ]minute )?${NO_SHOW}\b|\b(?:to|on) (?:all |any |late )?no[- ]?shows?\b`,
    String.raw`\bcancel\b.{0,60}\b(?:to avoid\b|or you\b|or your\b(?=.*\b(?:${CHARGED}|fee|penalty)\b))|^to avoid\b`,
    String.raw`\b(?:reservations?|bookings?|tables?) (?:(?:that are|which are|not) )?(?:cancel\w*|missed)\b`,
    // the cancellation is what's charged: "Same-day cancellations are charged $25", "Within 24 hours, cancellations will be charged $50"
    String.raw`(?<!\b(?:free|no|with|without|including|allows?|of) )\b(?:cancell?ations?|no[- ]?shows?)\b(?:(?!\b(?:charg|bill|and|but|you|your|card|experience|menu)|[,;:]).){0,50}? (?:(?:is|are|(?:will|may|can) be) (?:automatically |also )?${CHARGED}|(?:(?:will|may) )?(?:incurs?|results? in)|(?:is|are|(?:will|may) be) subject to)\b`,
    // "Toute annulation à moins de 24 h sera facturée 25 $", unless something else is charged before or after it
    String.raw`^(?:(?!${PRICE}|\b${CHARGED}\b).)*?(?<!\bsans )\bannulations?\b(?:(?!\b(?:(?:et|mais) (?!(?:toute )?(?:non|absence))|vous|votre|carte|experience|menu|repas|gratuit|possible)|[,;:]).){0,50}? (?:est|sont|sera|seront) ${CHARGED}\b(?!.*\b${CHARGED}\b|.*${PRICE}.*${PRICE})`,
    String.raw`\b(?:no[- ]?show|cancell?ation)(?: or (?:no[- ]?show|(?:late )?cancell?ation))? (?:fee|charge|penalty)\b|\bfrais d'annulation\b|\bmissing guests?\b`,
    String.raw`\b(?:not|[a-z]+n't|without) cancel`,
    String.raw`\b(?:temporary|card|authori[sz]ation) hold\b|\bhold (?:of|on your)\b|\bpre-?authori[sz]`,
  ]);
  // "cannot cancel", "no cancellations": the booking is final, which is no hold (but "if you cannot cancel in time" is).
  const RE_FINAL = rx([
    String.raw`(?<!\b(?:if|unless|when|who|case) (?:[a-z]+ ){0,2})\b(?:(?:can ?not|can't|may not|must not|unable to|not able to|not allowed to) (?:be )?cancel\w*|no (?:(?!shows?\b)[a-z]+ (?:or|and) )?cancell?ations?\b(?! (?:fee|charge|penalty|notice)))`,
    String.raw`\b(?:non-? ?|not (?:be )?)cancell?able\b|\bcancell?ations? (?:(?:is|are|will be) )?(?:not |[a-z]+n't )(?:be )?(?:allowed|permitted|possible|accepted|available)\b`,
    String.raw`\bnon annulables?\b|\baucune annulation\b|\bannulations? (?:impossible|non )`,
  ], "g");
  const isHold = (s) => RE_HOLD.test(s.replace(RE_FINAL, " ~ "));
  // A hold that explains an amount elsewhere on the page has to name a fee, a card hold or being late. "Cancellation
  // policy", "Cancel free of charge until 5pm" and "If you need to cancel, call us" don't.
  const RE_NO_FEE = /\bfree of charge\b|\b(?:no|zero|without|sans) (?:an? |any |aucuns? )?(?:cancell?ation )?(?:fees?|charges?|penalty|penalties|frais)\b/g;
  const RE_FEE_TERMS = rx([PRICE, String.raw`\d ?%`,
    String.raw`\b(?:${CHARGED}|charges?|fees?|penalt\w*|frais|hold|pre-?authori\w*|no[- ]?shows?|non[- ]presentation|absence|late|tardives?|miss\w*|fail\w*)\b`,
    String.raw`^(?!.*\b(?:free|gratuit\w*)\b).*\b(?:within|less than)\b`]);
  const isFeeHold = (s) => isHold(s) && RE_FEE_TERMS.test(s.replace(RE_NO_FEE, " ~ "));
  const RE_MONEY_BACK = /(?<!non-?\s?)\b(?:refund|reimburs|rembours|returned|forfeit|even if)|\bnon-? ?refundable (?:if|when|unless)\b/;  // so it was taken first
  // The day of the visit, not of the booking: "on the day you book", "on the day of booking", "on the day your booking is
  // made". "On the day of your reservation" is the visit.
  const ON_THE_DAY = String.raw`on the day\b(?! (?:(?:that |when )?(?:you|we) (?:book|reserv|confirm|complet|purchas|buy|order|submit|check ?out|(?:make|place) )` +
    String.raw`|of (?:(?:the|your) )?(?:booking|purchase|checkout|confirmation|order)|of (?:reservation|reserving|making|confirming|completing)` +
    String.raw`|(?:that |when )?(?:the|your) (?:reservation|booking|order|purchase) (?:is|was|gets) (?:made|placed|confirmed|booked|completed|submitted)))`;
  const RE_LATER = new RegExp(String.raw`\b(?:at|in) the (?:restaurant|venue|end)\b|\bon arrival\b|\b${ON_THE_DAY}|\bau restaurant\b`);
  // The whole bill is paid at the restaurant, which explains an amount next to a card form. Only as a full sentence:
  // not "You'll pay the balance / for drinks at the restaurant", nor a bare "Pay at the restaurant" option.
  const RE_PAY_LATER = new RegExp(String.raw`^(?:(?:you|you'll|you will|guests|guests will) (?:only |simply |just )?pay|payment (?:is|will be) (?:made|taken|due|collected|processed)|(?:vous paierez|vous payez|le paiement (?:se fait|se fera|est effectue|sera effectue)))` +
    String.raw` (?:directly |directement )?(?:(?:at|in) the (?:restaurant|venue)|au restaurant)(?: after (?:your|the) (?:meal|visit|dinner)| on (?:arrival|the day))?[.!;]?$`);
  // "The bill must be paid in full at the restaurant": there "in full" is how much, not when. Only words about paying may
  // stand between the two: not "paid in full before you dine at the restaurant" or "... at the restaurant when you book".
  const AT_VENUE = String.raw`(?:(?:at|in) the (?:restaurant|venue)|at the end of (?:the|your) (?:meal|visit|dinner|evening|night)|on arrival|${ON_THE_DAY})\b`;
  const RE_FULL_LATER = new RegExp(String.raw` in full(?=(?: (?:is|are|will|must|be|due|payable|paid|made|taken|collected|required|directly|by|in|with|cash|or|credit|debit|card)){0,7} ${AT_VENUE}(?!.*(?<![a-z])${NOW}))`, "g");
  const RE_PART_PAID = /\b(?:balance|remain\w*|rest of|solde)\b/;
  const RE_EXTRA = /\b(?:minimum|gratuity|service charge|corkage|cake|cutting)\b/;
  const RE_MIN_SPEND = new RegExp(String.raw`${PRICE}(?: ?(?:per |\/ ?)(?:person|guest|table))? minimum spend\b|\bminimum spend(?: (?:of|is))?:? ${PRICE}`, "g");
  // Amounts that aren't the price of this booking: "$10 off", "Save $10", "a $20 reward", "Prix fixe $65 per person".
  // Only the amount is cut out, and not one worked out for the party ("Menu: $190 for 2 guests").
  const MENU = String.raw`(?:prix[- ]fixe|menu)(?: (?:menu|lunch|brunch|dinner))?`;
  const RE_NOT_THE_PRICE = new RegExp(String.raw`${PRICE} (?:off|discount|(?:dining )?rewards?|gift cards?|de (?:rabais|reduction))\b|\b(?:save|earn) (?:up to )?${PRICE}` +
    String.raw`|\b${MENU}(?: price)?(?: ?[:–-]| is| at| a)? ?[a-z]{0,3}${PRICE}(?![\d.,]*\d| for\b)|${PRICE}(?: ?(?:per |\/ ?)(?:person|guest))? (?:[a-z\d-]+ )?${MENU}\b(?!(?: [a-z]+)? for \d)`, "g");
  // Extras paid at the restaurant: "Corkage: $35 per bottle", "Cake cutting fee $5 per person", "$5 per person cake fee".
  // Only their own amount is cut out: "$95 per person, corkage $35" still leaves the $95.
  const EXTRA_FEE = String.raw`(?:corkage|cakeage|(?:cake[- ])?(?:cutting|plating)|cake(?= (?:fee|charge)))`;
  const RE_EXTRA_PRICE = new RegExp(String.raw`(?<!\bno )\b${EXTRA_FEE}\b(?: ?\([^)$€£]{0,20}\))?(?:(?!\b(?:and|includ\w*|free|waived|class|menu|experience|dinner)\b)[^$€£\d.,;+]){0,30}?${PRICE}` +
    String.raw`|${PRICE} ?(?:per |\/ ?|a )(?:bottle|magnum)\b` +
    String.raw`|${PRICE}(?: ?(?:per |\/ ?)(?:person|guest|cake|slice|table))? (?:${EXTRA_FEE}\b(?! (?:is )?(?:includ|free|waived|class))` +
    String.raw`|(?:(?:fee|charge) )?(?:(?:applies|will apply|is charged|will be charged) )?(?:for|to|on) (?:(?:bringing|cutting|plating|outside|your|own|an?|any|the|birthday|in) ){0,4}cakes?\b(?! (?:class|decorat|workshop|experience|menu|tasting)))`, "g");
  // Other extras on the restaurant's bill: "Split plates are charged $10", "Valet parking: $20", "Kids under 10 are charged $25",
  // "Outside desserts are charged $5".
  // The extra and its amount must be the whole sentence: not "$95 per person with valet parking", "Kids are charged $25 and
  // adults $95" or "... to your card". For kids it must be a sentence: "Kids $25.00" can be a line of the order.
  const ON_SITE = String.raw`(?:(?:the|our|all|any|on-?site|self|secure|underground|garage|hotel|valet) )*(?:split(?:ting)?[- ](?:an? )?(?:plates?|entrees?|dish(?:es)?)|(?:plate|entree)[- ](?:split(?:ting|s)?|sharing)|parking|valet|outside (?:desserts?|cakes?|food|wines?|bottles?))`;
  const KIDS = String.raw`(?:kids|children|a child)(?: \(?(?:under|below|aged?|ages|up|to|between|and|or|younger|years?|yrs?|old|of|the|\d{1,2}(?:[-–]\d{1,2})?)\)?){0,8}`;
  const FEE = String.raw`(?:fee|charge|surcharge)`;
  const PER_ITEM = String.raw`(?: each| extra|(?: ?\/ ?| per | an? )(?:plate|dish|entree|car|vehicle|hour|night|evening|child|kid|person|guest|table|dessert|cake|bottle))?`;
  const CARD_FEE = String.raw`\d+(?:[.,]\d+)? ?% (?:(?:credit |debit )?card |processing |transaction )*${FEE}`;
  const CARD_PAYMENTS = String.raw`(?:all |any )?(?:credit |debit )?(?:(?:and|or) (?:credit |debit ))?card (?:payments?|transactions?)`;
  const PAID_BY = String.raw`(?:(?:an?|one|single) )*(?:(?:credit|debit|bank) (?:or (?:credit|debit) )?)?(?:cards?|cash|cheques?|visa|mastercard|amex|american express)`;
  // "A $10 cover charge applies on Fridays": only the days or the music may follow, not "for New Year's Eve dinner".
  const COVER = String.raw`(?:(?:live )?(?:music|entertainment) )?cover (?:charge|fee)`;
  const COVER_DAYS = String.raw`(?:(?:,? |-)(?:on|every|during|for|from|to|through|and|or|&|live|music|entertainment|nights?|evenings?|weekends?|weeknights?|holidays?|(?:mon|tues|wednes|thurs|fri|satur|sun)days?)\b){0,8}`;
  const APPLIES = String.raw`(?: (?:applies|will apply|may apply|(?:is|will be|may be) (?:charged|added|applied)))?(?: to (?:your|the) (?:final )?bill)?`;
  const RE_ON_SITE = rx([
    String.raw`^(?:on${COVER_DAYS},? )?(?:(?:there is|there's|there will be|we charge) )?(?:an? )?${PRICE}${PER_ITEM} ${COVER}${PER_ITEM}${APPLIES}${COVER_DAYS}[.!;]?$`,
    String.raw`^(?:on${COVER_DAYS},? )?(?:(?:there is|there's|there will be|we charge) )?(?:(?:an?|the|our) )?${COVER}(?: ?[:–-]| of| is)? ${PRICE}${PER_ITEM}${APPLIES}${COVER_DAYS}[.!;]?$`,
    String.raw`^${ON_SITE}(?: ${FEE})?(?: ?[:–-]| (?:is|are|will|be|available|costs?|charged|incurs?|at|for|of|an?|additional|extra|flat)\b){0,6} ?${PRICE}${PER_ITEM}(?: ${FEE})?[.!;]?$`,
    String.raw`^${KIDS} (?:is|are|pay|will be|will pay)(?: charged)?(?: at)?(?: an?)?(?: (?:flat|reduced))? ${PRICE}${PER_ITEM}[.!;]?$`,
    String.raw`^(?:(?:we|you will be|you'll be) charged? )?(?:an? )?(?:(?:additional|extra) )?${PRICE}(?: (?:extra|additional|per (?:plate|dish|entree|car|vehicle|(?:person|guest)(?= ${FEE}\b))))?(?: ${FEE})?(?: (?:applies|will apply|is charged|will be charged|is added|will be added))?(?: (?:for|to|on))? ${ON_SITE}(?: ${FEE})?(?: (?:applies|will apply|is charged|will be charged))?[.!;]?$`,
    String.raw`^we charge ${PRICE} for ${KIDS}[.!;]?$`,
    // "3% surcharge will be charged on credit card payments"
    String.raw`^(?:(?:there is|we charge|we add) )?(?:an? )?${CARD_FEE}(?: (?:is|will be|may be) (?:charged|added|applied)| (?:applies|will apply))? (?:on|to|for) ${CARD_PAYMENTS}[.!;]?$`,
    String.raw`^${CARD_PAYMENTS} (?:(?:is|are|will be) (?:charged|subject to)|(?:will )?incur) (?:an? )?${CARD_FEE}[.!;]?$`,
    // "Bills must be paid by card": how the restaurant's bill is paid. Nothing about when, or an amount, may follow.
    String.raw`^(?:(?:the|your|all) )?(?:final )?bills? must be paid (?:only )?(?:by|with|in|using) ${PAID_BY}(?:(?:,|,? or|,? and) ${PAID_BY})*(?: only)?[.!;]?$`,
  ]);
  const RE_PLUS = /\b(?:plus|includ\w*|and|tax(?:es)?)\b|\+/;
  // The "+" and "and" of a party size or between two extras add nothing to the bill: "20% gratuity for parties of 6+".
  const RE_NOT_PLUS = new RegExp(String.raw`\b(?:part(?:y|ies)|groups?|tables?|bookings?|reservations?) (?:sizes? )?(?:of |with |over )?[a-z\d]+ ?(?:\+|and (?:more|up|over|above|larger|greater)\b)` +
    String.raw`|(?<![$€£\d.,])\d+ ?(?:\+|and (?:more|up|over)) ?(?=guests?|people|persons?|diners?)|(?<=\b(?:gratuity|service charge)) and (?=(?:an? )?(?:\d+ ?% )?(?:gratuity|service charge))`, "g");
  // With an amount in the sentence, any "plus" may still be adding to it.
  const hasPlus = (s) => RE_PLUS.test(new RegExp(PRICE).test(s) ? s : s.replace(RE_NOT_PLUS, " ~ "));
  // "Free cancellation until 5pm. After that, a $25 fee will be charged.", in one sentence or two.
  const RE_AFTER_THAT = /^(?:after (?:that|this|then|\d{1,2}(?::\d\d)? ?[ap]m)|otherwise|thereafter)\b/;
  // The same with the "otherwise" last: "A charge of $25 per guest will be applied otherwise." Not "unless stated otherwise"
  // or "The $95 charge is non-refundable otherwise".
  const RE_OTHERWISE_LAST = /^(?!.*\b(?:unless|until|except|lost|kept|keep)\b|.*refund).*\botherwise[.!;]?$/;
  const RE_ANY_CHARGE = new RegExp(String.raw`${PRICE}|\b${CHARGED}\b`);
  // Also "24 hours notice of cancellation, otherwise ..." and "24 hours notice is required, otherwise ...".
  const RE_CANCEL_UNTIL = /(?:\b(?:cancel|annul)\w*\b.{0,60}?\b(?:until|till|before|by|up to|prior to|jusqu'a|avant|(?:hours?|hrs?|days?) in advance)\b|\b\d+[- ](?:hours?|hrs?|days?)'?s? (?:of |advance |prior )?(?:notice\b.{0,20}? (?:of|for|to) (?:an?y? )?cancel\w*|cancell?ation notice|notice (?:is )?(?:required|needed)(?! (?:to|for|when|before) (?!(?:an?y? )?cancel)))\b)/;
  const RE_CANCEL_THEN = new RegExp(`^(?:(?!${PRICE}|\\b${CHARGED}\\b).)*?${RE_CANCEL_UNTIL.source}.{0,40}\\b(?:after (?:that|this|then|which)|otherwise|thereafter)\\b`);
  const allowsCancelUntil = (s) => RE_CANCEL_UNTIL.test(s.replace(RE_FINAL, " ~ ")) && !RE_MONEY_BACK.test(s);

  // Hold wording that only looks like "now": notice given ("cancelled less than 24 hours in advance"), and "charged in
  // full" for a no-show (unless a refund is mentioned: then it was taken first).
  const RE_NOTICE = new RegExp(String.raw`(\b${NO_SHOW}\b(?:(?!\b(?:charg|bill|pay|paid|tak|collect)).){0,50}?\b(?:hours?|hrs?|days?|weeks?)) in advance\b`, "g");
  // "$25 for cancellations made after your reservation is confirmed": when it was cancelled, not when it's charged.
  const RE_CANCELLED_AFTER = new RegExp(String.raw`(\b${NO_SHOW}\b(?:(?!\b(?:charg|bill|pay|paid|tak|collect|process)).){0,50}?) ${WHEN_BOOKED}`, "g");
  const RE_IN_FULL = new RegExp(String.raw`(\b${CHARGED}\b.{0,60}?) in full\b`, "g");
  // Which card, not when: "No-shows will be charged $25 per person to the card used (or on file) at booking". Only in a
  // clause that is a hold itself: not "You will be charged $95 to the card on file at booking and no-shows $25". An "if"
  // at the start is for all of them: "If you no-show, a fee applies and you will be charged $25 to the card ...".
  const RE_WHICH_CARD = new RegExp(String.raw`(\bcard (?:(?:(?:that )?you |(?:that )?(?:was|is) )?(?:used|use|provided?|given|give|entered|enter|supplied|saved)|on file)) (?:${AT_BOOKING}|${WHEN_BOOKED})`, "g");
  // "..., plus $25 if you no-show", "... or $25 for a no-show": an amount of its own for the no-show.
  const HOLD_AMOUNT = String.raw`(?=(?:an? )?(?:(?:additional|extra|further) )?(?:(?:${PRICE}|\d+ ?%).*\b(?:${NO_SHOW}|${LATE})|(?:no[- ]?show|(?:late )?cancell?ation)))`;
  const RE_CLAUSE = new RegExp(String.raw`((?:,? (?:and|but)|,) (?=no[- ]?shows?\b|cancell?ations?\b)|,? (?:and|but) (?=(?:an?|the|you|your|we) )|,? (?:plus|and|\+) ${HOLD_AMOUNT}|,? or (?=(?:an? )?(?:${PRICE}|\d+ ?%))${HOLD_AMOUNT})`);
  const RE_PLUS_HOLD = new RegExp(String.raw`,? (?:plus|\+) ${HOLD_AMOUNT}`);
  // Only an "if" that is itself about a no-show, cancelling or being late: not "If you book this menu, no-shows are charged
  // $25 and you will be charged $95 to the card on file at booking".
  const RE_IF_CLAUSE = /^(?:if|when|should|in case|in the event)\b[^,]*/, RE_NO_SHOW = new RegExp(String.raw`\b${NO_SHOW}\b`);
  function dropHoldTiming(sentence) {
    const [opening] = RE_IF_CLAUSE.exec(sentence) || [""];
    const clauses = isHold(opening) || RE_NO_SHOW.test(opening) ? [sentence] : sentence.split(RE_CLAUSE);
    const s = clauses.map((c) => (isHold(c) ? c.replace(RE_WHICH_CARD, "$1 ~") : c)).join("");
    const t = s.replace(RE_NOTICE, "$1 ~").replace(RE_CANCELLED_AFTER, "$1 ~");
    return isHold(t) && !/refund|\bpaid\b/.test(t) && !RE_MONEY_BACK.test(t) ? t.replace(RE_IN_FULL, "$1 ~") : t;
  }

  // A "No-show policy" heading explains the charge in the block right under it, unless that is about the price of
  // the booking itself. A plain "Cancellation policy" doesn't say when the charge is made, so it isn't enough; a
  // "24-hour cancellation policy" does. The heading can also be the first sentence of the block.
  const LATE_CANCEL = String.raw`(?:late |last[- ]minute )cancell?ations?`;
  const RE_POLICY_HEADING = new RegExp(String.raw`^(?:\d+[- ](?:hours?|hrs?|days?) cancell?ation policy|(?:(?:late |last[- ]minute )?cancell?ations?(?: ?[&\/,] ?| and | or ))?(?:no[- ]?shows?|${LATE_CANCEL})(?:(?: ?[&\/,] ?| and | or )(?:no[- ]?shows?|(?:late )?cancell?ations?))?(?: (?:policy|fees?|charges?))?) ?[:.]?$`);
  const RE_POLICY_FEE = new RegExp(String.raw`\b(?:${CHARGED}|charge|fee|penalty)\b`);
  const RE_BOOKING_PRICE = /refund|\b(?:returned|forfeit|even if|regardless|final|total|experience|event|menu|dinner|meal|class|tax(?:es)?|applied|credited|booking fee|reservation fee|to (?:hold|book|reserve|secure|confirm)|no[- ]?show (?:fee|charge)|\d+ ?[x×])\b/;
  function underPolicyHeading(line, above) {
    const block = plain(line);
    return RE_POLICY_HEADING.test(plain(above)) && RE_POLICY_FEE.test(block) && !RE_BOOKING_PRICE.test(block) &&
      block.search(RE_FINAL) < 0;
  }

  // "24-hour cancellation policy: $25 per person", also as a heading with only the amount under it.
  const RE_POLICY_AMOUNT = new RegExp(String.raw`^\d+[- ](?:hours?|hrs?|days?) cancell?ation policy ?[:–-] ?[a-z]{0,3}${PRICE}(?: ?(?:per |\/ ?)(?:person|guest))?(?: fee)?\.?$`);
  // The fee for turning up late: "Tables are held for 15 minutes, after which a $25 fee is charged", in one sentence or two.
  // Only a fee: not "$95 is charged", nor a table held while you check out.
  const RE_TABLE_HELD = new RegExp(String.raw`^(?:(?!${PRICE}|\b(?:${CHARGED}|complet\w*|confirm\w*|check ?out|pay\w*|purchas\w*|while|to (?:book|reserve))\b).)*\b(?:held|hold|grace)\b` +
    String.raw`(?:(?!${PRICE}|\b(?:${CHARGED}|complet\w*|confirm\w*|check ?out|pay\w*|purchas\w*|while|to (?:book|reserve))\b).)*[,.;]? (?:after (?:which|that|this)|thereafter),? ` +
    String.raw`(?:(?:your|the) (?:table|reservation) (?:may|will) be (?:released|given away|cancelled) and )?(?:(?:you|your card) (?:will|may) be charged )?` +
    String.raw`(?:an? )?${PRICE}(?: per (?:person|guest))? (?:(?:late|no[- ]?show|late arrival|cancellation) )?fee(?: per (?:person|guest))?(?: (?:applies|(?:will|may) apply|(?:is|(?:will|may) be) charged))?(?: to your card)?[.!;]?$`);
  // "You won't be charged unless you don't show or cancel after 7:30 PM. The restaurant may charge a fee of $25.00 per
  // person.": the fee is the one the sentence before it is about. Only a "fee", not "Your card will be charged $95".
  const RE_ONLY_NO_SHOW = new RegExp(String.raw`^(?:you|your (?:credit |debit )?card) (?:(?:will not|won't) be charged unless|will only be charged if) you (?:(?:do|are|have|need to|late) )?${NO_SHOW}\b` +
    String.raw`(?!.*(?:${PRICE}|\b${CHARGED}\b|\b(?:and|but) (?:you|your|we|the|an?)\b|(?<![a-z])${NOW}))`);
  const FEE_AMOUNT = String.raw`an? (?:fee of (?:up to )?${PRICE}|${PRICE}(?: per (?:person|guest))? fee)(?: per (?:person|guest))?`;
  const RE_THE_FEE = new RegExp(String.raw`^(?:(?:the restaurant|we) (?:may|will) charge(?: you| your card)? ${FEE_AMOUNT}|(?:you|your card) (?:may|will) be charged ${FEE_AMOUNT}|${FEE_AMOUNT} (?:may|will) be charged)[.!;]?$`);
  // Charged only for cancelling late, in this sentence or as the end of the one before it.
  // ("$95 per person, not charged if you need to cancel" isn't, but "not charged if you cancel in time, otherwise $25" is.)
  const isLateCancel = (s, before) => (RE_THE_FEE.test(s) && RE_ONLY_NO_SHOW.test(before)) ||
    isHold(/\b(?:otherwise|thereafter|after (?:that|this|then|which))\b/.test(s) ? s : s.replace(RE_FREE_CANCEL, " ~ ")) ||
    RE_POLICY_AMOUNT.test(s) || RE_POLICY_AMOUNT.test(`${before.replace(/ ?[:.]$/, "")}: ${s}`) || RE_CANCEL_THEN.test(s.replace(RE_FINAL, " ~ ")) ||
    (/\d+[- ]min/.test(`${before} ${s}`) && (RE_TABLE_HELD.test(s) || RE_TABLE_HELD.test(`${before} ${s}`))) ||
    ((RE_AFTER_THAT.test(s) || (RE_OTHERWISE_LAST.test(s) && !RE_ANY_CHARGE.test(before))) && (isHold(before) || allowsCancelUntil(before)));

  // "For parties of 8 or more, a deposit may be / is required", "Parties of 8 or more require a deposit": says nothing
  // about a table for 2. The whole sentence must say just that, and it still counts when the target's party is that
  // large. When the party size isn't known, only a "may" is left out.
  // Also "eight or more", "larger than 8" and "6-10" (which starts at 6). "Larger parties" gives no number: a table for up
  // to 4 isn't one, from 5 it may be.
  const LARGE_FROM = 5;
  const PARTIES = "(?:parties|groups|tables|bookings|reservations)", LARGER = "(?:larger?|big(?:ger)?)";
  const MORE_THAN = String.raw`(?:(?:larger|bigger|greater|more) than|over|above|exceeding)`;
  const LARGE_PARTY = String.raw`((?:${LARGER} )?${PARTIES} (?:(?:of )?${MORE_THAN} ${COUNT}|of ${COUNT}(?: ?\+| (?:or|and) (?:more|up|over|above|larger|greater)| ?[-–] ?${COUNT}| to ${COUNT})|between ${COUNT} and ${COUNT})(?: (?:guests|people|persons|diners))?|${LARGER} ${PARTIES})`;
  // The smallest party it is about.
  const RE_COUNT = new RegExp(String.raw`\b${COUNT}\b`), RE_MORE_THAN = new RegExp(MORE_THAN + " " + COUNT);
  function smallestParty(text) {
    const [n] = RE_COUNT.exec(text) || [];
    if (!n) return LARGE_FROM;
    return (Number(n) || COUNT_WORDS.indexOf(n) + 1) + (RE_MORE_THAN.test(text) ? 1 : 0);
  }
  const EACH = String.raw`(?: per (?:person|guest))?`;
  const DEPOSIT = String.raw`(?:an? )?(?:${PRICE}${EACH} )?(?:deposits?|pre-?payments?)(?: of ${PRICE}${EACH})?`;
  const NEEDS_DEPOSIT = String.raw`${DEPOSIT} (?:may be|is|are|will be) (?:required|requested|needed|taken|collected|charged)`;
  const RE_LARGE_PARTY = new RegExp(String.raw`^(?:for ${LARGE_PARTY},? ${NEEDS_DEPOSIT}|${NEEDS_DEPOSIT} for ${LARGE_PARTY}|${LARGE_PARTY} (?:(?:will|may) )?(?:require|need) ${DEPOSIT})[.!;]?$`);
  // "For private events, a deposit is required." isn't about a table either; "for this private event" may be.
  const PRIVATE = String.raw`(?:all )?private (?:events|parties|functions)`;
  const RE_PRIVATE_EVENTS = new RegExp(String.raw`^(?:for ${PRIVATE},? ${NEEDS_DEPOSIT}|${NEEDS_DEPOSIT} for ${PRIVATE}|${PRIVATE} (?:(?:will|may) )?(?:require|need) ${DEPOSIT})[.!;]?$`);
  function isForLargerParty(sentence, partySize) {
    const s = plain(sentence), m = RE_LARGE_PARTY.exec(s);
    if (!m) return false;
    return partySize ? partySize < smallestParty(m[1] || m[2] || m[3]) : /\bmay\b/.test(s);
  }

  // What the sentence still says about a charge once the reassurance is gone.
  function isChargeSentence(sentence, previous, inPolicy) {
    const s = dropHoldTiming(plain(sentence).replace(NO_TICKETS, " ~ ").replace(REASSURANCE, " ~ ").replace(RE_FULL_LATER, ""));
    if (RE_CHARGE_NOW.test(s)) return true;
    if (inPolicy) return false;
    const before = plain(previous || "").replace(/^cancel/, "if cancel");
    // "You will be charged $95 and a no-show fee applies": the second clause doesn't excuse the first.
    // Nor does "... and (all, same-day) cancellations / reservations cancelled late are charged $25"; not split: "charged $25 for late arrivals and no-shows".
    const first = s.split(/ (?:and|but) (?=(?:an?|the|any|no|late|less|you|we|if) )|(?:,? (?:and|but)|,) (?=(?:(?!(?:if|when|where|should|unless|only|for|with)\b)[a-z\d-]+ ){0,3}(?:no[- ]?shows?|cancell?ations?|(?:reservations?|bookings?|tables?) (?:(?:that|which) (?:are|is) |not )?(?:cancel\w*|missed)|(?:guests|parties|diners|those|anyone) who (?:cancel\w*|no[- ]?show|miss|fail))\b[^,;]{0,40}? (?:is|are|will|may|can|incurs?|pay) )/)[0].split(RE_PLUS_HOLD)[0];
    return [s, first].some((c) => RE_CHARGE.test(c) &&
      !(isLateCancel(c, before) && !RE_MONEY_BACK.test(c)) &&
      !(RE_LATER.test(c) && !RE_PART_PAID.test(c)) && !(RE_EXTRA.test(c) && !hasPlus(c)) && !RE_ON_SITE.test(c));
  }

  // The page's text as displayed lines, without hidden elements and unselected <option>s: inline text is
  // joined ("Total due: <b>$85</b>"), blocks (also a <span> displayed as one) and <br> split. Inline tags laid
  // out by a flex or grid parent can be one row ("$190" "total") or separate lines: `splitItems` picks.
  // A line that is only an amount belongs to the label before it, and so does what follows a bare "Total".
  // The site's own header, nav and footer are left out: only those at the top of the page, not in a dialog,
  // the form or some other block, where they may hold the total.
  const INLINE = /^(?:a|abbr|b|bdi|em|font|i|label|mark|s|small|span|strong|sub|sup|time|u)$/i;
  const CHROME = "header, nav, footer, [role='banner'], [role='navigation'], [role='contentinfo']";
  const RE_ONLY_PRICE = new RegExp(`^[a-z]{0,3}(?:${PRICE}|${ZERO})(?: ?(?:cad|usd))?$`);
  const RE_TOTAL_LABEL = /^(?:[a-z]+ )?(?:sub)?total\b[^$€£]{0,25}$/;
  const RE_AFTER_TOTAL = new RegExp(`^(?:\\(|\\d+ [a-z]+$|[a-z]{0,3} ?${PRICE})`);
  const IN_CONTENT = "main, form, article, section, dialog, [role='main'], [role='dialog'], [role='alertdialog'], [aria-modal='true']";
  const notShown = (el) => getComputedStyle(el).display === "none" || (el.tagName === "OPTION" && !el.selected);
  function isSiteChrome(el) {
    if (!el.matches(CHROME) || el.parentElement.closest(IN_CONTENT)) return false;
    // Up to <body>, only wrappers around the whole page (<div id="root">).
    for (let up = el.parentElement; up !== document.body; up = up.parentElement) {
      if ([...up.parentElement.children].some((c) => c !== up && !TW.inBar(c) && !notShown(c) && !/^(?:script|style|noscript|template|link)$/i.test(c.tagName) &&
        c.textContent.trim())) return false;
    }
    return true;
  }
  function pageLines(splitItems) {
    const lines = [""];
    const walk = (node) => {
      const { visibility, display } = getComputedStyle(node);
      const visible = visibility === "visible";  // a child of a hidden element can be visible
      const laidOut = /flex|grid/.test(display);
      for (const n of node.childNodes) {
        if (n.nodeType === 3 && visible) lines[lines.length - 1] += `${n.nodeValue} `;
        if (n.nodeType !== 1 || /^(?:script|style|noscript|template)$/i.test(n.tagName)) continue;
        if (TW.inBar(n) || notShown(n) || isSiteChrome(n)) continue;  // the bot's bar shows the target's name
        const block = !INLINE.test(n.tagName) ||
          (laidOut ? splitItems : !/^(?:inline|contents)/.test(getComputedStyle(n).display));
        if (block) lines.push("");
        walk(n);
        if (block) lines.push("");
      }
    };
    walk(document.body);
    // An amount built from several elements ("$", "190", ".00") is put back together.
    const tidy = (x) => x.replace(/\s+/g, " ").replace(/([$€£]) (?=\d)/g, "$1").replace(/(\d) (?=[.,]\d)/g, "$1").trim();
    const out = [];
    for (const l of lines.map(tidy).filter(Boolean)) {
      const last = out.length ? plain(out[out.length - 1]) : "";
      if (out.length && (RE_ONLY_PRICE.test(plain(l)) || (RE_TOTAL_LABEL.test(last) && RE_AFTER_TOTAL.test(plain(l))))) out[out.length - 1] += ` ${l}`;
      else out.push(l);
    }
    return out;
  }

  // "p.m." doesn't end a sentence when the next word is lower case or a time zone.
  const RE_PM = /\b([ap])\.\s?m\.(?=,|\s+(?:[a-z]|(?:[ECMP][SD]?T|GMT|BST)\b))/g;
  const RE_PM_UPPER = /\b([AP])\.\s?M\.(?=,|\s+(?:[a-z]|(?:[ECMP][SD]?T|GMT|BST)\b))/g;
  const sentences = (line) => line.replace(RE_PM, "$1m").replace(RE_PM_UPPER, "$1M").split(/(?<=[.!?;])\s+/);

  // A hold that says when the card is charged or held, not just that some fee exists.
  const RE_WHEN_CHARGED = new RegExp(String.raw`\b(?!charge\b)${CHARGED}\b|\bhold\b|\bpre-?authori[sz]`);
  // "Price: $190", "$190 for 2 guests"; not "Menu price", nor a restaurant's price range ("Price: $31 to $50").
  const RE_CHECKOUT_PRICE = new RegExp(String.raw`^(?:(?!menu\b)[a-z]+ ){0,2}(?:price|cost|amount)\b(?! range)[^$€£\d]{0,25}${PRICE}(?![\d.,]*\d| ?(?:to|-|–) ?[a-z]{0,3}[$€£\d])|^[a-z]{0,3}${PRICE}(?: for \d+(?: [a-z]+)?)?$`);
  // A restaurant called "The Deposit" or "Ticketed Diner": its name says nothing about a charge. Only a line that is
  // just the name (and no label for the amount under it), or "... at / from The Deposit" with the same capitals.
  const RE_LABELLED_PRICE = new RegExp(String.raw`^${PRICE}(?![\d.,]*\d| ?(?:and (?:under|over)|to|-|–)(?: |$))`);
  function withoutNames(lines, names) {
    const known = names || [];  // null when the restaurant page had none
    const inText = known.filter((n) => /\p{Lu}/u.test(n)).map((n) =>
      new RegExp(String.raw`(?<=\b(?:at|from) )${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\p{L}\p{N}])`, "gu"));
    return lines.map((line, i) => {
      const isName = !/:$/.test(line) && known.some((n) => TW.nameMatches(line, n)) && !RE_LABELLED_PRICE.test(plain(lines[i + 1] || ""));
      return isName ? "" : inText.reduce((l, re) => l.replace(re, "~"), line);
    });
  }
  const chargeNotice = (partySize, names) => noticeIn(withoutNames(pageLines(true), names), partySize) ||
    noticeIn(withoutNames(pageLines(false), names), partySize);
  function noticeIn(page, partySize) {
    const lines = page.map((line) => sentences(line).map((s) => (isForLargerParty(s, partySize) || RE_PRIVATE_EVENTS.test(plain(s)) ? "" : s)));
    let policyFee = false;
    for (const [i, l] of lines.entries()) {
      const above = i ? lines[i - 1] : [""];
      const inPolicy = underPolicyHeading(l.join(" "), above.join(" ")) || underPolicyHeading(l.slice(1).join(" "), l[0]);
      policyFee ||= inPolicy;
      for (const [k, s] of l.entries()) {
        if (isChargeSentence(s, k ? l[k - 1] : above[above.length - 1], inPolicy)) return s.slice(0, 200);
        // "Non-refundable booking. $95 per person.": the amount explains the sentence before it.
        const pair = k && /\bnon-? ?refundable(?: \w+)?\.$/i.test(l[k - 1]) && /^\S{0,3}[$€£\d]/.test(s) ? `${l[k - 1]} ${s}` : null;
        if (pair && isChargeSentence(pair)) return pair.slice(0, 200);
      }
    }
    if (!document.querySelector(SEL_CARD)) return null;
    const all = lines.flat().map((s) => plain(s).replace(RE_FREE_CANCEL, " ~ "));
    if (all.some((s) => NOT_CHARGED.test(s) || RE_PAY_LATER.test(s))) return null;
    const holds = all.filter(isFeeHold);
    const saysWhenCharged = holds.some((s) => RE_WHEN_CHARGED.test(s));
    const amount = lines.flatMap((l, i) => l.filter((s, k) => {
      const t = plain(s);
      if (RE_ON_SITE.test(t)) return false;
      const before = plain((k ? l[k - 1] : i && lines[i - 1][lines[i - 1].length - 1]) || "");
      if (!new RegExp(PRICE).test(t.replace(RE_MIN_SPEND, " ~ ").replace(RE_NOT_THE_PRICE, " ~ ").replace(RE_EXTRA_PRICE, " ~ ")) || /\band (?:under|over)\b/.test(t)) return false;
      if (!holds.length && !policyFee) return !isLateCancel(t, before);
      // "Price: $190" isn't explained by "Cancellation fee may apply" elsewhere; a menu's price is.
      return !saysWhenCharged && RE_CHECKOUT_PRICE.test(t) && !isHold(t) && !(k && isFeeHold(plain(l[k - 1])));
    }))[0];
    return amount ? `card form with an unexplained amount: ${amount}`.slice(0, 200) : null;
  }

  // OpenTable often moves between booking steps without a full page load (client-side routing), so
  // the script isn't re-run. Wait for the path to change, then route as if it were a new page. (If it
  // *is* a full page load, this context dies and the fresh script routes instead.)
  //
  // Stop (and maybe Start) during any await in these booking steps drops or replaces `bot.pending`: a step
  // whose pending booking is gone must not click, report or route any more.
  async function followNavigation(bot, p, fromPath, failMessage) {
    const moved = await TW.waitFor(() => location.pathname !== fromPath || findCompleteButton(), 15000);
    if (!moved) return bot.pending === p ? bot.failed(failMessage) : undefined;
    await TW.sleep(1000);  // let the new view render
    if (bot.pending !== p) return;
    // The booking form can appear without the URL changing; go straight to it.
    if (bot.pending && !bot.pending.clicked && findCompleteButton()) return completeBooking(bot);
    return bot.route();
  }

  async function completeBooking(bot) {
    const p = bot.pending;
    bot.ui(`booking page ${p.target} ${p.slot}...`, "#ffd700");
    const button = await TW.waitFor(findCompleteButton, BUTTON_WAIT_MS);
    if (bot.pending !== p) return;
    const agreed = button ? await agreeToRequiredBoxes(bot, p) : [];
    if (bot.pending !== p) return;
    p.terms = restaurantTerms(); bot.save();
    const partySize = bot.check && bot.check.party_size;
    const charge = chargeNotice(partySize, p.restaurants);
    await bot.event({
      type: "booking_page", target: p.target, slot: p.slot, href: p.href, title: document.title,
      button: !!button, button_text: button ? button.innerText.trim() : null,
      button_disabled: button ? !!button.disabled : null, needs_card: !!document.querySelector(SEL_CARD),
      agreed, terms: p.terms, charge,
    });
    if (bot.pending !== p) return;
    if (!button) {
      const broken = bot.brokenPage(true);
      if (broken) return bot.handleBroken(broken);
      return bot.failed("booking form didn't load / Complete button missing (slot taken?)");
    }
    const stuck = agreed.filter((a) => !a.checked);
    if (stuck.length) return bot.failed(`couldn't tick required checkbox: "${stuck[0].label}"`);

    // Never complete a booking for a different restaurant than the one we were watching.
    if (!bookingPageMatches(p.restaurants)) {
      const heads = [...document.querySelectorAll("h1, h2, h3")].map((h) => h.innerText.trim()).filter(Boolean);
      await bot.event({ type: "warn", target: p.target, slot: p.slot,
                        message: `WRONG RESTAURANT? booking page headings ${JSON.stringify(heads.slice(0, 5))} ` +
                                 `don't match ${JSON.stringify(p.restaurants)} - not booking, skipping` });
      return bot.skip();
    }
    // Nor for another day or time.
    const other = otherSlotInUrl(p.slot);
    if (other) {
      await bot.event({ type: "warn", target: p.target, slot: p.slot,
                        message: `WRONG DAY OR TIME? booking form is for ${other}, not ${p.slot} - not booking, skipping` });
      return bot.skip();
    }
    // Never press Complete on a form that charges now; hand the link back (book mode only: a rehearsal
    // still completes, and the log shows the notice). Read again: a total can render late.
    const refuse = (notice) => bot.failed(`this booking may charge you now (${JSON.stringify(notice)}) - ` +
                                          "not booked automatically, finish by hand if you want it");
    const notice = chargeNotice(partySize, p.restaurants) || charge;
    if (notice && bot.mode === "book") return refuse(notice);
    if (bot.mode === "rehearse") return bot.rehearsed();

    if (!bot.active) return;  // stopped (or moved to another tab) while the form loaded
    // Stored before clicking (never click Complete twice for one slot); false if stopped meanwhile.
    p.notes = confirmedLines();
    p.refusals = refusals(p);  // such as a note "We cannot book a reservation for over 8 guests"
    if (!(await bot.confirming())) return;
    // The total can also render while the click is being recorded: nothing is awaited between this look and the click.
    const late = chargeNotice(partySize, p.restaurants);
    if (late) {
      await bot.unconfirm();
      return bot.pending === p ? refuse(late) : undefined;
    }
    const formPath = location.pathname;
    button.click();
    // Success shows a confirmation (full page load -> routeBooking, or in-page -> detected here).
    // Report it right away: the page may move on, and the confirmation with it.
    const result = await waitConfirmed(bot, p, CONFIRM_WAIT_MS, () => location.pathname !== formPath);
    if (result === "confirmed") return bot.booked(location.href);
    if (result === "stopped") return readResult(bot, p);
    return bot.failed("clicked Complete but still on form - needs card/checkbox/login?");
  }

  // Some restaurants show "Available seating options: Standard [Select] / Bar [Select]" between the
  // slot and the booking form. Pick the first option the target accepts.
  async function chooseSeating(bot) {
    const p = bot.pending;
    bot.ui(`choosing seating for ${p.target} ${p.slot}...`, "#ffd700");
    const findOptions = () => {
      const opts = [];
      for (const b of document.querySelectorAll("button, a, [role='button']")) {
        if (!/^\s*select\s*$/i.test(b.innerText || "") || TW.isDisabled(b)) continue;
        // walk up until the row has a label besides the button itself
        let row = b.parentElement;
        while (row && row !== document.body &&
               !(row.innerText || "").replace(b.innerText, "").trim()) row = row.parentElement;
        const label = (row ? row.innerText.replace(b.innerText, "") : "").trim().split("\n")[0].trim();
        if (label) opts.push({ label, button: b });
      }
      return opts.length ? opts : null;
    };
    const opts = (await TW.waitFor(findOptions, BUTTON_WAIT_MS)) || [];
    if (bot.pending !== p) return;
    const wanted = (bot.check && bot.check.seating) || ["standard"];
    let pick = null;
    for (const w of wanted) {
      pick = w === "any" ? opts[0] : opts.find((o) => o.label.toLowerCase().includes(w));
      if (pick) break;
    }
    await bot.event({ type: "seating", target: p.target, slot: p.slot, options: opts.map((o) => o.label),
                      wanted, picked: pick ? pick.label : null });
    if (!pick) {
      return bot.failed(opts.length ? `no acceptable seating (offered: ${opts.map((o) => o.label).join(", ")})`
                                    : "seating page had no Select buttons");
    }
    p.seated = true;
    await bot.save();
    if (bot.pending !== p) return;
    pick.button.click();
    return followNavigation(bot, p, location.pathname, "selected seating but no booking form opened");
  }

  async function notConfirmed(bot, p) {
    return bot.failed(onLoginPage() || p.signIn ? "OpenTable asked you to sign in / verify before booking - sign in again in the " +
                                      "bot tab (it was NOT booked unless you get a confirmation email)"
                                    : `unclear result (landed on ${location.pathname}) - check your reservations`);
  }

  // ---------------------------------------------------------------- adapter
  TW.register({
    name: "opentable",
    label: "OpenTable",
    home: "https://www.opentable.com",
    matches: (loc) => /^(?:[a-z0-9-]+\.)*opentable\.(?:com|ca|co\.uk|com\.au|ie|de|nl|es|it|jp|com\.mx|hk|sg|ae)$/.test(loc.hostname) || loc.hostname === "cdn.otstatic.com",
    isBusyPage: (loc) => loc.hostname === "cdn.otstatic.com",

    readSlots(check) {
      const boxes = slotBoxes();
      const own = boxes.find((b) => b.own);
      const slots = own ? slotsIn(own.el, check.date) : [];
      return { found: !!own, slots, boxes: boxes.map((b) => b.why),
               // nothing readable (and not a fully booked day): send the markup so the selectors can be
               // fixed from the logs; the server alerts when this keeps happening
               html: own && !slots.length && !fullyBooked(own.el, check.date)
                 ? own.el.outerHTML.slice(0, 3000) : undefined };
    },
    signedOut: () => !!signInButton(),
    restaurantNames,

    async openSlot(slot, bot) {
      if (slot.href) return bot.go(slot.href);
      // A button rather than a link: click it and expect OpenTable to navigate to the booking page.
      const p = bot.pending;
      await bot.save();
      if (bot.pending !== p) return;
      const from = location.pathname;
      slot.el.click();
      return followNavigation(bot, p, from, `clicked the ${slot.when.slice(11)} slot but no booking page opened`);
    },

    routeBooking(bot) {
      const p = bot.pending;
      const path = location.pathname;
      // A page that loaded with the confirmation needs no second look: nothing of the form is left on it.
      if (p.clicked && path !== FORM_PATH) return confirmed(bot, p) ? bot.booked(location.href) : readResult(bot, p);
      if (path === FORM_PATH) {  // never click Complete twice for one slot
        return p.clicked ? bot.failed("still on booking form after submitting") : completeBooking(bot);
      }
      if (path === SEATING_PATH) {
        return p.seated ? bot.failed("back on seating options after choosing one") : chooseSeating(bot);
      }
      if (onLoginPage()) return bot.signIn();
      return bot.failed(`unexpected redirect to ${path}`);
    },
  });
})();
