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
  const turns = new Map();
  const replies = [];
  const received = Date.now();
  let sequence = 0;
  let failed = false;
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
      reservations.set(caseKey, { kind: "booking.requested", event_key: caseKey, details,
        staffAction: { action: "booked" }, slot: primary });
      return { status: "booked", starts_at: simulatedStart(primary, timezone), timezone,
        reference: caseKey.slice(0, 12), version: received };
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
  async function send(text, turnId = ++sequence) {
    await processor.processPayload({ object: "page", entry: [{ id: pageId, messaging: [{
      timestamp: received + turnId, sender: { id: senderId }, message: { mid: "test-" + turnId, text }
    }] }] });
    const turn = [...turns.values()].find(item => Date.parse(item.received_at) === received + turnId);
    return { draft: turn?.draft, reply: replies.at(-1), replyCount: replies.length,
      turnId, sent: turn?.state === "sent" };
  }
  return run({ send, outcomes, reservations, failed: () => failed, received });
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
          run: async ({ send, outcomes, reservations, failed, received }) => {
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
            return { label, passed: Boolean(consent.sent && replay.replyCount === consent.replyCount &&
              !failed() && !unexpected && records.length === 1 &&
              records[0].kind === "booking.requested" && records[0].details.patientName === testName &&
              records[0].details.requestedTime === review.draft.requestedTime &&
              records[0].details.service?.toLowerCase() === service.toLowerCase()), reply: consent.reply };
          }
        }))
      ]);
      if (!scenarios.length) results.push({ label: "Identify a service from the approved Clinic Facts", passed: false });
      return { checks: results };
    } finally {
      running.delete(locationId);
    }
  };
}

module.exports = { createMessengerOnboardingCheck };
