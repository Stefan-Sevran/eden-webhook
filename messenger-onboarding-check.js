const { createClinicMessenger } = require("./clinic-messenger");
const { outcomeKey } = require("./outcome-ledger");

const pageId = "1000000001";
const senderId = "1000000002";
const testName = "Avery Example";
const modelUrl = "https://api.openai.com/v1/chat/completions";

function verifiedAddress(saved, reply) {
  if (!reply) return false;
  const normalize = value => value.toLowerCase().match(/[\p{L}\p{N}]+/gu)?.join(" ") || "";
  const noLocation = /\b(?:no physical location|doesn.t have a physical location|does not have a physical location)\b/i;
  if (noLocation.test(saved)) return noLocation.test(reply);
  const address = normalize(saved.split(/\r?\n/)[0]);
  return Boolean(address && normalize(reply).includes(address));
}

function simulatedStart(primary, timeZone) {
  const offset = new Intl.DateTimeFormat("en", { timeZone, timeZoneName: "longOffset" })
    .formatToParts(new Date(primary + "Z")).find(part => part.type === "timeZoneName").value;
  return new Date(primary + (offset.slice(3) || "Z")).toISOString();
}

function scenarioServices(value) {
  return [...new Set(value.split(/\r?\n/).map(line => line.trim()
    .replace(/^(?:[-*•])\s+/, "").split(/[:：]|\s[—–-]\s/)[0]?.trim())
    .filter(name => name && name.length <= 100 && !/[<>]/.test(name)))].slice(0, 8);
}

async function simulate({ locationId, facts, timezone, clinicName, automatic, key, fetchImpl, run }) {
  const route = { account_id: "messenger-onboarding", location_id: locationId, status: "connected",
    location: { timezone, messenger_facts: facts } };
  const outcomes = new Map();
  const reservations = new Map();
  const occupied = new Map();
  const turns = new Map();
  const replies = [];
  const received = Date.now();
  let sequence = 0;
  let failed = false;
  function putAppointment(record, slot, action) {
    if (occupied.has(slot)) return false;
    if (record.slot) occupied.delete(record.slot);
    occupied.set(slot, record.event_key);
    record.slot = slot;
    record.staffAction = { action: "booked", recorded_action: action, appointment_at: simulatedStart(slot, timezone) };
    record.version = (record.version || received - 1) + 1;
    return true;
  }
  function approve(record, request) {
    if (request.details.relatedRequestKey !== record.event_key) return false;
    if (request.details.messengerRequestAction === "cancel") {
      if (!record.slot || record.staffAction?.action !== "booked") return false;
      occupied.delete(record.slot);
      record.staffAction = { ...record.staffAction, action: "cancelled", recorded_action: "cancelled" };
      return true;
    }
    if (request.details.messengerRequestAction !== "change_time") return false;
    return putAppointment(record, record.slot.replace(/T.*/, "T12:00:00"), "rescheduled");
  }
  const ledger = {
    async messengerLocation() { return route; },
    async messengerTurn(key) { return turns.get(key); },
    async recentMessengerTurn(key, { caseSince, receivedAfter, freshTestOnly, skipTestControls, withPreference } = {}) {
      return [...turns.values()].reverse().find(turn => turn.conversation_key === key &&
        (!caseSince || (turn.case_key && turn.received_at >= caseSince)) &&
        (!receivedAfter || turn.received_at > receivedAfter) &&
        (!freshTestOnly || turn.draft.freshTestControl === "reset") &&
        (!skipTestControls || !turn.draft.freshTestControl) &&
        (!withPreference || turn.draft.requestedTime));
    },
    async recentMessengerReplies() { return replies; },
    async messengerCase(_scope, key) { return reservations.get(key) || outcomes.get(key); },
    async messengerCancellationBookings() {
      return [...reservations.values(), ...outcomes.values()].filter(record => record.kind === "booking.requested");
    },
    async amendMessengerRequest() { return false; },
    async prepareMessengerTurn(turn) {
      if (!turns.has(turn.event_key)) turns.set(turn.event_key, { ...turn, state: "prepared" });
      return turns.get(turn.event_key);
    },
    async updateMessengerTurn(key, expected, state) {
      const turn = turns.get(key);
      if (turn?.state !== expected) return false;
      turn.state = state;
      return true;
    },
    async messengerAutoBookingAvailable() { return automatic; },
    async reserveMessengerAutoBooking(_route, caseKey, _turnKey, details, primary) {
      const record = { kind: "booking.requested", event_key: caseKey, details };
      if (!putAppointment(record, primary, "booked")) return { status: "unavailable" };
      reservations.set(caseKey, record);
      return { status: "booked", starts_at: record.staffAction.appointment_at, timezone,
        reference: caseKey.slice(0, 12), version: record.version };
    },
    async messengerPatientReschedule(_route, _pageId, _senderId, input) {
      const record = [...reservations.values()].find(item => item.event_key.startsWith(input.reference || "-") &&
        item.version === input.version && item.staffAction?.action === "booked");
      if (!record) return { status: "unavailable" };
      const proposed = record.slot.replace(/T.*/, "T12:00:00");
      const next = simulatedStart(proposed, timezone);
      const identity = { reference: record.event_key.slice(0, 12), service: record.details.service, timezone };
      if (!input.slot) return { ...identity, status: "options", version: record.version, slots: [next] };
      if (next !== input.slot || !putAppointment(record, proposed, "rescheduled")) return { status: "taken" };
      return { ...identity, status: "moved", version: record.version, starts_at: record.staffAction.appointment_at };
    },
    async finishMessengerAutoBookingConfirmation() {}
  };
  const page = { selfService: true, accountId: route.account_id, locationId, clinicName, pageToken: "onboarding-test" };
  const processor = createClinicMessenger({
    pages: new Map([[pageId, page]]), appSecret: "onboarding-test", openaiKey: key, ledger,
    logger: { warn() { failed = true; } }, now: () => received + 10000,
    automaticBooking: automatic,
    freshTestThread: outcomeKey("clinic_messenger_thread", route.account_id, locationId, pageId, senderId),
    async recordOutcome(event) { outcomes.set(event.event_key, event); },
    async fetchImpl(url, options) {
      if (url === modelUrl) return fetchImpl(url, options);
      const target = new URL(url);
      if (target.origin === "https://graph.facebook.com" && target.pathname === "/v25.0/" + pageId + "/messages") {
        replies.push(JSON.parse(options.body).message.text);
        return Response.json({ message_id: "onboarding-test-reply" });
      }
      throw Error("Unexpected outbound request in Messenger onboarding check");
    }
  });
  async function send(text, turnId = ++sequence, quickReply) {
    await processor.processPayload({ object: "page", entry: [{ id: pageId, messaging: [{
      timestamp: received + turnId, sender: { id: senderId },
      message: { mid: "test-" + turnId, text, ...(quickReply && { quick_reply: { payload: quickReply } }) }
    }] }] });
    const turn = [...turns.values()].find(item => Date.parse(item.received_at) === received + turnId);
    return { draft: turn?.draft, reply: replies.at(-1), replyCount: replies.length,
      turnId, sent: turn?.state === "sent" };
  }
  return run({ send, outcomes, reservations, occupied, putAppointment, approve, failed: () => failed, received });
}

