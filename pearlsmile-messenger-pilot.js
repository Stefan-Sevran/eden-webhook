const { randomUUID } = require("node:crypto");

const cebuClock = new Intl.DateTimeFormat("en-PH", {
  timeZone: "Asia/Manila", weekday: "long", month: "long", day: "numeric",
  hour: "numeric", minute: "2-digit"
});
const cebuDate = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Manila", dateStyle: "short" });
const cebuTime = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Manila", hourCycle: "h23", hour: "2-digit", minute: "2-digit"
});
const confirmation = /^(?:(?:yes|yeah|yeh|yep|yup|yes po|oo(?: po)?)(?:[, ]+(?:please|book it|confirm|please do|thank you(?: po)?|thanks(?: po)?|sure))?|confirm(?: booking)?|please do|book it|go ahead|sounds good|(?:ok(?:ay)?[, ]+)?let['’]?s (?:go|do it)|(?:that )?works for me)[.!\s]*$/i;
const decline = /^(?:no(?:,? thanks)?|cancel|start over|not now)[.!\s]*$/i;
const showTimes = /\b(?:available|availability|(?:show|list)\b.*\b(?:times|slots|options)|what (?:times|slots|days))\b/i;
const clinicQuestion = /\b(?:how much|what(?:’s|'s| is| are)|where|address|opening hours|office hours|what time do you (?:open|close)|cost|price|fees?|insurance|parking|pain|hurt|nervous|scared|afraid|treatment|symptoms?|swelling|bleeding|infection|emergency|staff|human|receptionist|talk to|speak to|extraction|cleaning|implants?|whitening|root canal|fillings?|checkup|braces)\b/i;
const needsStaff = /\b(?:swelling|bleeding|infection|emergency|severe pain|talk to|speak to)\b/i;
const schedulingQuestion = /\b(?:what (?:times|slots|days)|what(?:’s|'s| is) available)\b/i;
const label = start => cebuClock.format(new Date(start));

function draft(reply, state = {}) {
  return { intent: "answer", reply, calendarPilot: state };
}

function requestConfirmation(start, { durationMinutes = 30, service = "Initial consultation", source }) {
  return draft(`I can do ${label(start)}, Philippine time. Shall I book your ${durationMinutes}-minute test appointment for ${service}? Reply Yes to book.`,
    { pending: start, requestId: randomUUID(), durationMinutes, service, source });
}

function createPearlSmileMessengerPilot({ pageId, target, calendar }) {
  function matches(page, route) {
    return Boolean(calendar?.enabled && pageId && page === pageId &&
      route.account_id === target.accountId && route.location_id === target.locationId);
  }

  async function respond({ text, preference, previous, previousSent, receptionist }) {
    if (/^start a new test booking[.!\s]*$/i.test(text)) {
      return draft("What day and time works for you? If you’re flexible, reply “Show available times.”");
    }
    const { pending, requestId, confirmed, offers = [], retry, durationMinutes, service, source, offeredDate, lastOffer } = previous || {};
    const consent = confirmation.test(text);
    const guidance = receptionist && !consent && (needsStaff.test(text) || (!schedulingQuestion.test(text) && clinicQuestion.test(text)));
    if (guidance) {
      const answer = await receptionist();
      return { ...answer, calendarPilot: { ...previous, awaitingConsent: false } };
    }
    if (confirmed) {
      const { date, time, invalid } = preference;
      if (/\b(?:move|reschedule|change|cancel|switch|instead)\b/i.test(text)) {
        return draft(`Your appointment is still booked for ${label(confirmed)}, Philippine time. Ask the clinic team to change it.`, { confirmed });
      }
      if (!invalid && date && time && /\b(?:book|schedule|reserve)\b/i.test(text) &&
          (date !== cebuDate.format(new Date(confirmed)) || time !== cebuTime.format(new Date(confirmed)))) {
        return alternatives({ date, time });
      }
      return draft(`Your test consultation is confirmed for ${label(confirmed)}, Philippine time.`, { confirmed });
    }
    if (pending && (retry || consent)) {
      if (!consent || !previousSent || previous.awaitingConsent === false) {
        return draft(`Would you like me to book ${label(pending)}, Philippine time? Reply Yes to confirm.`,
          { ...previous, awaitingConsent: true });
      }
      try {
        const expected = durationMinutes && service ? { durationMinutes, service, ...(source && { source }) } : undefined;
        const result = await calendar.book(pending, requestId, "facebook_messenger", expected);
        if (result.status !== "CONFIRMED" || result.start !== pending) throw Error("Unconfirmed reservation");
        const bookedMinutes = Math.round((Date.parse(result.end) - Date.parse(pending)) / 60000) || durationMinutes || 30;
        return draft(`Confirmed! Your ${bookedMinutes}-minute test appointment for ${result.service || service || "Initial consultation"} is on ${label(pending)}, Philippine time.`,
          { confirmed: pending });
      } catch (error) {
        if (error.status !== 409) {
          return draft("I couldn’t confirm that reservation yet. Reply Yes to retry the same time.",
            { pending, requestId, durationMinutes, service, source, retry: true });
        }
        return alternatives({ date: cebuDate.format(new Date(pending)), unavailable: true });
      }
    }
    if (decline.test(text)) return draft("Of course. No appointment has been requested. Message me when you’d like to check times.");
    if (previousSent && /^(?:show )?more(?: times| options)?[.!\s]*$/i.test(text)) {
      return alternatives({ date: offeredDate, after: lastOffer });
    }
    const { date, time, invalid } = preference;
    if (invalid) return draft("Which single date works for you? You can send the date and time together.", previous);
    const option = /^(?:(?:i(?:'ll|’ll| will) (?:take|choose) (?:the )?)|(?:option ))?(first|second|one|two|1|2)(?: option)?[.!\s]*$/i.exec(text)?.[1]?.toLowerCase();
    if (option && offers.length && previousSent) {
      const start = offers[/^(first|one|1)$/.test(option) ? 0 : 1];
      if (start) return requestConfirmation(start, previous);
      return draft("Only the first option was offered. Would you like that time? Reply ‘first’ to choose it.", previous);
    }
    if (!date && time && offers.length && previousSent) {
      const matching = offers.filter(start => cebuTime.format(new Date(start)) === time);
      if (matching.length === 1) return requestConfirmation(matching[0], previous);
      if (matching.length > 1) return draft("That time is available on more than one day. Which date works for you?", previous);
    }
    if (!date && time && offeredDate && previousSent && !pending) {
      return alternatives({ date: offeredDate, time });
    }
    if (!date && !showTimes.test(text)) {
      if (pending) {
        return draft(`Would you like me to book ${label(pending)}, Philippine time? Reply Yes to confirm, or tell me another day and time.`,
          { ...previous, awaitingConsent: true });
      }
      return draft(time
        ? "What day would you like me to check for that time?"
        : "What day and time works for you? If you’re flexible, reply “Show available times.”", previous);
    }
    return alternatives({ date, time });
  }

  async function alternatives({ date, time, unavailable = false, after }) {
    try {
      const requestedTime = Boolean(date && time);
      let availability = await calendar.availability(date);
      if (date && time && !unavailable) {
        const start = availability.slots.find(slot => cebuTime.format(new Date(slot)) === time);
        if (start) return requestConfirmation(start, availability);
      }
      if (!availability.slots.length && date && !after) {
        availability = await calendar.availability();
        date = undefined;
      }
      const { slots, durationMinutes, service, source } = availability;
      const remaining = after ? slots.filter(start => start > after) : slots;
      const offers = remaining.slice(0, 2);
      const intro = unavailable || requestedTime ? "That time isn’t available." : "";
      if (!offers.length && after) return draft("There are no more times in this list. Which other day works for you?");
      if (!offers.length) return draft(`${intro ? intro + " " : ""}I couldn’t find an open test consultation in the coming week.`);
      const options = offers.map((start, i) => `${i + 1}. ${label(start)}`).join("\n");
      const more = remaining.length > offers.length ? ' Reply “Show more times” for later options.' : "";
      return draft(`${intro ? intro + " " : ""}Here are the available times in Philippine time:\n${options}\nWhich works for you? You can reply with the option number.${more}`,
        { offers, offeredDate: date, lastOffer: offers.at(-1), durationMinutes, service, source });
    } catch {
      return draft("I can’t check the test calendar right now. Please try again shortly.");
    }
  }

  return { matches, respond };
}

module.exports = { createPearlSmileMessengerPilot };