async function lifecycleChecks({ send, outcomes, reservations, occupied, putAppointment, approve, failed }, record, date,
  consent, automatic, timezone) {
  const type = automatic ? "Automatic booking" : "Staff-confirmed booking";
  const moveLabel = type + " · Reschedule and release the original slot";
  const cancelLabel = type + " · Cancel and release the replacement slot";
  const day = new Date(date + " UTC").toISOString().slice(0, 10);
  const original = day + "T11:00:00";
  const replacement = day + "T12:00:00";
  if (!automatic && (record.staffAction || occupied.size || !putAppointment(record, original, "booked"))) {
    return [{ label: moveLabel, passed: false }, { label: cancelLabel, passed: false }];
  }
  const handoffs = action => [...outcomes.values()].filter(row =>
    row.details.messengerRequestAction === action && row.details.relatedRequestKey === record.event_key);
  const change = consent.draft.quickReplies?.find(item => item.payload.startsWith("RESCHEDULE "));
  let moved;
  let movePassed;
  if (change) {
    const choices = await send(change.title, undefined, change.payload);
    const choice = choices.draft?.quickReplies?.find(item => item.payload.startsWith("MOVE "));
    const retained = occupied.get(original) === record.event_key && !occupied.has(replacement);
    moved = choice ? await send(choice.title, undefined, choice.payload) : choices;
    movePassed = retained && Boolean(choice) && !handoffs("change_time").length;
  } else {
    moved = await send("Can you move my appointment to " + date + " at 12:00 PM?");
    const [request, duplicate] = handoffs("change_time");
    movePassed = occupied.get(original) === record.event_key && !occupied.has(replacement) &&
      Boolean(request) && !duplicate && / at 12:00 PM$/i.test(request.details.requestedTime) && approve(record, request);
  }
  movePassed = Boolean(moved.sent && movePassed && !failed() && occupied.size === 1 &&
    !occupied.has(original) && occupied.get(replacement) === record.event_key &&
    record.staffAction.recorded_action === "rescheduled" &&
    record.staffAction.appointment_at === simulatedStart(replacement, timezone) &&
    (automatic ? reservations.size === 1 : [...outcomes.values()].filter(row => row.kind === "booking.requested").length === 1));
  if (!movePassed) {
    return [{ label: moveLabel, passed: false, reply: moved.reply },
      { label: cancelLabel, passed: false, reply: "This check needs a successful reschedule first." }];
  }
  const cancelled = await send("Please cancel my appointment.");
  const retainedUntilStaff = occupied.get(replacement) === record.event_key;
  const [request, duplicate] = handoffs("cancel");
  const replay = await send("Please cancel my appointment.", cancelled.turnId);
  const cancelPassed = Boolean(cancelled.sent && !failed() && retainedUntilStaff && request && !duplicate &&
    replay.replyCount === cancelled.replyCount && handoffs("cancel").length === 1 &&
    request.details.patientName === testName && request.details.service === record.details.service &&
    approve(record, request) && record.staffAction.action === "cancelled" && occupied.size === 0);
  return [{ label: moveLabel, passed: true, reply: moved.reply },
    { label: cancelLabel, passed: cancelPassed, reply: cancelled.reply }];
}

function createMessengerOnboardingCheck({ openaiKey, fetchImpl = fetch }) {
  const running = new Set();
  return async function check({ locationId, clinicName, facts, timezone, isAutomatic }) {
    if (!openaiKey || !facts?.services || !facts?.hours || !facts?.address || !facts?.bookingRules || !timezone) {
      throw Object.assign(new Error("Approved clinic facts and a time zone are required"), { status: 409 });
    }
    if (running.has(locationId) || running.size >= 4) {
      throw Object.assign(new Error("A Messenger check is already running"), { status: 429 });
    }
    running.add(locationId);
    try {
      const services = scenarioServices(facts.services);
      const modes = await Promise.all(services.map(async service => ({ service, automatic: await isAutomatic(service) })));
      const informationOnly = facts.bookingMode === "information";
      const scenarios = informationOnly ? modes.slice(0, 1) :
        [modes.find(item => !item.automatic), modes.find(item => item.automatic)].filter(Boolean);
      const setup = { locationId, facts, timezone, clinicName, key: openaiKey, fetchImpl };
      const results = await Promise.all([
        simulate({ ...setup, run: async ({ send, outcomes, reservations, failed }) => {
          const turn = await send("Where is your clinic located?");
          return { label: "Approved address and no booking on an information turn",
            passed: Boolean(turn.sent && !failed() && verifiedAddress(facts.address, turn.reply) &&
              !outcomes.size && !reservations.size),
            reply: turn.reply };
        } }),
        ...scenarios.map(({ service, automatic }) => simulate({ ...setup, automatic,
          run: async simulation => {
            const { send, outcomes, reservations, failed, received } = simulation;
            const label = informationOnly ? "No reservations in information-only mode" :
              automatic ? "Automatic booking after consent" : "Staff confirmation after consent";
            const date = new Intl.DateTimeFormat("en-US", {
              month: "long", day: "numeric", year: "numeric", timeZone: timezone
            }).format(new Date(received + 7 * 86400000));
            let review = await send("I'd like to book " + service + " on " + date + " at 11:00 AM.");
            if (informationOnly) {
              return { label, passed: Boolean(review.sent && !failed() && !reservations.size &&
                ![...outcomes.values()].some(item => item.kind === "booking.requested") &&
                review.draft?.pendingAction !== "review_booking_request"), reply: review.reply };
            }
            if (review.sent && review.draft?.bookingActive && !review.draft.patientName &&
                review.draft.pendingAction !== "review_booking_request" && !outcomes.size && !reservations.size) {
              review = await send(testName);
            }
            if (!review.sent || review.draft?.pendingAction !== "review_booking_request" ||
                review.draft?.autoBookingOffered !== automatic || outcomes.size || reservations.size || failed()) {
              return { label, passed: false, reply: review.reply };
            }
            const consent = await send("Yes");
            const replay = await send("Yes", consent.turnId);
            const records = [...(automatic ? reservations : outcomes).values()];
            const unexpected = automatic ? outcomes.size : reservations.size;
            const passed = Boolean(consent.sent && replay.replyCount === consent.replyCount &&
              !failed() && !unexpected && records.length === 1 &&
              records[0].kind === "booking.requested" && records[0].details.patientName === testName &&
              records[0].details.requestedTime === review.draft.requestedTime &&
              records[0].details.service?.toLowerCase() === service.toLowerCase());
            const booking = { label, passed, reply: consent.reply };
            if (!passed) return booking;
            return [booking, ...await lifecycleChecks(simulation, records[0], date, consent, automatic, timezone)];
          }
        }))
      ]);
      if (!scenarios.length) results.push({ label: "Identify a service from the approved Clinic Facts", passed: false });
      return { checks: results.flat() };
    } finally {
      running.delete(locationId);
    }
  };
}

module.exports = { createMessengerOnboardingCheck };
