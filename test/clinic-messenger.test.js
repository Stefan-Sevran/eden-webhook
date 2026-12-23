const test = require("node:test");
const assert = require("node:assert/strict");
const { createHmac } = require("node:crypto");
const { createClinicMessenger, parseClinicPages } = require("../clinic-messenger");
const { outcomeKey } = require("../outcome-ledger");
const { createCommentPilot, parseCommentPilot } = require("../clinic-comment-pilot");
const { createPearlSmileMessengerPilot } = require("../pearlsmile-messenger-pilot");

const pageId = "1234567890", appId = "9876543210", sender = "5555512345";
const accountId = "9e939ec0-b740-448e-8a92-886548e922e2";
const locationId = "e2395766-3859-4c89-b452-6f3a7a9f9422";
const page = { accountId, locationId, pageToken: "page-key", clinicName: "Pearl Dental", facts: "Open 9–5." };
const timestamp = Date.parse("2026-11-06T10:00:00Z");
const clock = { now: timestamp + 1000 };

function payload(mid, text, at = timestamp, page = pageId) {
  return { object: "page", entry: [{ id: page, messaging: [{
    timestamp: at, sender: { id: sender }, message: { mid, ...(text ? { text } : { attachments: [{ type: "image" }] }) }
  }] }] };
}

function fixture(commentConfig, readSetupTest, modelDraft, calendarPilot) {
  const turns = new Map(), cases = new Map(), sends = [], modelInputs = [];
  const route = { account_id: accountId, location_id: locationId, status: "verifying", location: { alert_email: "clinic@example.test" } };
  let connected = true, staffAction, sendFails = false;
  const ledger = {
    async messengerLocation(id, config) {
      assert.equal(id, pageId); assert.equal(config.locationId, locationId);
      return connected ? route : null;
    },
    async activateMessengerConnection() { route.status = "connected"; },
    async messengerTurn(key) { return turns.get(key); },
    async recentMessengerTurn(key, { caseSince, withPreference, freshTestOnly, receivedAfter, skipTestControls } = {}) {
      return [...turns.values()].reverse().find(turn => turn.conversation_key === key &&
        (!caseSince || (turn.case_key && turn.received_at >= caseSince)) &&
        (!withPreference || turn.draft.requestedTime) &&
        (!freshTestOnly || turn.draft.freshTestControl === "reset") &&
        (!receivedAfter || turn.received_at > receivedAfter) &&
        (!skipTestControls || !turn.draft.freshTestControl));
    },
    async recentMessengerReplies(key, after, before) {
      return [...turns.values()].filter(turn => turn.conversation_key === key && turn.state === "sent" &&
        turn.received_at > after && turn.received_at < before && !turn.draft.freshTestControl)
        .reverse().map(turn => turn.draft.reply);
    },
    async messengerCase(route, key, candidatePage, candidateSender) {
      const event = cases.get(key);
      return event?.account_id === route.account_id && event.location_id === route.location_id &&
        event.details.pageId === candidatePage && event.details.senderId === candidateSender ? { ...event, staffAction } : null;
    },
    async messengerCancellationBookings(route, candidatePage, candidateSender) {
      return [...cases.values()].filter(event => event.kind === "booking.requested" &&
        event.account_id === route.account_id && event.location_id === route.location_id &&
        event.details.pageId === candidatePage && event.details.senderId === candidateSender);
    },
    async amendMessengerRequest(route, candidatePage, candidateSender, key, changeKey, draft) {
      const event = await this.messengerCase(route, key, candidatePage, candidateSender);
      if (!event || staffAction) return false;
      const changes = event.details.messengerAmendments ||= [];
      if (!changes.includes(changeKey)) {
        changes.push(changeKey);
        if (draft.requestAction === "change_time") event.details.requestedTime = draft.requestedTime;
        if (draft.requestAction === "change_service") event.details.service = draft.service;
        if (draft.requestAction === "add_backup") event.details.backupRequestedTime = draft.requestedTime;
      }
      return true;
    },
    async commentDraft(candidate, postId, code) {
      return [...cases.values()].some(event => event.kind === "comment.draft" &&
        event.account_id === candidate.account_id && event.location_id === candidate.location_id &&
        event.details.commentPilotPostId === postId && event.details.commentPilotCode === code);
    },
    async prepareMessengerTurn(turn) {
      const row = { ...turn, state: "prepared" };
      if (!turns.has(turn.event_key)) turns.set(turn.event_key, row);
      return turns.get(turn.event_key);
    },
    async updateMessengerTurn(key, expected, state, caseKey) {
      const row = turns.get(key);
      if (row.state !== expected) return false;
      turns.set(key, { ...row, state, case_key: caseKey || row.case_key,
        updated_at: new Date(clock.now).toISOString() });
      return true;
    }
  };
  async function recordOutcome(event) { if (!cases.has(event.event_key)) cases.set(event.event_key, event); }
  const commentPilot = commentConfig && createCommentPilot({ config: commentConfig, ledger, recordOutcome,
    getPage: id => id === pageId ? page : null, now: () => clock.now });
  const make = (options = {}) => createClinicMessenger({
    pages: new Map([[pageId, page]]), appId, appSecret: "app-secret", ledger, openaiKey: "ai-key", now: () => clock.now,
    logger: { warn() {} }, recordOutcome, commentPilot, readSetupTest,
    calendarPilots: new Map([[pageId, calendarPilot]]),
    async fetchImpl(url, options) {
      if (url.includes("api.openai.com")) {
        const body = JSON.parse(options.body);
        if (body.messages[0].content.startsWith("ECN safety screen.")) {
          const { message } = JSON.parse(body.messages.at(-1).content);
          return Response.json({choices:[{message:{content:JSON.stringify({emergency:/cannot get enough air/i.test(message)})}}]});
        }
        modelInputs.push(body);
        const input = JSON.parse(body.messages.at(-1).content);
        if (body.max_tokens !== 100) {
          assert.ok(body.messages[0].content.includes(route.location.messenger_facts ?
            JSON.stringify(route.location.messenger_facts) : "Open 9–5"));
        }
        const draft = modelDraft ? await modelDraft(input, body) : input.message === "Please book Saturday at 2 PM" ?
          { intent: "booking", reply: "Untrusted wording", service: input.priorService, requestedDay: "Saturday", requestedClock: "2 PM" } :
          { intent: "answer", reply: "We open at 9. What day works for you?", service: "Braces", requestedTime: "" };
        return draft instanceof Response ? draft : Response.json({ choices: [{ message: { content: JSON.stringify(draft) } }] });
      }
      assert.equal(options.headers.Authorization, "Bearer page-key");
      const request = new URL(url);
      assert.equal(request.searchParams.get("appsecret_proof"),
        createHmac("sha256", "app-secret").update("page-key").digest("hex"));
      assert.ok(!request.searchParams.has("access_token"));
      if (request.pathname.endsWith("/me")) return Response.json({ id: pageId });
      if (request.pathname.endsWith("/subscribed_apps")) return Response.json({ data: [{ id: appId, subscribed_fields: ["messages"] }] });
      assert.ok(request.pathname.endsWith(pageId + "/messages"));
      sends.push(JSON.parse(options.body));
      return sendFails instanceof Response ? sendFails.clone() : sendFails
        ? new Response(null, { status: 503 }) : Response.json({ message_id: "sent" });
    },
    ...options
  });
  return { make, turns, cases, sends, modelInputs, route, commentPilot, ledger,
    disconnect: () => { connected = false; }, touch: (action = { action: "claimed" }) => { staffAction = action; },
    failSend: (fail = true) => { sendFails = fail; } };
}

test("an account pause stops replies and reminder claims and can be resumed", async () => {
  const f = fixture();
  let paused = true;
  let reminderClaims = 0;
  f.ledger.claimMessengerDelivery = async () => { reminderClaims++; };
  const messenger = f.make({ messengerPaused: async (account, location) => {
    assert.ok(account === accountId || (account === null && location === locationId));
    return paused;
  } });
  await messenger.processPayload(payload("paused-inbound", "What time do you open?"));
  await messenger.deliverAppointment(locationId, new Date(timestamp).toISOString());
  assert.equal(f.turns.size, 0);
  assert.equal(f.cases.size, 0);
  assert.equal(f.modelInputs.length, 0);
  assert.equal(f.sends.length, 0);
  assert.equal(reminderClaims, 0);

  paused = false;
  await messenger.processPayload(payload("resumed-inbound", "What time do you open?"));
  await messenger.deliverAppointment(locationId, new Date(timestamp).toISOString());
  assert.equal(f.sends.length, 1);
  assert.equal(reminderClaims, 1);
  assert.equal(f.cases.size, 0);
});

test("pausing during a generated reply prevents delivery", async () => {
  let paused = false;
  const f = fixture(null, null, () => {
    paused = true;
    return { intent: "answer", reply: "We open at 9." };
  });
  const messenger = f.make({ messengerPaused: () => paused });
  await messenger.processPayload(payload("pause-during-draft", "What time do you open?"));
  assert.equal(f.modelInputs.length, 1);
  assert.equal(f.sends.length, 0);
  assert.equal(f.cases.size, 0);
  assert.equal([...f.turns.values()][0].state, "needs_review");
});

test("clinic Page config cannot replace Eden's Page or point to an invalid tenant", () => {
  assert.equal(parseClinicPages(undefined, pageId).size, 0);
  assert.throws(() => parseClinicPages(JSON.stringify({ [pageId]: page }), pageId));
  assert.throws(() => parseClinicPages(JSON.stringify({ [pageId]: { ...page, locationId: "other" } }), "999999"));
});

test("a Messenger calendar pilot offers alternatives to a busy slot and books only after consent", async () => {
  const open = ["2026-11-09T02:00:00.000Z", "2026-11-09T03:00:00.000Z"];
  const writes = [];
  const calendar = { enabled: true,
    async availability(date) { assert.equal(date, "2026-11-09"); return { slots: open }; },
    async book(start, requestId, channel) {
      writes.push({ start, requestId, channel });
      return { status: "CONFIRMED", start };
    } };
  const pilot = createPearlSmileMessengerPilot({ pageId, target: { accountId, locationId }, calendar });
  assert.equal(pilot.matches(pageId, { account_id: accountId, location_id: "other" }), false);
  const f = fixture(null, null, null, pilot);
  await f.make().processPayload(payload("calendar-start", "Start a new test booking"));
  assert.match(f.sends.at(-1).message.text, /What day and time works for you/);
  await f.make().processPayload(payload("calendar-offer", "Can I book Monday at 10:30 a.m.?"));
  assert.match(f.sends.at(-1).message.text, /time isn’t available[\s\S]*Philippine time[\s\S]*10:00[\s\S]*11:00/);
  await f.make().processPayload(payload("calendar-choose", "I’ll take the second"));
  assert.match(f.sends.at(-1).message.text, /11:00.*Philippine time.*Shall I book/);
  await f.make().processPayload(payload("calendar-ambiguous", "Thank you"));
  assert.match(f.sends.at(-1).message.text, /Would you like me to book.*11:00/);
  assert.deepEqual(writes, []);
  await f.make().processPayload(payload("calendar-confirm", "Yeh thank you"));
  await f.make().processPayload(payload("calendar-confirm", "Yeh thank you"));
  assert.equal(writes.length, 1);
  assert.equal(writes[0].start, open[1]);
  assert.equal(writes[0].channel, "facebook_messenger");
  assert.match(f.sends.at(-1).message.text, /^Confirmed!.*11:00.*Philippine time/);
  assert.equal(f.sends.length, 5);
  assert.equal(f.cases.size, 0);
  assert.equal(f.modelInputs.length, 0);
});

test("the calendar pilot answers clinic questions in context and confirms only after a fresh prompt", async () => {
  const start = "2026-11-09T03:00:00.000Z";
  let writes = 0;
  const calendar = {
    enabled: true,
    async availability(date) { assert.equal(date, "2026-11-09"); return { slots:[start] }; },
    async book() { writes++; return { status:"CONFIRMED", start }; }
  };
  const pilot = createPearlSmileMessengerPilot({ pageId, target:{ accountId, locationId }, calendar });
  const f = fixture(null, null, input => input.message === "Could I speak to a person?"
    ? { intent:"handoff", reply:"I’ll ask the clinic team to help." }
    : { intent:"answer", reply:"We’re at the Oak Street clinic." }, pilot);
  const messenger = f.make();
  await messenger.processPayload(payload("new-slot", "Can I book Monday at 11 AM?"));
  await messenger.processPayload(payload("ask-address", "Where are you located?"));
  assert.match(f.sends.at(-1).message.text, /Oak Street/);
  assert.ok(f.modelInputs.at(-1).messages.some(message => message.role === "assistant" && message.content.includes("Shall I book")));
  await messenger.processPayload(payload("ack-address", "Sounds good"));
  assert.equal(writes, 0);
  assert.match(f.sends.at(-1).message.text, /Would you like me to book/);
  await messenger.processPayload(payload("accept-slot", "Ok let's go"));
  await messenger.processPayload(payload("accept-slot", "Ok let's go"));
  assert.equal(writes, 1);
  assert.match(f.sends.at(-1).message.text, /Confirmed!/);
  await messenger.processPayload(payload("request-staff", "Could I speak to a person?"));
  assert.equal(f.cases.size, 1);
  const [handoff] = f.cases.values();
  assert.equal(handoff.details.demo, true);
  assert.equal(handoff.notify_to, null);
});

test("Messenger uses the confirmed facts and respects the clinic's appointment handling", async () => {
  const f = fixture();
  f.route.location.messenger_facts = { services: "Dental exam", hours: "10–4", bookingMode: "information",
    currency: "PHP", additionalDetails: "Exams start at 500. Confirm insurance with staff." };
  const messenger = f.make();
  await messenger.processPayload(payload("hours-confirmed", "What hours are you open?"));
  await messenger.processPayload(payload("no-booking", "Please book Saturday at 2 PM"));
  assert.match(f.modelInputs[0].messages[0].content, /Dental exam/);
  assert.match(f.modelInputs[0].messages[0].content, /"currency":"PHP"/);
  assert.match(f.modelInputs[0].messages[0].content, /Exams start at 500/);
  assert.doesNotMatch(f.modelInputs[0].messages[0].content, /Open 9–5/);
  assert.match(f.sends[1].message.text, /contact the clinic team to request an appointment/);
  assert.equal(f.cases.size, 0);
});

test("questions-only keeps mixed-language FAQs and staff replies separate from bookings", async () => {
  const f = fixture(null, null, () => ({ intent: "answer", reply: "What else can I help with?" }));
  f.route.status = "connected";
  f.route.location.timezone = "Asia/Manila";
  const facts = f.route.location.messenger_facts = { services: "Skin consultation: ₱800.",
    hours: "Daily 10 AM to 6 PM.", bookingMode: "requests", bookingRules: "Clinic phone: +1 202-555-0142." };
  const freshTestThread = outcomeKey("clinic_messenger_thread", accountId, locationId, pageId, sender);
  let reservations = 0;
  f.ledger.messengerAutoBookingAvailable = async () => true;
  f.ledger.reserveMessengerAutoBooking = async () => { reservations++; throw Error("Unexpected reservation"); };
  const messenger = f.make({ automaticBooking: true, freshTestThread,
    pages: new Map([[pageId, { ...page, selfService: true }]]) });
  const original = clock.now;
  let index = 0;
  const say = async message => {
    await messenger.processPayload(payload("information-only-" + index++, message, ++clock.now));
    return f.sends.at(-1).message.text;
  };
  try {
    clock.now = Date.parse("2026-12-21T04:00:00Z");
    assert.match(await say("Can I book a skin consultation on Tuesday, December 29 at 2 PM Manila time? My name is Avery Testperson."),
      /would you like me to book/i);
    facts.bookingMode = "information";
    assert.match(await say("Sige po."), /\+1 202-555-0142/);
    assert.match(await say("Hi, what time do you open on Fridays?"), /10 AM.*6 PM/i);
    assert.match(await say("Anong oras po kayo bukas?"), /10 AM.*6 PM/i);
    assert.match(await say("Pwede ko mag-book og skin consultation?"), /\+1 202-555-0142/);
    assert.match(await say("Can I book a skin consultation?"), /\+1 202-555-0142/);
    assert.equal(f.cases.size, 0);
    assert.equal(reservations, 0);
    const staff = "Could someone reply here in Messenger?";
    assert.match(await say(staff), /sent your message to reception/i);
    assert.match(await say(staff), /already has your message/i);
    assert.equal(f.cases.size, 1);
    assert.equal([...f.cases.values()][0].kind, "inquiry.followup_needed");
  } finally {
    clock.now = original;
  }
});

test("Isla separates Saturday opening hours from slot questions in English, Tagalog and Cebuano", async t => {
  const original = clock.now;
  for (const [language, hoursQuestion, slotQuestion, hoursReply, slotReply] of [
    ["English", "What time does the clinic open on Saturdays?", "Do you have a slot on Saturday at 11?",
      /Clinic hours: Monday to Saturday, 10:00 AM to 6:00 PM/, /What would you like to come in for/],
    ["Tagalog", "Anong oras po nagbubukas ang clinic tuwing Sabado?", "May slot po ba sa Sabado ng 11 AM?",
      /Oras ng clinic: Lunes hanggang Sabado, 10:00 AM hanggang 6:00 PM/, /Anong serbisyo/],
    ["Cebuano", "Unsang orasa mag-abli ang clinic sa Sabado?", "Naa bay slot sa Sabado sa alas onse sa buntag?",
      /Oras sa clinic: Lunes hangtod Sabado, 10:00 AM hangtod 6:00 PM/, /Unsang serbisyo/]
  ]) {
    await t.test(language, async () => {
      const f = fixture(null, null, () => ({ intent: "answer", bookingIntent: true, reply: "The clinic team confirms available times." }));
      f.route.status = "connected";
      f.route.location.timezone = "Asia/Manila";
      f.route.location.messenger_facts = { bookingMode: "request", services: "Skin consultation: ₱800.",
        hours: "Monday to Saturday, 10:00 AM to 6:00 PM Manila time. Closed Sunday." };
      let reservations = 0;
      f.ledger.messengerAutoBookingAvailable = async () => true;
      f.ledger.reserveMessengerAutoBooking = async () => { reservations++; throw Error("Unexpected reservation"); };
      const messenger = f.make({ automaticBooking: true, pages: new Map([[pageId, { ...page, selfService: true }]]) });
      try {
        clock.now = Date.parse("2026-12-21T04:00:00Z");
        await messenger.processPayload(payload("hours-saturday", hoursQuestion, ++clock.now));
        assert.match(f.sends.at(-1).message.text, hoursReply);
        await messenger.processPayload(payload("slot-saturday", slotQuestion, ++clock.now));
        assert.match(f.sends.at(-1).message.text, slotReply);
        assert.doesNotMatch(f.sends.at(-1).message.text, /10:00 AM/);
        const slotDraft = [...f.turns.values()].at(-1).draft;
        assert.match(slotDraft.requestedDay, /Saturday, December 26/);
        if (language === "English") {
          assert.equal(slotDraft.requestedClock, "");
          assert.equal(slotDraft.clockToConfirm, "11:00");
        } else {
          assert.match(slotDraft.requestedClock, /^11(?::00)? AM$/);
        }
        await messenger.processPayload(payload("slot-acknowledged", "k", ++clock.now));
        assert.equal(f.cases.size, 0);
        assert.equal(reservations, 0);
      } finally {
        clock.now = original;
      }
    });
  }
});

test("Isla carries a bare Saturday time through service selection and books only after explicit approval", async () => {
  const originalTime = clock.now;
  const f = fixture(null, null, () => ({ intent: "answer", replyLanguage: "en", reply: "What time works best that day?" }));
  f.route.status = "connected";
  f.route.location.timezone = "Asia/Manila";
  f.route.location.messenger_facts = { bookingMode: "requests", services: "Skin consultation: ₱800.",
    hours: "Monday to Saturday, 10:00 AM to 6:00 PM Manila time. Closed Sunday." };
  const reservations = [];
  f.ledger.messengerAutoBookingAvailable = async () => true;
  f.ledger.reserveMessengerAutoBooking = async (_route, key, _turn, details, primary) => {
    reservations.push({ details, primary });
    return { status: "booked", starts_at: "2026-12-26T03:00:00Z", timezone: "Asia/Manila",
      reference: key.slice(0, 12), version: clock.now };
  };
  f.ledger.finishMessengerAutoBookingConfirmation = async () => {};
  const freshTestThread = outcomeKey("clinic_messenger_thread", accountId, locationId, pageId, sender);
  const messenger = f.make({ automaticBooking: true, freshTestThread,
    pages: new Map([[pageId, { ...page, selfService: true }]]) });
  const say = async message => {
    const event = payload("saturday-time-" + ++clock.now, message, clock.now);
    await messenger.processPayload(event);
    return event;
  };
  const latestReply = () => f.sends.at(-1).message.text;
  const assertNoBooking = () => {
    assert.equal(reservations.length, 0);
    assert.equal(f.cases.size, 0);
  };
  try {
    clock.now = Date.parse("2026-12-21T04:00:00Z");
    await say("Do you have a slot on Saturday at 11?");
    assert.match(latestReply(), /what would you like to come in for/i);
    await say("Skin consultation");
    assert.match(latestReply(), /Saturday, December 26.*11:00 PM or 11:00 AM/i);
    await say("huh?");
    assert.match(latestReply(), /which time.*Saturday, December 26.*11:00 AM or 11:00 PM/i);
    assertNoBooking();
    await say("11 PM");
    assert.match(latestReply(), /(?:closed|outside).*11(?::00)? PM.*10:00 AM.*6:00 PM/i);
    assertNoBooking();
    await say("k");
    assertNoBooking();
    await say("11 AM");
    await say("Morgan Stagingtest");
    assert.match(latestReply(), /skin consultation.*Saturday, December 26.*11(?::00)? AM.*Morgan Stagingtest/i);
    assert.match(latestReply(), /book that time/i);
    assertNoBooking();
    for (const unclear of ["ko", "oook", "ok?", "huh?", "huuuh?"]) {
      await say(unclear);
      assert.match(latestReply(), /skin consultation.*Saturday, December 26.*11(?::00)? AM.*book that time/i, unclear);
      assertNoBooking();
    }
    const approval = await say("Yes, please.");
    await messenger.processPayload(approval);
    assert.equal(reservations.length, 1);
    assert.equal(reservations[0].primary, "2026-12-26T11:00:00");
    assert.equal(reservations[0].details.service, "Skin consultation");
    assert.equal(f.cases.size, 0);
    assert.match(latestReply(), /booked.*Saturday, December 26.*11:00 AM/i);
  } finally {
    clock.now = originalTime;
  }
});

test("a signed Messenger setup test becomes one sample only after Meta accepts the reply", async () => {
  const recognize = text => text === "EDEN SETUP TEST signed" ? "setup-one" : null;
  const f = fixture(null, recognize);
  f.route.location.messenger_facts = { hours: "10–4" };
  const messenger = f.make();
  await messenger.processPayload(payload("invalid-test", "EDEN SETUP TEST invalid"));
  assert.equal(f.sends.length, 0);
  await messenger.processPayload(payload("test-first", "EDEN SETUP TEST signed"));
  await f.make().processPayload(payload("test-resend", "EDEN SETUP TEST signed"));
  assert.equal(f.sends.length, 1);
  const reply = f.sends[0].message.text;
  const [instruction, link] = reply.split("\n\n");
  assert.equal(instruction, "Eden received your test message and replied successfully. Open your setup page below to see the result.");
  const setupUrl = new URL(link);
  assert.equal(setupUrl.origin + setupUrl.pathname, "https://clinicnet.live/clinic/");
  assert.deepEqual(Object.fromEntries(setupUrl.searchParams), { messengerTest: "setup-one", account: accountId, location: locationId });
  assert.doesNotMatch(reply, /EDEN SETUP TEST signed|page-key/);
  assert.equal(f.modelInputs.length, 0);
  assert.equal(f.route.status, "connected");
  assert.equal(f.cases.size, 1);
  const [sample] = f.cases.values();
  assert.equal(sample.details.demo, true);
  assert.equal(sample.details.messengerSetupTestId, "setup-one");
  assert.equal(sample.details.senderId, undefined);
  assert.equal(sample.notify_to, null);

  const failed = fixture(null, recognize);
  failed.route.location.messenger_facts = { hours: "10–4" };
  failed.failSend();
  await failed.make().processPayload(payload("test-failed", "EDEN SETUP TEST signed"));
  assert.equal(failed.cases.size, 0);
  assert.equal(failed.route.status, "verifying");
});

test("only a verified binding receives replies and a conversation creates one booking request", async () => {
  const f = fixture(), messenger = f.make();
  assert.equal(await messenger.verifyPage(pageId, page), true);
  await messenger.processPayload(payload("stale", "Hi", timestamp - 86400000));
  await messenger.processPayload(payload("foreign", "Hi", timestamp, "12349999"));
  assert.equal(f.sends.length, 0);
  await messenger.processPayload(payload("hello", "I want braces"));
  assert.equal(f.route.status, "verifying");
  const second = payload("booking", "Please book Saturday at 2 PM", timestamp + 500);
  await Promise.all([messenger.processPayload(second), messenger.processPayload(second)]);
  await f.make().processPayload(second);
  assert.equal(f.route.status, "connected");
  assert.equal(f.sends.length, 2);
  assert.equal(f.modelInputs.length, 2);
  assert.equal(f.sends[1].messaging_type, "RESPONSE");
  assert.match(f.sends[1].message.text, /The clinic team will confirm the appointment here/);
  assert.equal(f.cases.size, 1);
  const [request] = f.cases.values();
  assert.equal(request.channel, "facebook_messenger");
  assert.equal(request.kind, "booking.requested");
  assert.equal(request.account_id, accountId);
  assert.equal(request.location_id, locationId);
  assert.equal(request.details.requestedTime, "Saturday at 2 PM");
  assert.equal(request.details.service, "Braces");
  assert.equal(request.notify_to, "clinic@example.test");
  await messenger.processPayload(payload("while-open", "Any update?", timestamp + 800));
  assert.equal(f.sends.length, 3);
  assert.equal(f.cases.size, 1);
  f.disconnect();
  await messenger.processPayload(payload("unapproved", "Hi", timestamp + 900));
  assert.equal(f.sends.length, 3);
});

test("one connected post produces review-only drafts and tags a later Messenger booking", async () => {
  const postId = `${pageId}_1234567`;
  const config = parseCommentPilot(JSON.stringify({ pageId, postId }));
  assert.throws(() => parseCommentPilot(JSON.stringify({ pageId, postId: "987654321_1234567" })));
  const f = fixture(config), messenger = f.make();
  const comment = { item: "comment", verb: "add", post_id: postId, parent_id: "1234567",
    comment_id: "1234567_1234568", sender_id: sender, created_time: timestamp / 1000,
    message: "How much for braces? My number is 09000000000." };
  const changes = [
    comment, comment,
    { ...comment, comment_id: "1234567_1234569", from: { id: pageId } },
    { ...comment, comment_id: "1234567_1234570", parent_id: comment.comment_id },
    { ...comment, comment_id: "1234567_1234571", post_id: `${pageId}_1234569` },
    { ...comment, comment_id: "1234567_1234572", verb: "edited" }
  ].map(value => ({ field: "feed", value }));
  const feed = { object: "page", entry: [{ id: pageId, changes }] };
  await f.commentPilot.processPayload(feed);
  assert.equal(f.cases.size, 0);
  f.route.status = "connected";
  await Promise.all([f.commentPilot.processPayload(feed), f.commentPilot.processPayload(feed)]);
  assert.equal(f.cases.size, 1);
  assert.equal(f.sends.length, 0);
  const [review] = f.cases.values();
  assert.equal(review.status, "staff_review");
  assert.equal(review.location_id, locationId);
  assert.match(review.details.publicDraft, /pricing question/);
  assert.doesNotMatch(JSON.stringify(review), /09000000000|How much for braces/);
  const code = review.details.commentPilotCode;

  await messenger.processPayload(payload("unknown-tag", "EDEN-FFFFFFFFFF"));
  assert.equal(f.cases.size, 1);
  const tagged = payload("known-tag", `${code} I want braces`, timestamp + 100);
  await messenger.processPayload(tagged);
  await f.make().processPayload(tagged);
  assert.equal(f.cases.size, 2);
  const modelMessage = JSON.parse(f.modelInputs.at(-1).messages.at(-1).content);
  assert.equal(modelMessage.message, "I want braces");
  await messenger.processPayload(payload("booking", "Please book Saturday at 2 PM", timestamp + 200));
  const [draft, conversation, booking] = f.cases.values();
  assert.equal(draft.kind, "comment.draft");
  assert.equal(conversation.kind, "comment.messenger_started");
  assert.equal(booking.kind, "booking.requested");
  assert.equal(booking.details.commentPilotPostId, postId);
  assert.equal(booking.details.commentPilotCode, code);
  assert.equal(booking.details.requestedTime, "Saturday at 2 PM");
});

test("attachments hand off, and a rejected send is never retried after restart", async () => {
  const f = fixture(), messenger = f.make();
  await messenger.processPayload(payload("attachment", ""));
  assert.equal(f.modelInputs.length, 0);
  assert.equal([...f.cases.values()][0].kind, "inquiry.followup_needed");
  await messenger.processPayload(payload("pending", "Are you there?", timestamp + 100));
  assert.equal(f.sends.length, 2);
  f.failSend();
  const message = payload("failed", "Hi", timestamp + 500);
  await messenger.processPayload(message);
  await f.make().processPayload(message);
  assert.equal(f.sends.length, 3);
  assert.equal(f.cases.size, 1);
  assert.equal([...f.turns.values()].at(-1).state, "needs_review");
});

test("Page verification identifies the failing check without exposing Meta error text", async () => {
  const make = failAt => createClinicMessenger({
    pages: new Map(), appId, appSecret: "app-secret",
    async fetchImpl(url) {
      const identity = new URL(url).pathname.endsWith("/me");
      if (identity && failAt === "subscription") return Response.json({ id: pageId });
      return Response.json({ error: { code: 190, error_subcode: 463, message: "do not log this" } }, { status: 400 });
    }
  });
  await assert.rejects(make("identity").verifyPage(pageId, page), {
    message: "Page token identity check: Meta request failed: HTTP 400, code 190, subcode 463"
  });
  await assert.rejects(make("subscription").verifyPage(pageId, page), {
    message: "Page webhook subscription check: Meta request failed: HTTP 400, code 190, subcode 463"
  });
});

test("Page verification logs only a fixed hint for a rejected app secret proof", async () => {
  const messenger = createClinicMessenger({
    pages: new Map(), appId, appSecret: "app-secret",
    async fetchImpl() {
      return Response.json({ error: {
        code: 100, message: "Invalid appsecret_proof provided in the API argument: do not log this"
      } }, { status: 400 });
    }
  });
  await assert.rejects(messenger.verifyPage(pageId, page), {
    message: "Page token identity check: Meta request failed: HTTP 400, code 100, subcode none, app secret proof rejected"
  });
});

test("Messenger recovers the visitor’s original date and time when the model invents a year", async () => {
  const f = fixture(null, null, () => ({
    intent: "booking", reply: "Untrusted wording", service: "Dental cleaning", requestedTime: "2023-11-19T15:15:00"
  }));
  f.route.location.timezone = "Asia/Manila";
  await f.make().processPayload(payload("exact-time", "Hi, could I book a dental cleaning for Thursday, November 19 at 3:15 PM Cebu time?"));
  assert.equal([...f.cases.values()][0].details.requestedTime, "Thursday, November 19, 2026 at 3:15 PM");
  assert.match(f.modelInputs[0].messages[0].content, /Asia\/Manila/);
  assert.match(f.sends[0].message.text, /request for Thursday, November 19, 2026 at 3:15 PM/);
});

test("Messenger asks for clarification when an invented year cannot be grounded", async () => {
  const f = fixture(null, null, () => ({
    intent: "booking", reply: "Untrusted wording", service: "Dental cleaning", requestedTime: "2023-11-19T15:15:00"
  }));
  await f.make().processPayload(payload("ungrounded-date", "Can I book a cleaning next Thursday?"));
  assert.equal(f.cases.size, 0);
  assert.match(f.sends[0].message.text, /What date works for you/);
});

test("Messenger carries the selected day across turns and logs one exact clinic-local request", async () => {
  const f = fixture(null, null, input => {
    if (input.message === "Pwede cleaning Thursday afternoon?") {
      return { intent: "answer", reply: "Pwede. What time Thursday afternoon works for you?",
        service: "Cleaning", requestedDay: "Thursday", requestedClock: "" };
    }
    assert.equal(input.priorService, "Cleaning");
    assert.equal(input.priorPreference.requestedDay, "Thursday");
    return { intent: "booking", reply: "Your slot is guaranteed", replyLanguage: "ceb",
      service: input.priorService, requestedDay: input.priorPreference.requestedDay, requestedClock: "3:15 PM" };
  });
  f.route.location.timezone = "Asia/Manila";
  await f.make().processPayload(payload("date-only", "Pwede cleaning Thursday afternoon?"));
  assert.equal(f.cases.size, 0);
  assert.match(f.sends[0].message.text, /What time Thursday afternoon/);
  const second = payload("date-and-clock", "3:15 PM please", timestamp + 800);
  const messenger = f.make();
  await Promise.all([messenger.processPayload(second), messenger.processPayload(second)]);
  assert.equal(f.cases.size, 1);
  assert.equal(f.sends.length, 2);
  assert.equal([...f.cases.values()][0].details.requestedTime, "Thursday, November 12, 2026 at 3:15 PM");
  assert.match(f.sends[1].message.text, /^Sige\. I’ve passed along your request/);
  assert.match(f.sends[1].message.text, /clinic team will confirm/);
  assert.doesNotMatch(f.sends[1].message.text, /guaranteed/);
});

test("Messenger gives exploratory and hesitant visitors room to decide", async () => {
  const f = fixture(null, null, input => input.message === "How much is a cleaning?" ?
    { intent: "answer", reply: "Cleaning starts at ₱800. What would you like to know about the visit?", service: "Cleaning" } :
    { intent: "answer", reply: "Of course. Take your time." });
  f.route.location.messenger_facts = { services: "Cleaning starts at ₱800", bookingMode: "requests" };
  const messenger = f.make();
  await messenger.processPayload(payload("curious", "How much is a cleaning?"));
  await messenger.processPayload(payload("hesitant", "I’ll think about it", timestamp + 800));
  assert.equal(f.cases.size, 0);
  assert.match(f.modelInputs[0].messages[0].content, /Answer the visitor's actual question first/);
  assert.match(f.modelInputs[0].messages[0].content, /low-pressure next step/);
  assert.equal(f.modelInputs[1].messages.at(-2).role, "assistant");
  assert.match(f.sends[0].message.text, /starts at ₱800/);
  assert.equal(f.sends[1].message.text, "Of course. Take your time.");
});

test("Messenger requires an unambiguous time or an explicit flexible request", async () => {
  for (const [message, fields, expected] of [
    ["Cleaning Thursday at 3?", { requestedDay: "Thursday", requestedClock: "3 PM" }, null],
    ["Cleaning Thursday at 3:03 PM?", { requestedDay: "Thursday", requestedClock: "03 PM" }, "Thursday at 3:03 PM"],
    ["Please book a cleaning next Thursday at 3 PM", { requestedDay: "next Thursday", requestedClock: "3 PM" }, null],
    ["Book a cleaning Thursday or Friday afternoon", { requestedDay: "Thursday", flexibility: "any time" }, null],
    ["Please book a cleaning, I'm flexible", { flexibility: "I'm flexible" }, "I'm flexible"],
    ["Can't do Thursday at 3 PM. Could you book Friday?", { requestedDay: "Friday", requestedClock: "" }, null]
  ]) {
    const f = fixture(null, null, () => ({ intent: "booking", reply: "Untrusted wording", service: "Cleaning", ...fields }));
    await f.make().processPayload(payload("preference", message));
    if (expected === null) {
      assert.equal(f.cases.size, 0, message);
      assert.match(f.sends[0].message.text, /What (date|time) works/, message);
    } else {
      assert.equal([...f.cases.values()][0].details.requestedTime, expected, message);
    }
  }
});

test("Messenger carries the corrected time forward and hands clinical questions to staff", async () => {
  const f = fixture(null, null, input => {
    if (input.message === "Please check cleaning on Thursday at 3 PM") {
      return { intent: "answer", reply: "I can send that to the team. Shall I?", service: "Cleaning",
        requestedDay: "Thursday", requestedClock: "3 PM" };
    }
    if (input.message === "Yes, but make it 4:30 PM") {
      assert.equal(input.priorPreference.requestedClock, "3 PM");
      return { intent: "booking", reply: "Untrusted wording", service: "Cleaning",
        requestedDay: input.priorPreference.requestedDay, requestedClock: "4:30 PM" };
    }
    return { intent: "handoff", reply: "I’ll ask the clinic team to help with that." };
  });
  const messenger = f.make();
  await messenger.processPayload(payload("original-clock", "Please check cleaning on Thursday at 3 PM"));
  await messenger.processPayload(payload("corrected-clock", "Yes, but make it 4:30 PM", timestamp + 500));
  assert.equal([...f.cases.values()][0].details.requestedTime, "Thursday at 4:30 PM");
  await messenger.processPayload(payload("handoff", "Could I speak to someone about a clinical concern?", timestamp + 800));
  assert.equal([...f.cases.values()][1].kind, "inquiry.followup_needed");
});


test("Messenger honors a clear deferral even when a complete preference is on record", async () => {
  const f = fixture(null, null, input => ({
    intent: input.message === "Maybe later." ? "booking" : "answer",
    reply: "I can pass that request to the team. Shall I?",
    service: "Cleaning", requestedDay: "Fri", requestedClock: "3:15 PM"
  }));
  const messenger = f.make();
  await messenger.processPayload(payload("tentative", "Is a cleaning on Fri at 3:15 PM an option?"));
  await messenger.processPayload(payload("defer", "Maybe later.", timestamp + 800));
  assert.equal(f.cases.size, 0);
  assert.equal(f.sends[1].message.text, "Of course. Take your time.");
});

test("Messenger keeps the requested cleaning when a time-only reply is mistaken for a checkup choice", async () => {
  const f = fixture(null, null, input => {
    if (input.message.includes("nervous")) {
      return { intent: "answer", reply: "We can take it at your pace. I can ask about a cleaning. What time Thursday afternoon works for you?",
        service: "Cleaning", requestedDay: "Thursday" };
    }
    assert.equal(input.priorService, "Cleaning");
    assert.equal(input.priorServiceNeedsCheck, true);
    return { intent: "booking", reply: "You’re booked for a checkup.",
      service: "Checkup", serviceSelected: true, requestedDay: input.priorPreference.requestedDay, requestedClock: "4:15 PM" };
  });
  f.route.location.timezone = "Asia/Manila";
  f.route.location.messenger_facts = { services: "Dental check-up and consultations", bookingMode: "request" };
  const messenger = f.make();
  await messenger.processPayload(payload("cleaning-request", "I'm nervous. Could I come in for a cleaning Thursday afternoon?"));
  await messenger.processPayload(payload("time-only", "4:15 PM Cebu time ok?", timestamp + 500));
  assert.match(f.sends[0].message.text, /take it at your pace/);
  assert.match(f.sends[1].message.text, /check on cleaning.*at 4:15 PM/);
  assert.doesNotMatch(f.sends[1].message.text, /booked|checkup/);
  assert.equal(f.cases.size, 1);
  const [request] = f.cases.values();
  assert.equal(request.kind, "inquiry.followup_needed");
  assert.equal(request.details.service, "Cleaning");
  assert.equal(request.details.requestedTime, "Thursday, November 12, 2026 at 4:15 PM");
});

test("Messenger books a different approved service when the visitor clearly chooses it", async () => {
  const f = fixture(null, null, input => {
    if (!input.priorService) return { intent: "answer", reply: "I can ask the team about a cleaning.",
      service: "Cleaning", serviceNeedsCheck: true, requestedDay: "Thursday", requestedClock: "4:15 PM" };
    return { intent: "booking", reply: "I’ll send that to the team.",
      service: "Checkup", serviceSelected: true, ...input.priorPreference };
  });
  f.route.location.messenger_facts = { services: "Dental check-ups and consultations", bookingMode: "request" };
  const messenger = f.make();
  await messenger.processPayload(payload("original-service", "Could I request a cleaning Thursday at 4:15 PM?"));
  await messenger.processPayload(payload("explicit-change", "I'd prefer a check-up.", timestamp + 500));
  assert.equal(f.cases.size, 1);
  const [request] = f.cases.values();
  assert.equal(request.kind, "booking.requested");
  assert.equal(request.details.service, "Checkup");
  assert.equal(request.details.requestedTime, "Thursday at 4:15 PM");
});

test("an unlisted service stays in intake until the visitor supplies an exact time", async () => {
  const f = fixture(null, null, input => {
    if (!input.priorService) {
      return { intent: "handoff", handoffReason: "service_verification", service: "Cleaning", requestedDay: "Thursday",
        reply: "I’ll check with the team. Can I help with anything else?" };
    }
    assert.equal(input.priorPreference.requestedDay, "Thursday");
    return { intent: "booking", service: "Cleaning", requestedDay: "Thursday", requestedClock: "4:15 PM",
      reply: "The team will check that for you." };
  });
  f.route.location.timezone = "Asia/Manila";
  f.route.location.messenger_facts = { services: "Checkup and consultation", bookingMode: "request" };
  const messenger = f.make();
  await messenger.processPayload(payload("incomplete-cleaning", "I’m a bit nervous. Could I come in for a cleaning Thursday afternoon?"));
  assert.equal(f.cases.size, 0);
  assert.match(f.sends[0].message.text, /ask the team about cleaning.*What time works/);
  await messenger.processPayload(payload("completed-cleaning", "Can I simply book now 4:15 PM Cebu time?", timestamp + 800));
  assert.equal(f.cases.size, 1);
  const [request] = f.cases.values();
  assert.equal(request.kind, "inquiry.followup_needed");
  assert.equal(request.details.service, "Cleaning");
  assert.equal(request.details.requestedTime, "Thursday, November 12, 2026 at 4:15 PM");
});

test("a request for a person still hands off immediately for an unlisted service", async () => {
  const f = fixture(null, null, () => ({
    intent: "handoff", handoffReason: "staff_requested", service: "Cleaning", requestedDay: "Thursday",
    reply: "I’ll ask someone from the clinic to help you here."
  }));
  f.route.location.messenger_facts = { services: "Checkup and consultation", bookingMode: "request" };
  await f.make().processPayload(payload("person-requested", "Could I speak to someone about a cleaning Thursday?"));
  assert.equal(f.cases.size, 1);
  assert.equal([...f.cases.values()][0].kind, "inquiry.followup_needed");
  assert.match(f.sends[0].message.text, /ask someone from the clinic/);
});

test("Cebu's 4:15 PM reply completes the requested Thursday despite missing model fields", async () => {
  const start = Date.parse("2026-11-16T05:05:00Z");
  const f = fixture(null, null, input => {
    if (input.message.includes("nervous")) {
      return { intent: "answer", service: "Cleaning", serviceNeedsCheck: true,
        reply: "We can take it at your pace. I can ask the team about a cleaning. What time Thursday afternoon works for you?" };
    }
    if (input.message.startsWith("4:15")) {
      return { intent: "answer", service: "Cleaning", requestedClock: "4:15 PM",
        reply: "Thanks for sharing your preferred time! I'll check with the team about a cleaning. What day works for you?" };
    }
    return { intent: "answer", requestedDay: "Thursday", reply: "What time on Thursday works for you?" };
  });
  f.route.location.timezone = "Asia/Manila";
  f.route.location.messenger_facts = { services: "Checkup and consultation", bookingMode: "request" };
  clock.now = start + 2000;
  try {
    await f.make().processPayload(payload("cebu-nervous",
      "Hi, I haven’t been to the dentist in a while and I’m a bit nervous. Could I come in for a cleaning Thursday afternoon?", start));
    assert.equal(f.cases.size, 0);
    await f.make().processPayload(payload("cebu-clock", "4:15 PM Cebu time.", start + 500));
    assert.equal(f.cases.size, 1);
    assert.match(f.sends[1].message.text, /cleaning.*Thursday, November 19, 2026 at 4:15 PM/);
    assert.equal([...f.cases.values()][0].details.requestedTime, "Thursday, November 19, 2026 at 4:15 PM");
    await f.make().processPayload(payload("cebu-repeat-day", "Thursday", start + 1000));
    assert.equal(f.cases.size, 1);
    assert.equal(f.sends.length, 3);
    assert.match(f.sends[2].message.text, /clinic team has your request/);
  } finally {
    clock.now = timestamp + 1000;
  }
});

test("Messenger reads both sides of the last eight exchanges in the same thread only", async () => {
  const f = fixture(null, null, () => ({ intent: "answer", reply: "Happy to help." }));
  const messenger = f.make();
  for (let i = 0; i < 11; i++) {
    await messenger.processPayload(payload("history-" + i, "Clinic question " + i, timestamp + i));
  }
  const recent = f.modelInputs.at(-1).messages.slice(1, -1);
  assert.equal(recent.length, 16);
  assert.deepEqual(recent.filter(message => message.role === "user").map(message => message.content),
    Array.from({ length: 8 }, (_, index) => "Clinic question " + (index + 2)));
  assert.ok(recent.filter(message => message.role === "assistant").every(message => message.content === "Happy to help."));

  const anotherVisitor = payload("separate-thread", "Different visitor", timestamp + 20);
  anotherVisitor.entry[0].messaging[0].sender.id = "5555512346";
  await messenger.processPayload(anotherVisitor);
  assert.equal(f.modelInputs.at(-1).messages.length, 2);

  const nextSession = timestamp + 25 * 60 * 60 * 1000;
  clock.now = nextSession;
  try {
    await messenger.processPayload(payload("next-session", "Hello again", nextSession));
    assert.equal(f.modelInputs.at(-1).messages.length, 2);
  } finally {
    clock.now = timestamp + 1000;
  }
});

test("Messenger keeps a time supplied first and recognizes a corrected repetition of Thursday", async () => {
  const f = fixture(null, null, input => ({ intent: "answer", service: "Cleaning",
    requestedClock: input.priorBookingIntent ? "" : "4:15 PM", reply: "What day works for you?" }));
  f.route.location.timezone = "Asia/Manila";
  const messenger = f.make();
  await messenger.processPayload(payload("time-first", "Could I book a cleaning at 4:15 PM Cebu time?"));
  await messenger.processPayload(payload("day-next", "I already mentioned Thrusday", timestamp + 500));
  assert.equal(f.cases.size, 1);
  assert.equal([...f.cases.values()][0].details.requestedTime, "Thursday, November 12, 2026 at 4:15 PM");
});

test("a remembered day and a new split time cannot create a request in the past", async () => {
  const f = fixture(null, null, () => ({ intent: "answer", service: "Cleaning", reply: "What time?" }));
  f.route.location.timezone = "Asia/Manila";
  const messenger = f.make();
  await messenger.processPayload(payload("today", "Could I book a cleaning today?"));
  await messenger.processPayload(payload("past-clock", "4:15 PM Cebu time.", timestamp + 500));
  assert.equal(f.cases.size, 0);
  assert.match(f.sends[1].message.text, /already passed/);
});

test("after booking, FAQs are answered and an untouched request is amended once even after restart", async () => {
  const f = fixture(null, null, input => {
    if (input.message.startsWith("Please book")) {
      return { intent: "booking", service: "Cleaning", requestedDay: "Thursday", requestedClock: "4:15 PM", reply: "Request sent." };
    }
    assert.equal(input.submittedRequest.service, "Cleaning");
    if (input.message === "Where are you?") {
      return { intent: "answer", reply: "We’re next to the main entrance." };
    }
    return { intent: "handoff", requestAction: "change_time", requestedClock: "5 PM", reply: "I can ask the team." };
  });
  f.route.location.timezone = "Asia/Manila";
  const messenger = f.make();
  await messenger.processPayload(payload("initial-booking", "Please book cleaning Thursday at 4:15 PM"));
  await messenger.processPayload(payload("location-question", "Where are you?", timestamp + 200));
  assert.equal(f.sends[1].message.text, "We’re next to the main entrance.");
  assert.equal(f.cases.size, 1);

  const change = payload("change-time", "Could we move it to 5 PM?", timestamp + 500);
  await f.make().processPayload(change);
  await f.make().processPayload(change);
  const [request] = f.cases.values();
  assert.equal(request.details.requestedTime, "Thursday, November 12, 2026 at 5 PM");
  assert.equal(request.details.messengerAmendments.length, 1);
  assert.equal(f.sends.length, 3);
  assert.equal(f.cases.size, 1);
  assert.match(f.sends[2].message.text, /confirm the change here/);
});

test("after staff touches a request, changes, cancellation and a staff question are separate linked tasks", async () => {
  const f = fixture(null, null, input => {
    if (input.message.startsWith("Please book")) {
      return { intent: "booking", service: "Cleaning", requestedDay: "Thursday", requestedClock: "4:15 PM", reply: "Request sent." };
    }
    if (input.message.startsWith("Could we move")) {
      return { intent: "handoff", requestAction: "change_time", requestedClock: "5 PM", reply: "I can ask the team." };
    }
    if (input.message.startsWith("Could we do")) {
      return { intent: "handoff", requestAction: "change_service", service: "Check-up", reply: "I can ask the team." };
    }
    if (input.message === "What’s your cancellation policy?") {
      return { intent: "answer", reply: "We ask for one day's notice." };
    }
    if (input.message.includes("cancel")) {
      return { intent: "handoff", requestAction: "cancel", reply: "I can ask the team." };
    }
    return { intent: "handoff", requestAction: "follow_up", reply: "Let me ask the team." };
  });
  f.route.location.timezone = "Asia/Manila";
  const messenger = f.make();
  await messenger.processPayload(payload("staff-original", "Please book cleaning Thursday at 4:15 PM"));
  f.touch();
  await messenger.processPayload(payload("staff-question", "Can someone check if my insurance covers this?", timestamp + 100));
  await messenger.processPayload(payload("staff-time", "Could we move it to 5 PM?", timestamp + 200));
  await messenger.processPayload(payload("staff-service", "Could we do a check-up instead?", timestamp + 300));
  await messenger.processPayload(payload("staff-cancel-policy", "What’s your cancellation policy?", timestamp + 500));
  await messenger.processPayload(payload("staff-cancel", "Please cancel it", timestamp + 600));
  await messenger.processPayload(payload("staff-cancel-repeat", "Please cancel it", timestamp + 700));

  const [original, question, time, service, cancellation] = f.cases.values();
  assert.equal(f.cases.size, 5);
  assert.equal(original.details.requestedTime, "Thursday, November 12, 2026 at 4:15 PM");
  assert.equal(original.details.service, "Cleaning");
  assert.deepEqual([question, time, service, cancellation].map(event => event.details.messengerRequestAction),
    ["follow_up", "change_time", "change_service", "cancel"]);
  assert.ok([question, time, service, cancellation].every(event => event.kind === "inquiry.followup_needed" &&
    event.details.relatedRequestKey === original.event_key));
  assert.equal(time.details.requestedTime, "Thursday, November 12, 2026 at 5 PM");
  assert.equal(service.details.service, "Check-up");
  assert.equal(f.sends[4].message.text, "We ask for one day's notice.");
  assert.match(f.sends[5].message.text, /cancellation request/);
});

test("Messenger can recall the same thread's submitted request on a later day without the old transcript", async () => {
  const f = fixture(null, null, input => {
    if (input.message.startsWith("Please book")) {
      return { intent: "booking", service: "Cleaning", requestedDay: "Thursday", requestedClock: "4:15 PM", reply: "Request sent." };
    }
    assert.equal(input.submittedRequest.service, "Cleaning");
    return { intent: "handoff", requestAction: "cancel", reply: "I can ask the team." };
  });
  await f.make().processPayload(payload("past-session-booking", "Please book cleaning Thursday at 4:15 PM"));
  const later = timestamp + 2 * 86400000;
  clock.now = later;
  try {
    await f.make().processPayload(payload("past-session-cancel", "Please cancel my request.", later));
    assert.equal(f.modelInputs[1].messages.length, 2);
    const [original, cancellation] = f.cases.values();
    assert.equal(cancellation.details.relatedRequestKey, original.event_key);
  } finally {
    clock.now = timestamp + 1000;
  }
});

test("a time change can collect the missing hour on the next message", async () => {
  const f = fixture(null, null, input => {
    if (input.message.startsWith("Please book")) {
      return { intent: "booking", service: "Cleaning", requestedDay: "Thursday", requestedClock: "4:15 PM", reply: "Request sent." };
    }
    if (input.message.startsWith("Move")) return { intent: "handoff", requestAction: "change_time",
      requestedDay: "Friday, November 13", reply: "I can ask the team." };
    return { intent: "answer", reply: "Which day?" };
  });
  f.route.location.timezone = "Asia/Manila";
  const messenger = f.make();
  await messenger.processPayload(payload("two-part-original", "Please book cleaning Thursday at 4:15 PM"));
  await messenger.processPayload(payload("two-part-amendment", "Move it to Friday, November 13 in the afternoon.", timestamp + 100));
  assert.match(f.sends[1].message.text, /What time/);
  await messenger.processPayload(payload("two-part-clock", "4:30 PM Cebu time.", timestamp + 200));
  assert.equal(f.cases.size, 1);
  assert.equal([...f.cases.values()][0].details.requestedTime, "Friday, November 13, 2026 at 4:30 PM");
});

test("a time-only change after booking uses the day staff actually confirmed", async () => {
  const f = fixture(null, null, input => input.message.startsWith("Please book")
    ? { intent: "booking", service: "Cleaning", requestedDay: "Thursday", requestedClock: "4:15 PM", reply: "Request sent." }
    : { intent: "handoff", requestAction: "change_time", requestedClock: "5 PM", reply: "I can ask the team." });
  f.route.location.timezone = "Asia/Manila";
  const messenger = f.make();
  await messenger.processPayload(payload("confirmed-root", "Please book cleaning Thursday at 4:15 PM"));
  f.touch({ action: "booked", appointment_at: "2026-11-13T08:15:00Z" });
  await messenger.processPayload(payload("confirmed-change", "Could we move it to 5 PM?", timestamp + 500));
  const [original, change] = f.cases.values();
  assert.equal(change.details.relatedRequestKey, original.event_key);
  assert.equal(change.details.requestedTime, "Friday, November 13, 2026 at 5 PM");
});

test("the Cebu 5 PM follow-up finds a saved date behind an undated inquiry and asks before creating a new request", async () => {
  const start = Date.parse("2026-11-16T05:05:00Z");
  const f = fixture(null, null, input => {
    if (input.message.startsWith("Could I book")) return { intent: "booking", service: "Cleaning", requestedDay: "Thursday",
      requestedClock: "4 PM", reply: "I’ll share your request." };
    if (input.message === "Where are you located?") return { intent: "answer", reply: "We’re in Cebu." };
    return null;
  });
  f.route.location.timezone = "Asia/Manila";
  clock.now = start + 3000;
  try {
    await f.make().processPayload(payload("date-from-earlier-request", "Could I book a cleaning Thursday at 4 PM?", start));
    // Older inbox rows may have saved only the date. Preserve that recovery path.
    [...f.cases.values()][0].details.requestedTime = "Thursday, November 19, 2026";
    await f.make().processPayload(payload("later-dateless", "", start + 100));
    await f.make().processPayload(payload("address-before-time", "Where are you located?", start + 200));
    const [original, undated] = f.cases.values();
    assert.equal(original.details.requestedTime, "Thursday, November 19, 2026");
    assert.equal(undated.details.requestedTime, "");
    f.touch({ action: "handled" });
    await f.make().processPayload(payload("cebu-exact-change", "Could we move it to 5 PM?", start + 300));
    assert.equal(f.modelInputs.length, 2);
    assert.equal(f.cases.size, 2);
    assert.match(f.sends.at(-1).message.text, /earlier request is closed.*Thursday, November 19, 2026 at 5 PM/);
    await f.make().processPayload(payload("cebu-approve-new", "Yes please", start + 400));
    assert.equal(f.modelInputs.length, 2);
    assert.equal(f.cases.size, 3);
    const newRequest = [...f.cases.values()].at(-1);
    assert.equal(newRequest.details.requestedTime, "Thursday, November 19, 2026 at 5 PM");
    assert.equal(newRequest.details.service, "Cleaning");
    assert.equal(newRequest.details.relatedRequestKey, undefined);
    assert.equal(original.details.requestedTime, "Thursday, November 19, 2026");
  } finally {
    clock.now = timestamp + 1000;
  }
});

test("a clear time change asks for a calendar date when there is no anchored appointment", async () => {
  const f = fixture(null, null, () => null);
  f.route.location.timezone = "Asia/Manila";
  await f.make().processPayload(payload("no-appointment-on-file", "Could we move it to 5 PM?"));
  assert.equal(f.cases.size, 0);
  assert.equal(f.modelInputs.length, 0);
  assert.match(f.sends[0].message.text, /What calendar date should I use for 5 PM/);
  await f.make().processPayload(payload("missing-day", "Friday, November 13.", timestamp + 500));
  assert.equal(f.modelInputs.length, 0);
  assert.equal([...f.cases.values()][0].details.requestedTime, "Friday, November 13, 2026 at 5 PM");
});

test("Cebu asks whether 2 o’clock means 2 PM on the full Wednesday date, then saves once after clarification", async () => {
  const start = Date.parse("2026-11-16T08:19:00Z");
  const f = fixture(null, null, input => {
    if (input.message.includes("got any exact address")) return { intent: "answer", service: "Cleaning",
      reply: "We’re in Cebu. What time on Wednesday works for you?", requestedDay: "Wednesday" };
    assert.fail("The short clock reply should not depend on a model draft.");
  });
  f.route.location.timezone = "Asia/Manila";
  clock.now = start + 3000;
  try {
    const deliver = (id, text, offset) => f.make().processPayload(payload(id, text, start + offset));
    await deliver("cebu-address-wednesday", "Very well, i can book for wednesday then. You are in Cebu...got any exact address?", 0);
    await deliver("cebu-two-o-clock", "2 o clock", 100);
    assert.match(f.sends.at(-1).message.text, /Did you mean 2:00 PM on Wednesday, November 18, 2026/);
    await deliver("cebu-repeated-clock", "2 o clock", 200);
    assert.match(f.sends.at(-1).message.text, /Wednesday, November 18, 2026.*2:00 PM or 2:00 AM/);
    await deliver("cebu-confirms-ambiguously", "Yes", 300);
    assert.equal(f.cases.size, 0);
    await deliver("cebu-confirms-afternoon", "PM", 400);
    await deliver("cebu-confirms-afternoon", "PM", 400);
    assert.equal(f.cases.size, 1);
    assert.equal(f.modelInputs.length, 1);
    assert.equal([...f.cases.values()][0].details.requestedTime, "Wednesday, November 18, 2026 at 2:00 PM");
  } finally {
    clock.now = timestamp + 1000;
  }
});

test("a first scheduling request takes day after tomorrow as a whole, even if the model says tomorrow", async () => {
  const start = Date.parse("2026-11-16T08:25:00Z");
  const f = fixture(null, null, () => ({ intent: "booking", reply: "Draft", service: "Consultation",
    requestedDay: "tomorrow", requestedClock: "2 PM" }));
  f.route.location.timezone = "Asia/Manila";
  clock.now = start + 1000;
  try {
    await f.make().processPayload(payload("cebu-relative-day", "Can we book a consultation the day after tomorrow at 2 PM?", start));
    assert.equal(f.cases.size, 1);
    assert.equal([...f.cases.values()][0].details.requestedTime, "Wednesday, November 18, 2026 at 2 PM");
    assert.match(f.sends.at(-1).message.text, /Wednesday, November 18, 2026 at 2 PM/);
  } finally {
    clock.now = timestamp + 1000;
  }
});

test("a visitor correcting a submitted date updates the workspace and preserves the chosen hour", async () => {
  const start = Date.parse("2026-11-16T08:25:00Z");
  clock.now = start + 3000;
  try {
    for (const reviewed of [false, true]) {
      const f = fixture(null, null, () => ({ intent: "booking", reply: "Draft", service: "Consultation",
        requestedDay: "tomorrow", requestedClock: "2 PM" }));
      f.route.location.timezone = "Asia/Manila";
      await f.make().processPayload(payload("cebu-wrong-day", "Could I book the consultation tomorrow at 2 PM?", start));
      if (reviewed) f.touch();
      const correction = reviewed ? "The day after tomorrow" : "Actually, I meant the day after tomorrow, not tomorrow.";
      await f.make().processPayload(payload("cebu-corrected-day", correction, start + 200));
      await f.make().processPayload(payload("cebu-corrected-day", correction, start + 200));
      assert.equal(f.modelInputs.length, 1);
      assert.equal(f.cases.size, reviewed ? 2 : 1);
      const [request, followup] = f.cases.values();
      if (reviewed) {
        assert.equal(request.details.requestedTime, "Tuesday, November 17, 2026 at 2 PM");
        assert.equal(followup.details.relatedRequestKey, request.event_key);
      } else {
        assert.equal(request.details.messengerAmendments.length, 1);
      }
      assert.equal((followup || request).details.requestedTime, "Wednesday, November 18, 2026 at 2 PM");
      assert.match(f.sends.at(-1).message.text, /Thanks for clarifying.*Wednesday, November 18, 2026 at 2 PM/);
      await f.make().processPayload(payload("cebu-repeat-correction", "It should be the day after tomorrow.", start + 300));
      assert.equal(f.cases.size, reviewed ? 2 : 1);
    }
  } finally {
    clock.now = timestamp + 1000;
  }
});

test("a self-service Page ignores ordinary messages until explicit activation and logs only a successful private test", async () => {
  const testId = "private-test-id";
  const f = fixture(null, text => text === "EDEN SETUP TEST valid" ? testId : null);
  let testRecorded = 0;
  const messenger = f.make({
    pages: new Map(),
    resolveSelfServicePage: async id => id === pageId ? { ...page, selfService: true } : null,
    markSelfServiceTest: async () => { testRecorded++; }
  });
  await messenger.processPayload(payload("patient", "Please book Saturday at 2 PM"));
  await messenger.processPayload(payload("wrong-test", "EDEN SETUP TEST invalid"));
  assert.equal(f.sends.length, 0);
  assert.equal(f.cases.size, 0);
  await messenger.processPayload(payload("setup", "EDEN SETUP TEST valid"));
  await messenger.processPayload(payload("setup-retry", "EDEN SETUP TEST valid"));
  assert.equal(f.sends.length, 1);
  assert.match(f.sends[0].message.text, /No appointment was reserved/);
  assert.equal(f.cases.size, 1);
  assert.equal([...f.cases.values()][0].details.messengerSetupTestId, testId);
  assert.equal(testRecorded, 2); // The scoped completion write is idempotent.
  assert.equal(f.route.status, "verifying");
  f.route.status = "connected";
  await messenger.processPayload(payload("after-enable", "What time do you open?"));
  assert.equal(f.sends.length, 2);
});

test("FAQs, repeat requests and a change stay quiet, then a daughter's request gets its own row", async () => {
  const f = fixture(null, null, ({message}) => {
    if (message === "Do you take insurance?") return { intent: "handoff", handoffReason: "other", reply: "I'll check for you." };
    if (message.includes("move it")) return { intent: "handoff", requestAction: "change_time",
      requestedDay: "Friday, November 13", requestedClock: "5 PM", reply: "I'll confirm the new preference." };
    return { intent: "booking", service: "Cleaning",
      requestedDay: message.includes("Friday") ? "Friday, November 13" : "Thursday",
      requestedClock: message.includes("5 PM") ? "5 PM" : "3 PM", reply: "I'll share it." };
  });
  f.route.location.timezone = "Asia/Manila";
  const messenger = f.make();
  await messenger.processPayload(payload("faq-no-staff-task", "Do you take insurance?"));
  assert.equal(f.cases.size, 0);
  await messenger.processPayload(payload("request-first", "Please book cleaning Thursday at 3 PM.", timestamp + 100));
  await messenger.processPayload(payload("request-repeat", "Please book cleaning Thursday at 3 PM.", timestamp + 200));
  assert.equal(f.cases.size, 1);
  await messenger.processPayload(payload("request-move", "Could we move it to Friday, November 13 at 5 PM?", timestamp + 300));
  assert.equal(f.cases.size, 1);
  assert.match([...f.cases.values()][0].details.requestedTime, /Friday.*5 PM/);
  const daughterRequest = "Could I book a cleaning for my daughter Friday, November 13 at 5 PM?";
  await messenger.processPayload(payload("request-daughter", daughterRequest, timestamp + 400));
  await messenger.processPayload(payload("request-daughter-repeat", daughterRequest, timestamp + 500));
  assert.equal(f.cases.size, 2);
  assert.equal([...f.cases.values()][1].details.bookingFor, "daughter");
});

test("approved service facts and short acknowledgements survive a model authentication failure", async () => {
  const f = fixture(null, null, () => new Response(null, { status: 401 }));
  f.route.status = "connected";
  f.route.location.messenger_facts = {
    services: "Cleaning from 1500\nConsultations from 500",
    currency: "PHP"
  };
  const messenger = f.make();
  await messenger.processPayload(payload("model-auth-faq", "Hello po, what services do you offer?"));
  await messenger.processPayload(payload("model-auth-ack", "Ok", timestamp + 1));
  assert.match(f.sends[0].message.text, /PHP:[\s\S]*Cleaning from 1500/);
  assert.equal(f.sends[1].message.text, "Of course. Happy to help.");
  assert.equal(f.cases.size, 0);
});

test("a family booking keeps a flexible week and answers availability without reasking or creating a second task", async () => {
  const f = fixture(null, null, ({message}) => {
    if (message.includes("daughter")) return {intent: "handoff", handoffReason: "service_verification",
      service: "braces", serviceNeedsCheck: true, reply: "What date works for you?"};
    return {intent: "answer", reply: "What date works for you?"};
  });
  f.route.location.timezone = "Asia/Manila";
  f.route.location.messenger_facts = {services: "Cleaning", bookingMode: "requests"};
  const messenger = f.make();
  await messenger.processPayload(payload("family-intake", "Can I book braces for my daughter as well, next week?"));
  assert.equal(f.cases.size, 0);
  await messenger.processPayload(payload("family-window", "Any day next week, in the afternoon", timestamp + 100));
  const [request] = f.cases.values();
  assert.equal(request.details.bookingFor, "daughter");
  assert.match(request.details.requestedTime, /Any afternoon next week \(Nov 9.*15, 2026\)/);
  await messenger.processPayload(payload("family-availability", "What dates do you have available next week?", timestamp + 200));
  await messenger.processPayload(payload("family-repeat-availability", "What dates do you have available next week?", timestamp + 300));
  assert.equal(f.cases.size, 1);
  assert.match(f.sends[2].message.text, /clinic team confirms available times/);
  assert.notEqual(f.sends[3].message.text, f.sends[2].message.text);
});

test("a pending clinical handoff preserves a fresh answer and does not create another staff task", async () => {
  const f = fixture(null, null, input => input.openStaffInquiry
    ? {intent: "handoff", handoffReason: "clinical", replyLanguage: "ceb", reply: "Ang dentista maoy makakumpirma sa eksaktong produkto!"}
    : {intent: "handoff", handoffReason: "clinical", reply: "I’ll pass your concern along."});
  const messenger = f.make();
  await messenger.processPayload(payload("clinical-concern", "Is this product safe for me?"));
  await messenger.processPayload(payload("clinical-follow-up", "Unsa man ang produkto?", timestamp + 100));
  await messenger.processPayload(payload("clinical-repeat", "Unsa man ang produkto?", timestamp + 200));
  assert.equal(f.cases.size, 1);
  assert.equal(f.sends[1].message.text, "Ang dentista maoy makakumpirma sa eksaktong produkto.");
  assert.notEqual(f.sends[2].message.text, f.sends[1].message.text);
});

test("self-service Messenger asks for an exact time before filing a flexible booking request", async () => {
  const f = fixture(null, null, ({message}) => ({
    intent: "booking", service: "Cleaning", reply: "I can pass along your request.",
    ...(message.includes("Thursday") ? {requestedDay: "Thursday", requestedClock: "3 PM"} : {})
  }));
  f.route.status = "connected";
  f.route.location.timezone = "Asia/Manila";
  f.route.location.messenger_facts = {services: "Cleaning", bookingMode: "requests"};
  const messenger = f.make({pages: new Map([[pageId, {...page, selfService: true}]])});
  await messenger.processPayload(payload("flex-start", "Could I book a cleaning next week?"));
  await messenger.processPayload(payload("flex-window", "Any day next week, in the afternoon", timestamp + 100));
  assert.equal(f.cases.size, 0);
  assert.match(f.sends[1].message.text, /Which day and time/);
  await messenger.processPayload(payload("flex-exact", "Thursday at 3 PM", timestamp + 200));
  assert.equal(f.cases.size, 0);
  assert.match(f.sends[2].message.text, /full name/);
  await messenger.processPayload(payload("flex-name", "Alex Example", timestamp + 300));
  assert.equal(f.cases.size, 0);
  assert.match(f.sends[3].message.text, /Thursday.*3 PM.*Alex Example.*Would you like/);
  await messenger.processPayload(payload("flex-invalid-backup", "Backup: sometime next week", timestamp + 350));
  assert.match(f.sends.at(-1).message.text, /different future time.*same day/);
  await messenger.processPayload(payload("flex-backup", "Backup: Friday, November 13 at 2 PM", timestamp + 400));
  assert.match(f.sends.at(-1).message.text, /Friday.*2 PM as your backup/);
  assert.equal(f.cases.size, 0);
  await messenger.processPayload(payload("flex-consent", "Yes", timestamp + 450));
  assert.equal(f.cases.size, 1);
  assert.match([...f.cases.values()][0].details.backupRequestedTime, /Friday.*2 PM/);
  assert.match([...f.cases.values()][0].details.requestedTime, /Thursday.*3 PM/);
  assert.equal([...f.cases.values()][0].details.patientName, "Alex Example");
});

test("a visitor explicitly starting again is asked for the service even after a prior braces inquiry", async () => {
  const f = fixture(null, null, () => ({ intent: "answer", bookingIntent: true, service: "Braces", reply: "When works?" }));
  f.route.status = "connected";
  f.route.location.messenger_facts = {services: "Cleaning", bookingMode: "requests"};
  const messenger = f.make({pages: new Map([[pageId, {...page, selfService: true}]])});
  await messenger.processPayload(payload("old-braces", "Can I book braces for my daughter?"));
  await messenger.processPayload(payload("new-hello", "Hello, again, can I make a booking soon?", timestamp + 100));
  assert.match(f.sends[1].message.text, /what would you like to come in for/i);
  assert.doesNotMatch(f.sends[1].message.text, /braces/i);
  assert.equal(f.cases.size, 0);
});

test("a Messenger reminder reply starts rescheduling without changing the current booking", async () => {
  const f = fixture(null, null, () => ({ intent: "booking", service: "Cleaning", reply: "Draft",
    requestedDay: "Thursday", requestedClock: "3 PM" }));
  f.route.status = "connected";
  f.route.location.timezone = "Asia/Manila";
  f.route.location.messenger_facts = {services: "Cleaning", bookingMode: "requests"};
  const messenger = f.make({pages: new Map([[pageId, {...page, selfService: true}]])});
  await messenger.processPayload(payload("reminder-intake", "Can I book a cleaning Thursday at 3 PM?"));
  await messenger.processPayload(payload("reminder-name", "Alex Example", timestamp + 100));
  await messenger.processPayload(payload("reminder-review", "Yes", timestamp + 200));
  assert.equal(f.cases.size, 1);
  const confirmedAt = "2026-11-12T07:00:00.000Z";
  f.touch({ action: "booked", appointment_at: confirmedAt });
  await messenger.processPayload(payload("reminder-reschedule", "Reschedule", timestamp + 300));
  assert.equal(f.cases.size, 1);
  assert.match(f.sends.at(-1).message.text, /current appointment stays in place/);
});


test("appointment attendance and feedback commands bypass the language model and do not create a case", async () => {
  const f = fixture(null, null, () => { throw new Error("A booking reply should bypass chat classification"); });
  const calls = [];
  f.route.status = "connected";
  const original = f.make;
  // The fixture exposes its ledger so response handling can be verified independently of Postgres.
  f.ledger.recordMessengerVisitResponse = async (_route, _page, _sender, reply) => {
    calls.push(reply);
    return true;
  };
  const messenger = original({pages: new Map([[pageId, {...page, selfService: true}]])});
  const tap = payload("attend-reminder", "I plan to attend");
  tap.entry[0].messaging[0].message.quick_reply = { payload: "ATTEND abcdef123456-1794429002000" };
  await messenger.processPayload(tap);
  await messenger.processPayload(tap);
  await messenger.processPayload(payload("rate-visit", "RATE abcdef123456-1794429002000 4", timestamp + 100));
  const rating = payload("rate-visit-tap", "5", timestamp + 200);
  rating.entry[0].messaging[0].message.quick_reply = { payload: "RATE abcdef123456-1794429002000 5" };
  await messenger.processPayload(rating);
  await messenger.processPayload(payload("rate-visit-low", "RATE abcdef123456-1794429002000 1", timestamp + 250));
  for (const [action, label, at] of [["VISITED", "Yes, I attended", 300], ["MISSED", "No, I missed it", 400]]) {
    const response = payload("visit-" + action, label, timestamp + at);
    response.entry[0].messaging[0].message.quick_reply = { payload: action + " abcdef123456-1794429002000" };
    await messenger.processPayload(response);
  }
  assert.deepEqual(calls.map(call => [call.type, call.score]),
    [["attend", null], ["rate", 4], ["rate", 5], ["rate", 1], ["visited", null], ["missed", null]]);
  assert.equal(f.cases.size, 0);
  assert.match(f.sends[0].message.text, /coming|plan to attend|See you at the clinic/);
  const warmReply = "Thanks for sharing! Have a beautiful day. We’d love to see you again 😊";
  assert.equal(f.sends[1].message.text, warmReply);
  assert.equal(f.sends[2].message.text, warmReply);
  assert.equal(f.sends[3].message.text, "Thank you for telling us how your visit went. We appreciate your honest feedback.");
  assert.equal(f.sends[4].message.quick_replies.length, 5);
  assert.match(f.sends[5].message.text, /book another visit/);
  assert.equal(f.sends[5].message.quick_replies, undefined);
});

test("attendance replies vary and use the current booking’s name, language and clinic-local day", async () => {
  const f = fixture();
  f.route.status = "connected";
  f.route.location.timezone = "Asia/Manila";
  const reference = "abcdef123456", version = timestamp - 1000;
  const booking = {
    details: { patientName: "Ana Reyes", replyLanguage: "ceb" },
    staffAction: { action: "booked", created_at: new Date(version).toISOString(),
      appointment_at: "2026-11-06T16:30:00Z" }
  };
  f.ledger.recordMessengerVisitResponse = async () => true;
  f.ledger.messengerCase = async (route, ref, page, candidate, opts) => {
    assert.deepEqual([route.location_id, ref, page, candidate, opts], [locationId, reference, pageId, sender, { byReference: true }]);
    return booking;
  };
  const messenger = f.make({ pages: new Map([[pageId, { ...page, selfService: true }]]) });
  for (let i = 0; i < 3; i++) {
    await messenger.processPayload(payload("varied-attendance-" + i, "ATTEND " + reference + "-" + version, timestamp + i));
  }
  const replies = f.sends.map(send => send.message.text);
  assert.equal(new Set(replies).size, 3);
  assert.ok(replies.some(reply => reply.includes("Salamat, Ana!")));
  assert.ok(replies.some(reply => reply.includes("Kita ta ugma!")));
  assert.ok(replies.every(reply => !reply.includes("Reyes")));
  booking.details.bookingFor = "daughter";
  booking.staffAction.appointment_at = "2026-11-08T05:00:00Z";
  await messenger.processPayload(payload("family-attendance", "ATTEND " + reference + "-" + version, timestamp + 3));
  assert.doesNotMatch(f.sends.at(-1).message.text, /Ana|ugma/);
  assert.equal(f.modelInputs.length, 0);
});

test("automatic Messenger delivery sends a versioned attendance button and skips outdated jobs", async () => {
  const f = fixture();
  f.route.status = "connected";
  let isCurrent = true;
  const results = [];
  let kind = "confirmation";
  const bookingKey = "abcdef123456" + "0".repeat(52);
  const revision = "2026-11-05T12:00:00.000Z";
  f.ledger.claimMessengerDelivery = async () => ({
    account_id: accountId, location_id: locationId, page_id: pageId, sender_id: sender,
    event_key: bookingKey, revision, version: 1794429002000,
    kind, service: "Braces", appointment_at: "2026-11-09T07:00:00Z", timezone: "Asia/Manila"
  });
  f.ledger.messengerDeliveryStillDue = async () => isCurrent;
  f.ledger.resolveMessengerDelivery = async (_, state) => results.push(state);
  const messenger = f.make({
    resolveSelfServicePage: async () => ({ ...page, selfService: true }),
    getStoredPageToken: async () => "page-key"
  });
  const enabledSince = "2026-11-05T00:00:00Z";
  await messenger.deliverAppointment(locationId, enabledSince);
  f.cases.set(bookingKey, {event_key: bookingKey, account_id: accountId, location_id: locationId,
    details: {pageId, senderId: sender}});
  f.touch({action: "booked", recorded_action: "rescheduled", created_at: revision});
  await messenger.deliverAppointment(locationId, enabledSince);
  assert.match(f.sends.pop().message.text, /Braces has been rescheduled to Monday, November 9.*3:00 PM.*See you then!/);
  assert.equal(results.pop(), "sent");
  kind = "reminder_2h";
  await messenger.deliverAppointment(locationId, enabledSince);
  kind = "feedback";
  await messenger.deliverAppointment(locationId, enabledSince);
  kind = "checkin";
  await messenger.deliverAppointment(locationId, enabledSince);
  isCurrent = false;
  await messenger.deliverAppointment(locationId, enabledSince);
  isCurrent = true;
  f.failSend();
  await messenger.deliverAppointment(locationId, enabledSince);
  assert.equal(f.sends.length, 5);
  assert.match(f.sends[0].message.text, /Braces is confirmed for Monday, November 9.*3:00 PM/);
  assert.deepEqual(f.sends[0].message.quick_replies, [{
    content_type: "text", title: "I plan to attend", payload: "ATTEND abcdef123456-1794429002000"
  }]);
  assert.match(f.sends[1].message.text, /coming up.*look forward to seeing you/);
  assert.match(f.sends[2].message.text, /private rating/);
  assert.deepEqual(f.sends[2].message.quick_replies.map(item => item.payload),
    [1, 2, 3, 4, 5].map(score => "RATE abcdef123456-1794429002000 " + score));
  assert.match(f.sends[3].message.text, /Were you able to make your appointment/);
  assert.deepEqual(f.sends[3].message.quick_replies.map(item => item.payload),
    ["VISITED abcdef123456-1794429002000", "MISSED abcdef123456-1794429002000"]);
  assert.deepEqual(results, ["sent", "sent", "sent", "sent", "skipped", "needs_review"]);
});

test("only the authenticated staging scheduler can trigger a delivery check", async (t) => {
  const token = "a".repeat(64);
  const enabledSince = "2026-12-05T00:00:00.000Z";
  const isla = "41652cdc-a685-44d5-85fc-d64466c570f4";
  const islaEnabledSince = "2026-12-21T00:00:00.000Z";
  const f = fixture();
  const config = { resolveSelfServicePage: async () => page, logger: { warn() {} } };
  const env = {
    RENDER_SERVICE_NAME: "eden-webhook-staging",
    CLINIC_MESSENGER_DELIVERY_LOCATION: locationId,
    CLINIC_MESSENGER_DELIVERY_START_AT: enabledSince,
    CLINIC_MESSENGER_DELIVERY_ADDITIONAL_LOCATIONS: JSON.stringify({ [locationId]: islaEnabledSince, [isla]: islaEnabledSince }),
    CLINIC_MESSENGER_SCHEDULER_TOKEN: token
  };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }
  const claims = [];
  const bothLocations = [[locationId, enabledSince], [isla, islaEnabledSince]];
  f.ledger.claimMessengerDelivery = async (...args) => {
    claims.push(args);
  };
  const { dispatchScheduledDelivery } = f.make(config);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(claims, bothLocations);
  assert.equal(await dispatchScheduledDelivery(undefined), 401);
  assert.equal(await dispatchScheduledDelivery("Bearer " + "b".repeat(64)), 401);
  assert.deepEqual(claims, bothLocations);
  assert.equal(await dispatchScheduledDelivery("Bearer " + token), 204);
  assert.deepEqual(claims, [...bothLocations, ...bothLocations]);
  f.ledger.claimMessengerDelivery = async location => {
    if (location === locationId) throw new Error("Database unavailable");
    claims.push(location);
  };
  assert.equal(await dispatchScheduledDelivery("Bearer " + token), 503);
  assert.equal(claims.at(-1), isla);
  process.env.RENDER_SERVICE_NAME = "eden-webhook";
  assert.equal(f.make(config).dispatchScheduledDelivery, undefined);
});

test("Harborlight rejects a weekday/date mismatch, keeps the name, and accepts a different time the same day", async () => {
  const start = Date.parse("2026-12-05T11:31:00Z");
  const f = fixture(null, null, () => ({ intent: "booking", service: "Cleaning", reply: "Generic model draft." }));
  f.route.status = "connected";
  f.route.location.timezone = "Asia/Manila";
  f.route.location.messenger_facts = {services: "Cleaning", bookingMode: "requests"};
  const messenger = f.make({pages: new Map([[pageId, {...page, selfService: true}]])});
  let count = 0;
  const say = async text => {
    const at = start + ++count * 100;
    clock.now = at;
    await messenger.processPayload(payload("harborlight-" + count, text, at));
    return f.sends.at(-1).message.text;
  };
  try {
    assert.match(await say("Hi, can I do another booking, for cleaning on Monday Dec 5 at 4 pm?"), /weekday and date don’t match/);
    assert.match(await say("Saturday Dec 5 at 4 pm"), /already passed/);
    assert.match(await say("Sorry, I meant Monday Dec 7 at 4 pm"), /full name/);
    assert.match(await say("Alex Example"), /Monday, December 7, 2026 at 4 pm.*Alex Example/);
    assert.match(await say("Backup: Dec 7 at 16:00"), /different future time/);
    assert.match(await say("I cant have a backup at the same date but another time??"), /backup can be a different time on the same day/);
    assert.match(await say("I ant to book cleaning on Monday Dec 7 at 4 pm"), /should I send that request to the clinic/);
    assert.match(await say("Backup: Monday Dec 7 at 3 pm"), /Monday, December 7, 2026 at 3 pm as your backup/);
    assert.match(await say("Backup: same day at 2 PM"), /Monday, December 7, 2026 at 2 PM as your backup/);
    assert.equal(f.cases.size, 0);
    assert.match(await say("Yes"), /Request sent for Cleaning on Monday, December 7, 2026 at 4 pm/);
    assert.equal(f.cases.size, 1);
    assert.equal([...f.cases.values()][0].details.backupRequestedTime, "Monday, December 7, 2026 at 2 PM");
  } finally {
    clock.now = timestamp + 1000;
  }
});

test("Isla resolves yearless dates across New Year and keeps the time during date corrections", async () => {
  const start = Date.parse("2026-12-20T04:00:00Z");
  const f = fixture(null, null, () => ({ intent: "booking", service: "Skin consultation", reply: "Generic model draft." }));
  f.route.status = "connected";
  f.route.location.timezone = "Asia/Manila";
  f.route.location.messenger_facts = { services: "Skin consultation", bookingMode: "requests" };
  const messenger = f.make({ pages: new Map([[pageId, { ...page, selfService: true }]]) });
  let count = 0;
  const say = async text => {
    const at = start + ++count * 100;
    clock.now = at;
    await messenger.processPayload(payload("isla-year-rollover-" + count, text, at));
    return f.sends.at(-1).message.text;
  };
  try {
    assert.match(await say("Can I book a skin consultation on Tuesday, January 12 at 2 p.m. Manila time? My name is Morgan Stagingtest."),
      /Tuesday, January 12, 2027 at 2 p\.m\..*Morgan Stagingtest/);
    assert.match(await say("Saturday Jan 12"), /Which date should I use for 2 p\.m\./);
    assert.match(await say("February 30"), /Which date should I use for 2 p\.m\./);
    assert.match(await say("12 Jan"), /Tuesday, January 12, 2027 at 2 p\.m\..*Morgan Stagingtest/);
    assert.match(await say("December 19"), /already passed/);
    assert.equal(f.cases.size, 0);
  } finally {
    clock.now = timestamp + 1000;
  }
});

test("automatic booking prompts vary after each date change and still require consent", async () => {
  const start = Date.parse("2026-12-20T04:00:00Z");
  const f = fixture(null, null, () => ({ intent: "booking", service: "Skin consultation", reply: "Generic draft." }));
  f.route.status = "connected";
  f.route.location.timezone = "Asia/Manila";
  f.route.location.messenger_facts = { services: "Skin consultation", bookingMode: "requests" };
  f.ledger.messengerAutoBookingAvailable = async () => true;
  const attempts = [];
  f.ledger.reserveMessengerAutoBooking = async (_route, key, _turn, _details, primary) => {
    attempts.push(primary);
    return { status: "booked", starts_at: "2027-01-14T06:00:00Z", timezone: "Asia/Manila",
      reference: key.slice(0, 12), version: clock.now };
  };
  f.ledger.finishMessengerAutoBookingConfirmation = async () => {};
  const messenger = f.make({ automaticBooking: true,
    freshTestThread: outcomeKey("clinic_messenger_thread", accountId, locationId, pageId, sender),
    pages: new Map([[pageId, { ...page, selfService: true }]]) });
  let count = 0;
  const say = async text => {
    clock.now = start + ++count * 100;
    await messenger.processPayload(payload("vary-booking-prompt-" + count, text, clock.now));
    return f.sends.at(-1).message.text;
  };
  try {
    assert.match(await say("Can I book a skin consultation on Tuesday, January 12 at 2 p.m.? My name is Sam Example."),
      /Would you like me to book that time if it’s available\?$/);
    assert.match(await say("Wednesday, January 13"), /Should I book that time if it’s available\?$/);
    assert.match(await say("Thursday, January 14"), /Should I go ahead and book that time if it’s available\?$/);
    assert.match(await say("Does this have a cancellation fee?"), /fee/i);
    assert.deepEqual(attempts, []);
    assert.match(await say("Yes, please book it."), /January 14, 2027.*2:00 PM/);
    assert.deepEqual(attempts, ["2027-01-14T14:00:00"]);
  } finally {
    clock.now = timestamp + 1000;
  }
});

test("a booking draft keeps its clock and name after unrelated turns and a date-only change", async () => {
  const start = Date.parse("2026-12-20T04:00:00Z");
  const f = fixture(null, null, input => ({
    intent: input.message.startsWith("Can I book") ? "booking" : "answer", service: "Cleaning",
    requestedDay: input.message.includes("Friday") ? "Friday, January 15" : "",
    reply: "What time works best that day?"
  }));
  f.route.status = "connected";
  f.route.location.timezone = "Asia/Manila";
  f.route.location.messenger_facts = { services: "Cleaning: ₱800", bookingMode: "requests" };
  const make = () => f.make({ pages: new Map([[pageId, { ...page, selfService: true }]]) });
  let messenger = make();
  let count = 0;
  const say = async text => {
    clock.now = start + ++count * 100;
    await messenger.processPayload(payload("retained-booking-draft-" + count, text, clock.now));
    return f.sends.at(-1).message.text;
  };
  try {
    assert.match(await say("Can I book cleaning on Tuesday, January 12 at 2 p.m. Manila time? My name is Alex Example."),
      /Tuesday, January 12, 2027 at 2 p\.m\..*Alex Example/);
    for (let turn = 0; turn < 10; turn++) await say(turn % 2 ? "Thanks" : "How much is cleaning?");
    messenger = make();
    assert.match(await say("What about Friday, January 15?"), /Friday, January 15, 2027 at 2 p\.m\..*Alex Example/);
    assert.equal(f.cases.size, 0);
    assert.match(await say("Yes"), /at 2 p\.m\. Please wait/);
    assert.equal(f.cases.size, 1);
    assert.equal([...f.cases.values()][0].details.requestedTime, "Friday, January 15, 2027 at 2 p.m.");
    await say("New booking");
    const next = [...f.turns.values()].at(-1).draft;
    assert.equal(next.requestedClock, undefined);
    assert.equal(next.patientName, undefined);
  } finally {
    clock.now = timestamp + 1000;
  }
});

test("Harborlight updates a legacy malformed request and reports real staff status across a restart", async () => {
  const start = Date.parse("2026-12-05T11:31:00Z");
  const f = fixture(null, null, () => ({ intent: "booking", service: "Cleaning", reply: "Generic model draft." }));
  f.route.status = "connected";
  f.route.location.timezone = "Asia/Manila";
  f.route.location.messenger_facts = {services: "Cleaning", bookingMode: "requests"};
  const make = () => f.make({pages: new Map([[pageId, {...page, selfService: true}]])});
  const messenger = make();
  let count = 0;
  const say = async (text, instance = messenger) => {
    const at = start + ++count * 100;
    clock.now = at;
    await instance.processPayload(payload("legacy-harborlight-" + count, text, at));
    return f.sends.at(-1).message.text;
  };
  try {
    await say("Please book cleaning Monday Dec 7 at 4 pm");
    await say("Alex Example");
    await say("Yes");
    const [request] = f.cases.values();
    request.details.requestedTime = "Monday Dec 5 at 4 PM";
    assert.match(await say("Sorry, i meant Monday Dec 7 at 4 pm", make()), /sent the updated request for Monday, December 7, 2026 at 4 pm/i);
    assert.equal(request.details.requestedTime, "Monday, December 7, 2026 at 4 pm");
    assert.match(await say("Am I booked for Monday Dec 7 at 4 pm", make()), /Monday, December 7, 2026 at 4 pm is waiting for the clinic to confirm/);
    assert.match(await say("I ant to book cleaning on Monday Dec 7 at 4 PM"), /is waiting for the clinic to confirm/);
    assert.equal(f.cases.size, 1);
    assert.equal(request.details.messengerAmendments.length, 1);
    f.touch({action: "booked", appointment_at: "2026-12-07T08:30:00Z"});
    assert.match(await say("Am I booked for Monday Dec 7 at 4 pm", make()), /confirmed.*Monday, December 7, 2026 at 4:30 PM/);
    assert.equal(f.cases.size, 1);
  } finally {
    clock.now = timestamp + 1000;
  }
});

test("a new named cleaning request takes precedence over yesterday’s confirmed cleaning", async () => {
  const start = Date.parse("2026-12-08T08:12:00Z");
  const f = fixture(null, null, () => ({ intent: "booking", service: "Cleaning", reply: "Generic draft" }));
  f.route.status = "connected";
  f.route.location.timezone = "Asia/Manila";
  f.route.location.messenger_facts = { services: "Cleaning", bookingMode: "requests" };
  const make = () => f.make({ pages: new Map([[pageId, { ...page, selfService: true }]]) });
  const oldCase = "old-cleaning";
  f.cases.set(oldCase, { event_key: oldCase, account_id: accountId, location_id: locationId,
    kind: "booking.requested", details: { pageId, senderId: sender, service: "Cleaning",
      requestedTime: "Monday, December 7, 2026 at 10 AM" } });
  f.touch({ action: "booked", appointment_at: "2026-12-07T02:00:00Z" });
  const recent = f.ledger.recentMessengerTurn;
  f.ledger.recentMessengerTurn = async (...args) => await recent(...args) || {
    case_key: oldCase, received_at: "2026-12-07T11:00:00Z", draft: { intent: "booking" }
  };
  let count = 0;
  const say = async (text) => {
    const at = start + ++count * 1000;
    clock.now = at;
    await make().processPayload(payload("new-cleaning-" + count, text, at));
    return f.sends.at(-1).message.text;
  };
  try {
    assert.match(await say("Am I booked?"), /was scheduled.*December 7.*new visit/);
    const reply = await say("Hi! I’d like to book a cleaning today, Tuesday, December 8, at 5:00 p.m. Cebu time. " +
      "My name is Alex Example. Is that slot available?");
    assert.match(reply, /clinic to check.*December 8, 2026 at 5:00 p.m.*your cleaning.*Would you like/);
    assert.equal(f.cases.size, 1);
    for (const question of ["Am I booked?", "What happens from here, can I visit the clinic or not?"]) {
      const status = await say(question);
      assert.match(status, /December 8.*still a draft.*wait for confirmation/);
      assert.doesNotMatch(status, /December 7/);
    }
    assert.match(await say("Yes"), /Request sent for Cleaning.*December 8.*confirmation here.*Alex/);
    assert.equal(f.cases.size, 2);
    f.touch(null);
    const saved = [...f.cases.values()].at(-1);
    assert.equal(saved.details.patientName, "Alex Example");
    assert.equal(saved.details.relatedRequestKey, undefined);
    assert.match(await say("Am I booked?"), /December 8.*waiting for the clinic to confirm/);
    assert.ok([...f.turns.values()].every(turn => turn.draft.messengerRelease === "1.2.5-beta.12"));
  } finally {
    clock.now = timestamp + 1000;
  }
});

test("an availability inquiry keeps the clarified time and answers which name to use", async () => {
  const f = fixture(null, null, ({message}) => {
    assert.equal(message, "Cleaning");
    return { intent: "answer", service: "Cleaning", reply: "What time do you prefer?", replyLanguage: "en" };
  });
  f.route.status = "connected";
  f.route.location.timezone = "Asia/Manila";
  f.route.location.messenger_facts = { services: "Cleaning", bookingMode: "requests" };
  let index = 0;
  const say = async text => {
    clock.now = timestamp + ++index * 100;
    await f.make({ pages: new Map([[pageId, { ...page, selfService: true }]]) })
      .processPayload(payload("name-clarification-" + index, text, clock.now));
    return f.sends.at(-1).message.text;
  };
  try {
    assert.match(await say("Do you have any times tomorrow?"), /What time were you hoping for/);
    assert.match(await say("2 o clock available?"), /Did you mean 2:00 PM/);
    assert.match(await say("yes"), /Got it, 2:00 PM.*come in for/);
    assert.match(await say("Cleaning"), /full name/);
    assert.match(await say("My name?"), /Ah, yes.*first and last name/);
    assert.match(await say("My name?"), /patient’s first and last name/);
    assert.match(await say("Alex Example"), /2:00 PM.*Alex Example.*Would you like/);
    assert.equal(f.cases.size, 0);
    await say("Yes");
    assert.equal(f.cases.size, 1);
  } finally {
    clock.now = timestamp + 1000;
  }
});

test("the allowlisted staging tester starts over with a button and keeps old booking records", async () => {
  const f = fixture(null, null, ({ message }) => message === "Please book cleaning tomorrow at 3 PM"
    ? { intent: "booking", service: "Cleaning", reply: "Cleanings are available through the clinic." }
    : { intent: "answer", reply: "How can I help?" });
  f.route.status = "connected";
  f.route.location.timezone = "Asia/Manila";
  f.route.location.messenger_facts = { services: "Cleaning", bookingMode: "requests" };
  const tester = outcomeKey("clinic_messenger_thread", accountId, locationId, pageId, sender);
  const make = (freshTestThread = tester) => f.make({
    pages: new Map([[pageId, { ...page, selfService: true }]]), freshTestThread
  });
  const messenger = make();
  let index = 0;
  const say = async (text, { quickReply, instance = messenger } = {}) => {
    clock.now = timestamp + ++index * 100;
    const event = payload("fresh-test-" + index, text, clock.now);
    if (quickReply) event.entry[0].messaging[0].message.quick_reply = { payload: quickReply };
    await instance.processPayload(event);
    return f.sends.at(-1).message;
  };
  try {
    await say("Please book cleaning tomorrow at 3 PM");
    await say("Alex Example");
    await say("Yes");
    const booked = [...f.cases.values()][0];
    f.touch({ action: "booked", appointment_at: "2026-11-07T07:00:00Z" });
    await say("Hello again");
    const menu = await say("Eden test controls");
    assert.equal(menu.quick_replies[0].title, "Start fresh test");
    assert.match((await say("Am I booked?")).text, /confirmed.*November 7/);
    const button = menu.quick_replies[0].payload;
    assert.match((await say("Start fresh test", { quickReply: button })).text, /Fresh test started/);
    await say("Hello there");
    let messages = f.modelInputs.at(-1).messages;
    let input = JSON.parse(messages.at(-1).content);
    assert.equal(messages.length, 2);
    assert.equal(input.submittedRequest, null);
    assert.equal(input.priorService, "");
    await say("How late do you open?", { instance: make() });
    messages = f.modelInputs.at(-1).messages;
    assert.equal(JSON.parse(messages.at(-1).content).submittedRequest, null);
    assert.equal(f.cases.size, 1);
    assert.deepEqual([...f.cases.values()][0], booked);
    const denied = await say("Eden test controls", { instance: make("different-thread") });
    assert.equal(denied.quick_replies, undefined);
  } finally {
    clock.now = timestamp + 1000;
  }
});

test("uses a named family member from a complete request and answers the availability question", async () => {
  const start = Date.parse("2026-12-08T08:27:00Z");
  const f = fixture(null, null, () => ({
    intent: "answer", service: "Cleaning", reply: "The clinic can check availability.", replyLanguage: "en"
  }));
  f.route.status = "connected";
  f.route.location.timezone = "Asia/Manila";
  f.route.location.messenger_facts = { services: "Cleaning", bookingMode: "requests" };
  let turn = 0;
  let stopped = false;
  f.ledger.stopAppointmentReminders = async (_, candidatePage, candidateSender) => {
    assert.deepEqual([candidatePage, candidateSender], [pageId, sender]);
    stopped = true;
  };
  const say = async (text) => {
    const at = start + ++turn * 1000;
    clock.now = at;
    const messenger = f.make({
      pages: new Map([[pageId, { ...page, selfService: true }]]),
      appointmentReminders: { channels: ["email"] }
    });
    await messenger.processPayload(payload("relative-name-" + turn, text, at));
    return f.sends.at(-1).message.text;
  };
  try {
    const reply = await say("Again, this is a ned booking...so I would like to book cleaning today, Tuesday, " +
      "December 8, at 5:00 p.m. Cebu time for my wife Ana Example. Is that slot available?");
    assert.match(reply, /clinic to check Tuesday, December 8, 2026 at 5:00 p.m. for Ana Example’s cleaning/);
    assert.match(reply, /Would you like me to send the request\?/);
    assert.equal(f.cases.size, 0);
    assert.match(await say("Email: ana@example.test"), /added your contact.*Would you like me to send the request/);
    assert.equal(f.cases.size, 0);
    assert.equal([...f.turns.values()].at(-1).draft.appointmentReminder, undefined);
    assert.match(await say("SMS reminders: +639171234567"), /isn’t available/);
    assert.match(await say("Email reminders: ana@example.test"), /Email reminders are on.*Would you like me to send the request/);
    assert.equal(f.cases.size, 0);
    assert.match(await say("Yes"), /Request sent for Cleaning.*December 8/);
    const [saved] = f.cases.values();
    assert.equal(saved.details.bookingFor, "wife");
    assert.equal(saved.details.patientName, "Ana Example");
    assert.equal(saved.details.contact, "ana@example.test");
    assert.equal(saved.details.appointmentReminder.channel, "email");
    assert.match(await say("STOP REMINDERS"), /reminders are off/);
    assert.equal(stopped, true);
    assert.equal(f.cases.size, 1);
  } finally {
    clock.now = timestamp + 1000;
  }
});

test("answers a Cebuano coverage question before booking and follows the English question at the end", async () => {
  const f = fixture(null, null, ({message}) => message.startsWith("Gusto")
    ? { intent: "booking", service: "Cleaning", requestedDay: "Thursday", requestedClock: "3 PM",
        reply: "Unsay tibuok ngalan sa pasyente para ani nga appointment?", replyLanguage: "ceb" }
    : { intent: "answer", reply: "Makapa-check ko sa clinic. Unsay ngalan sa inyong HMO plan?", replyLanguage: "ceb" });
  f.route.status = "connected";
  f.route.location.timezone = "Asia/Manila";
  f.route.location.messenger_facts = { services: "Cleaning", bookingMode: "requests" };
  const make = () => f.make({ pages: new Map([[pageId, { ...page, selfService: true }]]) });
  await make().processPayload(payload("insurance-booking", "Gusto unta ko magpa-book para sa akong asawa nga si Ana. " +
    "Naa ba moy dawaton nga dental insurance o HMO para sa iyang cleaning karong Thursday at 3 PM?"));
  assert.match(f.sends.at(-1).message.text, /clinic team.*insurance o HMO.*Unsang plan/);
  await make().processPayload(payload("insurance-switch", "Ipa-check nato sa clinic kung magamit ang inyong insurance o HMO. " +
    "I can help with her booking too. Which insurance or HMO plan do you have?", timestamp + 100));
  assert.match(f.sends.at(-1).message.text, /The clinic can check.*Which plan do you have\?/);
  const draft = [...f.turns.values()].at(-1).draft;
  assert.equal(draft.replyLanguage, "en");
  assert.equal(draft.bookingFor, "spouse");
  assert.equal(draft.requestedClock, "3 PM");
  assert.equal(f.cases.size, 0);
  assert.match(f.modelInputs.at(-1).messages[0].content, /ended with a clear English question/);
});

test("Cebuano and Tagalog retain the same booking validation, same-day backup and verified status", async () => {
  const start = Date.parse("2026-12-05T11:31:00Z");
  try {
    for (const language of ["ceb", "tl"]) {
      const f = fixture(null, null, () => ({
        intent: "booking", service: "Cleaning", reply: "Draft", replyLanguage: language
      }));
      f.route.status = "connected";
      f.route.location.timezone = "Asia/Manila";
      f.route.location.messenger_facts = {services: "Cleaning", bookingMode: "requests"};
      const messenger = f.make({pages: new Map([[pageId, {...page, selfService: true}]])});
      let count = 0;
      const say = async text => {
        const at = start + ++count * 100;
        clock.now = at;
        await messenger.processPayload(payload(language + "-" + count, text, at));
        return f.sends.at(-1).message.text;
      };
      assert.match(await say("Pwede cleaning Monday Dec 5 at 4 PM?"),
        language === "ceb" ? /Dili magtugma/ : /Magkaiba ang araw at petsa/);
      assert.match(await say("Monday Dec 7 at 4 PM"), language === "ceb" ? /tibuok ngalan/ : /buong pangalan/);
      await say("Alex Example");
      assert.match(await say("Pwede ba same day ang backup?"), language === "ceb" ? /samang adlaw/ : /parehong araw/);
      await say("Backup: 3 PM");
      assert.match(await say("Oo"), language === "ceb" ? /Napadala/ : /Naipasa/);
      const status = language === "ceb" ? "Naka-book na ba ko?" : "Confirmed na ba ang appointment ko?";
      assert.match(await say(status), language === "ceb" ? /naghulat pa/ : /Naghihintay pa/);
      assert.match(await say("Am I booked?"), /is waiting for the clinic to confirm/);
      assert.equal(f.cases.size, 1);
    }
  } finally {
    clock.now = timestamp + 1000;
  }
});

test("patient rescheduling offers signed times and accepts a choice only from the same Messenger thread", async () => {
  const previousService = process.env.RENDER_SERVICE_NAME;
  const previousLocation = process.env.CLINIC_MESSENGER_RESCHEDULE_LOCATION;
  process.env.RENDER_SERVICE_NAME = "eden-webhook-staging";
  process.env.CLINIC_MESSENGER_RESCHEDULE_LOCATION = locationId;
  try {
    const f = fixture(null, null, input => {
      assert.equal(input.schedulingContext?.stage, "choose_reschedule_option");
      assert.match(input.message, /the one before dinner works for me/i);
      return { schedulingReply: { kind: "select", option: 0 } };
    });
    f.route.status = "connected";
    const calls = [];
    const slot = "2026-11-09T07:00:00Z";
    f.ledger.messengerPatientReschedule = async (_route, _page, _sender, input) => {
      calls.push(input);
      const booking = { service: "Cleaning", timezone: "Asia/Manila", reference: "abcdef123456", version: timestamp };
      return input.slot ? { ...booking, status: "moved", starts_at: slot, version: timestamp + 500 }
        : { ...booking, status: "options", slots: [slot], more_days: !input.otherDays };
    };
    const messenger = f.make({pages: new Map([[pageId, {...page, selfService: true}]])});
    await messenger.processPayload(payload("patient-options", "Reschedule cleaning"));
    assert.deepEqual(calls, [{service:"cleaning"}]);
    assert.match(f.sends.at(-1).message.text, /current time stays booked/);
    const originalLookup = f.ledger.messengerPatientReschedule;
    f.ledger.messengerPatientReschedule = async (route, page, sender, input) => {
      if (input.laterOn !== undefined) {
        assert.deepEqual(input, {service: "skin consultation", laterOn: 6});
        return {status: "no_later_slots", reference: "abcdef123456", version: timestamp};
      }
      return originalLookup(route, page, sender, input);
    };
    const [option, moreDays] = f.sends.at(-1).message.quick_replies;
    await messenger.processPayload(payload("later-saturday", "Could we shift my skin consultation a bit later? Saturday still works for me."));
    assert.match(f.sends.at(-1).message.text, /don’t see a later time.*still booked/i);
    assert.deepEqual(f.sends.at(-1).message.quick_replies.map(choice => choice.title), ["Other times", "Other days"]);
    assert.ok(option.title.length <= 20);
    const tap = (mid, senderId) => {
      const message = payload(mid, option.title, timestamp + 200);
      const [event] = message.entry[0].messaging;
      event.sender.id = senderId;
      event.message.quick_reply = {payload:option.payload};
      return message;
    };
    await messenger.processPayload(tap("another-patient", "8765432109"));
    assert.equal(calls.length, 1);
    assert.match(f.sends.at(-1).message.text, /expired or is unavailable/);
    await messenger.processPayload(tap("this-patient", sender));
    assert.equal(calls.length, 2);
    assert.equal(calls[1].slot, "2026-11-09T07:00:00.000Z");
    assert.match(f.sends.at(-1).message.text, /has moved to Monday, Nov 9.*3:00 PM Manila time/);
    assert.equal(f.sends.at(-1).message.quick_replies[0].payload, "ATTEND abcdef123456-" + (timestamp + 500));
    const more = payload("more-days", moreDays.title, timestamp + 300);
    more.entry[0].messaging[0].message.quick_reply = {payload: moreDays.payload};
    await messenger.processPayload(more);
    assert.deepEqual(calls[2], {reference:"abcdef123456", version:timestamp, otherDays:true});
    assert.equal(f.sends.at(-1).message.quick_replies.length, 1);
    await messenger.processPayload(payload("patient-options-tagalog", "Pwede po bang i-reschedule ang appointment ko?", timestamp + 400));
    assert.match(f.sends.at(-1).message.text, /Pumili ng bagong oras.*naka-book pa rin/is);
    const tagalogOptions = f.sends.at(-1).message.quick_replies;
    assert.equal(tagalogOptions.at(-1).title, "Ibang araw");
    const tagalogTap = payload("patient-confirm-tagalog", tagalogOptions[0].title, timestamp + 500);
    tagalogTap.entry[0].messaging[0].message.quick_reply = {payload:tagalogOptions[0].payload};
    await messenger.processPayload(tagalogTap);
    assert.match(f.sends.at(-1).message.text, /Inilipat na.*oras sa Manila/i);
    await messenger.processPayload(payload("patient-options-again", "Reschedule cleaning", timestamp + 600));
    await messenger.processPayload(payload("patient-more-in-english", "You got another time ?", timestamp + 700));
    assert.equal(calls.at(-1).otherDays, true);
    assert.match(f.sends.at(-1).message.text, /choose a new time/i);
    await messenger.processPayload(payload("patient-no-more", "You got another time ?", timestamp + 800));
    const choices = f.sends.at(-1).message;
    assert.match(choices.text, /current appointment is still booked/i);
    const label = [...f.turns.values()].at(-1).draft.rescheduleOptions[0].label;
    await messenger.processPayload(payload("patient-typed-choice", "Let's go for " + label, timestamp + 900));
    assert.equal(calls.at(-1).slot, "2026-11-09T07:00:00.000Z");
    assert.match(f.sends.at(-1).message.text, /has moved/i);
    await messenger.processPayload(payload("patient-inferred-options", "Reschedule cleaning", timestamp + 1000));
    const before = calls.length;
    await messenger.processPayload(payload("patient-acknowledges-options", "k", timestamp + 1050));
    assert.equal(calls.length, before);
    assert.match(f.sends.at(-1).message.text, /stays as it is/i);
    await messenger.processPayload(payload("patient-inferred-choice", "The one before dinner works for me", timestamp + 1100));
    assert.equal(calls.length, before, "A model-inferred choice must not move the booking");
    assert.match(f.sends.at(-1).message.text, /Did you mean.*tap that time to confirm/i);
    const accepted = payload("patient-inferred-confirmation", "Confirm that time", timestamp + 1200);
    accepted.entry[0].messaging[0].message.quick_reply = {
      payload: f.sends.at(-1).message.quick_replies[0].payload
    };
    await messenger.processPayload(accepted);
    assert.equal(calls.at(-1).slot, "2026-11-09T07:00:00.000Z");
    assert.equal(calls.length, before + 1);
    assert.equal(f.cases.size, 0);
  } finally {
    for (const [key, value] of [["RENDER_SERVICE_NAME", previousService], ["CLINIC_MESSENGER_RESCHEDULE_LOCATION", previousLocation]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("Harborlight answers treatment questions without starting a booking", async () => {
  const f = fixture(null, null, ({ message }) => {
    if (message === "What's the starting price for braces?") {
      return { intent: "answer", service: "Braces", reply: "I don’t have a starting price to share." };
    }
    return { intent: "handoff", handoffReason: "service_verification", service: "Braces",
      serviceNeedsCheck: true, bookingIntent: true, reply: "What date works for you?" };
  });
  f.route.status = "connected";
  f.route.location.messenger_facts = { services: "Cleaning", bookingMode: "requests" };
  const messenger = f.make({ pages: new Map([[pageId, { ...page, selfService: true }]]) });
  for (const [index, message] of ["What's the starting price for braces?",
    "Starting prices, typical ending prices, how many visits are needed, how long time from start to all teeth good",
    "I am just asking about the service"].entries()) {
    await messenger.processPayload(payload("braces-faq-" + index, message, timestamp + index * 100));
  }
  assert.match(f.sends[1].message.text, /treatment details.*price or timeline/);
  assert.equal(f.sends[2].message.text, "Got it. We can stick to the treatment details.");
  assert.doesNotMatch(f.sends[2].message.text, /\?/);
  assert.equal(f.cases.size, 0);
  assert.ok([...f.turns.values()].every(turn => !turn.draft.bookingActive));
  assert.match(f.modelInputs[0].messages[0].content, /Keep direct billing and reimbursement distinct/);
  assert.match(f.modelInputs[0].messages[0].content, /acknowledgment specific to that concern/);
});

test("Harborlight answers urgent availability and the visitor's contact follow-ups directly", async () => {
  const f = fixture(null, null, () => ({ intent: "answer", service: "Composite filling", reply: "Small fillings are ₱1,800." }));
  f.route.status = "connected";
  f.route.location.messenger_facts = { services: "Composite filling", bookingMode: "requests" };
  const messenger = f.make({ pages: new Map([[pageId, { ...page, selfService: true }]]) });
  for (const [index, message] of ["How much for Composite filling?", "Got any available ? It is pretty urgent",
    "Who do i contact? I am in Cebu center", "?", "You mean a hospital? They handle tooth issues?",
    "I have trouble breathing"].entries()) {
    await messenger.processPayload(payload("urgent-filling-" + index, message, timestamp + index * 100));
  }
  assert.match(f.sends[1].message.text, /nearby dental clinic.*today/);
  assert.match(f.sends[2].message.text, /dental clinic near you.*can’t verify who’s open/);
  assert.notEqual(f.sends[3].message.text, f.sends[2].message.text);
  assert.match(f.sends[4].message.text, /call a dental clinic/);
  assert.match(f.sends[5].message.text, /emergency department now/);
  assert.equal(f.cases.size, 1);
  assert.equal([...f.cases.values()][0].details.urgentSafetyAlert, true);
  assert.equal(f.modelInputs.length, 1);
});

test("Harborlight understands casual time confirmations without treating reactions as consent", async () => {
  const tuesday = Date.parse("2026-12-08T07:10:00Z");
  for (const affirmative of ["Yep", "yeps", "yepsss", "oh yeah", "yeah", "sure ok", "sure thing"]) {
    const f = fixture(null, null, () => ({ intent: "answer", service: "Cleaning", replyLanguage: "en",
      reply: "We do. Is there a specific day and time you’d like to come in?" }));
    f.route.status = "connected";
    f.route.location.timezone = "Asia/Manila";
    f.route.location.messenger_facts = {services: "Cleaning", bookingMode: "requests"};
    const messenger = f.make({ pages: new Map([[pageId, { ...page, selfService: true }]]) });
    try {
      const messages = ["Sure, got some teeth cleaning?", "Can do on Friday at 2?", "lol", affirmative,
        "Alex Example", "lol", "Yes"];
      for (const [index, message] of messages.entries()) {
        clock.now = tuesday + index * 100;
        await messenger.processPayload(payload("friday-two-" + index, message, clock.now));
        if (index < messages.length - 1) assert.equal(f.cases.size, 0, affirmative);
      }
      assert.match(f.sends[1].message.text, /Did you mean 2:00 PM on Friday/);
      assert.equal(f.sends[2].message.text, "No rush.");
      assert.match(f.sends[3].message.text, /name/, affirmative);
      assert.match(f.sends[4].message.text, /Friday.*2:00 PM.*Alex Example.*Would you like/);
      assert.equal(f.sends[5].message.text, "No rush.");
      assert.equal(f.cases.size, 1);
      assert.match([...f.cases.values()][0].details.requestedTime, /Friday.*2:00 PM/);
    } finally {
      clock.now = timestamp + 1000;
    }
  }
});

test("chat shorthand keeps a time, a refusal, and a separate visit distinct", async () => {
  const tuesday = Date.parse("2026-12-08T07:10:00Z");
  for (const [decline, confirm] of [["nah", "yepsss"], ["nonooh", "yep"], ["hindi po", "opo"],
    ["dili", "sakto"], ["ไม่ใช่ค่ะ", "ใช่ค่ะ"]]) {
    const f = fixture(null, null, () => {
      assert.fail("These context-specific replies should not need a model call");
    });
    f.route.status = "connected";
    f.route.location.timezone = "Asia/Manila";
    f.route.location.messenger_facts = { services: "Cleaning", bookingMode: "requests" };
    const messenger = f.make({ pages: new Map([[pageId, { ...page, selfService: true }]]) });
    let turn = 0;
    async function say(text) {
      clock.now = tuesday + 100 * ++turn;
      await messenger.processPayload(payload("chat-shorthand-" + turn, text, clock.now));
      const saved = [...f.turns.values()].at(-1).draft;
      return saved;
    }
    try {
      await say("Do you have any times Friday?");
      assert.match((await say("2")).reply, /Did you mean 2:00 PM on Friday/);
      assert.match((await say("me 2")).reply, /a visit for yourself too/);
      assert.match((await say("noh")).reply, /a different one/);
      assert.match((await say(decline)).reply, /What time would work better|Anong oras ang mas okay|Unsang orasa ang mas maayo/);
      assert.match((await say("3")).reply, /Did you mean 3:00 PM on Friday|Ang ibig mo bang sabihin ay 3:00 PM sa Friday|Pasabot nimo 3:00 PM sa Friday/);
      const preferred = await say(confirm);
      assert.equal(preferred.requestedClock, "3:00 PM");
      assert.equal(f.cases.size, 0);
      assert.equal(f.modelInputs.length, 0);
    } finally {
      clock.now = timestamp + 1000;
    }
  }
});

test("a casual refusal at review cannot be followed by a stale booking approval", async () => {
  const f = fixture(null, null, () => ({ intent: "answer", service: "Cleaning", replyLanguage: "en",
    reply: "We offer cleaning." }));
  f.route.status = "connected";
  f.route.location.timezone = "Asia/Manila";
  f.route.location.messenger_facts = { services: "Cleaning", bookingMode: "requests" };
  const messenger = f.make({ pages: new Map([[pageId, { ...page, selfService: true }]]) });
  const tuesday = Date.parse("2026-12-08T07:10:00Z");
  try {
    for (const [index, text] of ["Do you offer cleaning?", "Can do on Friday at 2?", "yep",
      "Alex Example", "nah", "Yes"].entries()) {
      clock.now = tuesday + index * 100;
      await messenger.processPayload(payload("decline-review-" + index, text, clock.now));
    }
    assert.match(f.sends[3].message.text, /Would you like me to send/);
    assert.match(f.sends[4].message.text, /leave it here/);
    assert.equal(f.cases.size, 0);
  } finally {
    clock.now = timestamp + 1000;
  }
});

test("polite acknowledgments preserve the time and separate booking consent", async () => {
  const f = fixture(null, null, () => assert.fail("An acknowledgment does not need a model decision"));
  f.route.status = "connected";
  f.route.location.timezone = "Asia/Manila";
  f.route.location.messenger_facts = { services: "Cleaning", bookingMode: "requests" };
  const messenger = f.make({ pages: new Map([[pageId, { ...page, selfService: true }]]) });
  const tuesday = Date.parse("2026-12-08T07:10:00Z");
  let turn = 0;
  async function say(text) {
    clock.now = tuesday + 100 * ++turn;
    await messenger.processPayload(payload("polite-ack-" + turn, text, clock.now));
    return [...f.turns.values()].at(-1).draft;
  }
  try {
    await say("Do you have any times Friday?");
    const closing = await say("Thanks");
    assert.equal(closing.reply, "You’re welcome.");
    const time = await say("2");
    assert.equal(time.pendingAction, "clarify_booking_clock");
    assert.equal(time.clockToConfirm, "2:00");
    const agreed = await say("ok, thanks");
    assert.equal(agreed.requestedClock, "2:00 PM");
    assert.equal(f.cases.size, 0);
    // Start another thread scenario with a known service and a pending review.
    const g = fixture(null, null, () => ({ intent: "answer", service: "teeth cleaning", replyLanguage: "en",
      reply: "We offer cleaning." }));
    g.route.status = "connected";
    g.route.location.timezone = "Asia/Manila";
    g.route.location.messenger_facts = { services: "Standard cleaning ₱1,500. Extended cleaning ₱2,500.", bookingMode: "requests" };
    const other = g.make({ pages: new Map([[pageId, { ...page, selfService: true }]]) });
    const messages = ["Do you offer cleaning?", "Can do on Friday at 2?", "yep", "Alex Example", "ok, thanks", "ok, thanks"];
    for (const [index, message] of messages.entries()) {
      clock.now = tuesday + 100 * index;
      await other.processPayload(payload("polite-review-" + index, message, clock.now));
      if (index === 3) {
        assert.equal(g.cases.size, 0);
        assert.equal([...g.turns.values()].at(-1).draft.pendingAction, "review_booking_request");
      }
    }
    assert.equal(g.cases.size, 1, JSON.stringify(g.sends.map(send => send.message.text)));
    const [request] = g.cases.values();
    assert.equal(request.kind, "booking.requested");
    assert.match(request.details.requestedTime, /Friday.*2:00 PM/);
  } finally {
    clock.now = timestamp + 1000;
  }
});

test("automatic Messenger booking tries approved choices only after consent", async () => {
  for (const scenario of ["booked", "unavailable", "disabled", "other thread", "second private thread"]) {
    const secondary = scenario === "second private thread";
    const reservationStatus = secondary ? "booked" : scenario;
    const f = fixture(null, null, () => ({ intent: "answer", reply: "We do. What day works?",
      service: "Cleaning", replyLanguage: "en" }));
    f.route.status = "connected";
    f.route.location.timezone = "Asia/Manila";
    f.route.location.messenger_facts = {services:"Standard cleaning ₱1,500.", address:"2 Great Street", bookingMode:"requests",
      ...(reservationStatus === "booked" && {bookingRules:"Cancellation policy: Message us at least 24 hours before your visit. There is no cancellation fee."}) };
    f.ledger.messengerAutoBookingAvailable = async (id, service) => {
      assert.notEqual(reservationStatus, "other thread");
      assert.equal(id, locationId);
      assert.equal(service, "Cleaning");
      return reservationStatus !== "disabled";
    };
    const attempts = [], confirmationResults = [];
    f.ledger.finishMessengerAutoBookingConfirmation = async (_route, key, turn, sent) => {
      confirmationResults.push({key, turn, sent});
    };
    f.ledger.reserveMessengerAutoBooking = async (_route, key, turn, details, primary, backup) => {
      attempts.push({ key, turn, details, primary, backup });
      return { status: reservationStatus, starts_at:"2026-12-11T07:00:00Z", timezone:"Asia/Manila",
        reference:key.slice(0, 12), version: clock.now };
    };
    const freshTestThread = outcomeKey("clinic_messenger_thread", accountId, locationId, pageId,
      reservationStatus === "other thread" || secondary ? "another sender" : sender);
    const privateThread = outcomeKey("clinic_messenger_thread", accountId, locationId, pageId, sender);
    const messenger = f.make({ automaticBooking: true, freshTestThread, resetOnlyTestThreads: secondary ? [privateThread] : [],
      pages: new Map([[pageId, {...page, selfService:true}]]) });
    const tuesday = Date.parse("2026-12-08T07:10:00Z");
    try {
      let last;
      const consent = reservationStatus === "booked" ? "Oh yeh I wanna book" : "Yes";
      const acknowledgment = ["disabled", "other thread"].includes(reservationStatus) ? "Thanks" : "ok, thanks";
      for (const [index, message] of ["Do you offer cleaning?", "Can do on Friday at 2?", "yep",
        "Alex Example", "Backup: 3 PM", acknowledgment, "Yes, and if i can cancel. But most likely i will really visit", consent].entries()) {
        clock.now = tuesday + index * 100;
        if (reservationStatus === "booked" && index === 4) {
          await messenger.processPayload(payload("conditional-before-backup",
            "Yes, and if i can cancel. But most likely i will really visit", clock.now - 1));
          assert.match(f.sends.at(-1).message.text, /24 hours.*Reply Yes to book your chosen time if it’s available/i);
          assert.equal(attempts.length, 0);
          assert.equal(f.cases.size, 0);
        }
        last = payload("auto-booking-" + index, message, clock.now);
        await messenger.processPayload(last);
        if (message !== consent) {
          assert.equal(attempts.length, 0);
          assert.equal(f.cases.size, 0);
        }
        if (index === 6) {
          const reply = f.sends.at(-1).message.text;
          assert.match(reply, reservationStatus === "booked" ? /24 hours.*no cancellation fee/i : /team can confirm any notice period or fee/i);
          assert.doesNotMatch(reply, /demo|you’re booked/i);
          assert.match(reply, ["disabled", "other thread"].includes(reservationStatus)
            ? /Reply Yes to send your request/ : /Reply Yes to book your first available choice/);
        }
      }
      await messenger.processPayload(last);
      if (reservationStatus === "disabled" || reservationStatus === "other thread") {
        assert.equal(attempts.length, 0);
      } else {
        assert.equal(attempts.length, 1);
        assert.equal(attempts[0].primary, "2026-12-11T14:00:00");
        assert.equal(attempts[0].backup, "2026-12-11T15:00:00");
        assert.equal(attempts[0].details.patientName, "Alex Example");
        assert.match(f.sends[reservationStatus === "booked" ? 5 : 4].message.text, /book your first available choice/);
      }
      if (reservationStatus === "booked") {
        assert.ok(confirmationResults.length);
        assert.ok(confirmationResults.every(result => result.sent && result.key === attempts[0].key));
        assert.equal(f.cases.size, 0, "The reservation already writes the Daily Action item");
        assert.match(f.sends.at(-1).message.text, /You’re booked.*3:00 PM/);
        assert.equal(f.sends.at(-1).message.quick_replies[0].title, "I plan to attend");
        assert.doesNotMatch(f.sends.at(-1).message.text, /backup/i);
        const [reservation] = attempts;
        const originalTime = reservation.details.requestedTime;
        f.cases.set(reservation.key, { event_key: reservation.key, account_id: accountId,
          location_id: locationId, kind: "booking.requested", details: reservation.details });
        f.touch({ action: "booked", appointment_at: "2026-12-11T07:00:00Z" });
        const offlineModel = f.make({ openaiKey: undefined,
          pages: new Map([[pageId, { ...page, selfService: true }]]) });
        await offlineModel.processPayload(payload("after-auto-directions", "Where are you located?", ++clock.now));
        assert.match(f.sends.at(-1).message.text, /2 Great Street/);
        assert.equal(f.cases.size, 1, "Directions do not need staff follow-up");
        await offlineModel.processPayload(payload("after-auto-change", "Can we move it to 4 PM?", ++clock.now));
        assert.match(f.sends.at(-1).message.text, /4 PM.*clinic team/i);
        assert.equal(attempts.length, 1);
        assert.equal(f.cases.get(reservation.key).details.requestedTime, originalTime);
      } else {
        assert.equal(f.cases.size, 1);
        assert.match(f.sends.at(-1).message.text, /Request sent.*confirmation/);
        if (reservationStatus === "unavailable") {
          assert.match(f.sends.at(-1).message.text, /Neither of those times is available for online booking/);
          assert.match(f.sends.at(-1).message.text, /What other time would work/);
        }
        assert.equal([...f.cases.values()][0].status, "AWAITING_CLINIC");
      }
    } finally {
      clock.now = timestamp + 1000;
    }
  }
});

test("one natural confirmation can include the reviewed time and a backup", async () => {
  const f = fixture(null, null, () => ({ intent: "answer", service: "Cleaning", reply: "We offer cleaning." }));
  f.route.status = "connected";
  f.route.location.timezone = "Asia/Manila";
  f.route.location.messenger_facts = { services: "Cleaning", hours: "Open daily 10:00 to 17:00", bookingMode: "requests" };
  const messenger = f.make({ pages: new Map([[pageId, { ...page, selfService: true }]]) });
  const start = Date.parse("2026-12-11T04:00:00Z");
  const messages = ["Can I book cleaning on Monday at 2 PM? My name is Claes Testson.",
    "Do I reply Yes or Backup? I want both. I can book for 2 pm, and add a backup for 3 pm. Ok?"];
  try {
    for (const [index, message] of messages.entries()) {
      clock.now = start + index * 100;
      await messenger.processPayload(payload("compound-consent-" + index, message, clock.now));
    }
    assert.equal(f.cases.size, 1);
    const [request] = f.cases.values();
    assert.match(request.details.requestedTime, /Monday, December 14, 2026 at 2 PM/i);
    assert.match(request.details.backupRequestedTime, /Monday, December 14, 2026 at 3 PM/i);
    assert.match(f.sends.at(-1).message.text, /Request sent/);
    assert.doesNotMatch(f.sends.at(-1).message.text, /Is there a backup/);
  } finally {
    clock.now = timestamp + 1000;
  }
});

test("a braces inquiry can become an automatic consultation without booking the wrong service", async () => {
  const attempts = [];
  const f = fixture(null, null, () => ({ intent: "booking", service: "braces", requestedDay: "Tuesday",
    requestedClock: "2:00 PM", replyLanguage: "en", reply: "I can help." }));
  f.route.status = "connected";
  f.route.location.timezone = "Asia/Manila";
  f.route.location.messenger_facts = { services: "Consultation: ₱500.\n• Braces — free consultation dropin", bookingMode: "requests" };
  f.ledger.messengerAutoBookingAvailable = async (_id, service) => service === "Consultation";
  f.ledger.finishMessengerAutoBookingConfirmation = async () => {};
  f.ledger.reserveMessengerAutoBooking = async (_route, key, _turn, details, primary) => {
    attempts.push({ details, primary });
    return { status: "booked", starts_at: "2026-12-15T06:00:00Z", timezone: "Asia/Manila",
      reference: key.slice(0, 12), version: clock.now };
  };
  const freshTestThread = outcomeKey("clinic_messenger_thread", accountId, locationId, pageId, sender);
  const messenger = f.make({ automaticBooking: true, freshTestThread,
    pages: new Map([[pageId, { ...page, selfService: true }]]) });
  const start = Date.parse("2026-12-13T04:00:00Z");
  let index = 0;
  async function say(message) {
    clock.now = start + index * 100;
    await messenger.processPayload(payload("consultation-review-" + index++, message, clock.now));
    return f.sends.at(-1).message.text;
  }
  try {
    assert.match(await say("Can I book braces on Tuesday at 2:00 PM? My name is Eric Diaz."), /^Braces ·/);
    assert.match(await say("Yes, or can i book it directly with you now?"), /clinic will confirm/);
    assert.match(await say("Yes ok, but it is just consultation, right?"), /just a consultation about braces.*book it here/i);
    assert.deepEqual(attempts, []);
    assert.equal(f.cases.size, 0);
    assert.match(await say("Yes ok, but it is just consultation, right?"), /You’re booked for consultation/i);
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].details.service, "Consultation");
    assert.equal(attempts[0].details.patientName, "Eric Diaz");
    assert.equal(attempts[0].primary, "2026-12-15T14:00:00");
  } finally {
    clock.now = timestamp + 1000;
  }
});

test("an enabled cleaning rule overrides a mistaken verification flag and books only the corrected name", async () => {
  for (const enabled of [true, false]) {
    const f = fixture(null, null, () => ({ intent:"booking", service:"dental cleaning", serviceNeedsCheck:true,
      requestedDay:"Tuesday", requestedClock:"10 AM", replyLanguage:"en", reply:"I can help." }));
    f.route.status = "connected";
    f.route.location.timezone = "Asia/Manila";
    f.route.location.messenger_facts = { services:"Dental cleaning: standard ₱1,500.", bookingMode:"requests" };
    const reservations = [];
    f.ledger.messengerAutoBookingAvailable = async (location, service) => {
      assert.equal(location, locationId);
      assert.equal(service, "dental cleaning");
      return enabled;
    };
    f.ledger.finishMessengerAutoBookingConfirmation = async () => {};
    f.ledger.reserveMessengerAutoBooking = async (_route, key, _turn, details, primary) => {
      reservations.push({details, primary});
      return {status:"booked", starts_at:"2026-12-15T02:00:00Z", timezone:"Asia/Manila",
        reference:key.slice(0,12), version:clock.now};
    };
    const freshTestThread = outcomeKey("clinic_messenger_thread", accountId, locationId, pageId, sender);
    const messenger = f.make({ automaticBooking:true, freshTestThread, pages:new Map([[pageId, {...page, selfService:true}]]) });
    try {
      clock.now = Date.parse("2026-12-13T06:00:00Z");
      let index = 0;
      async function say(text) {
        await messenger.processPayload(payload("cleaning-corrected-name-" + index++, text, ++clock.now));
        return f.sends.at(-1).message.text;
      }
      assert.match(await say("Can I book a dental cleaning on Tuesday at 10 AM?"), /full name/);
      assert.match(await say("I need to change the time"), /we’re planning, or a booking you already have/);
      assert.match(await say("Eden First Name"), /Eden First Name/);
      const review = await say("Ah sorry, got the name wrong. Should be Eden Corrected Name");
      assert.match(review, /Tuesday, December 15, 2026 at 10 AM · Eden Corrected Name/);
      assert.doesNotMatch(review, /Eden First Name/);
      assert.match(review, enabled ? /book that time if it’s available/ : /send it to the clinic/);
      assert.deepEqual(reservations, []);
      assert.equal(f.cases.size, 0);
      assert.match(await say("Yes"), enabled ? /You’re booked/ : /Request sent/);
      if (enabled) {
        assert.equal(reservations.length, 1);
        assert.equal(reservations[0].details.patientName, "Eden Corrected Name");
        assert.equal(reservations[0].primary, "2026-12-15T10:00:00");
      } else {
        assert.equal(reservations.length, 0);
        assert.equal([...f.cases.values()][0].details.patientName, "Eden Corrected Name");
      }
    } finally {
      clock.now = timestamp + 1000;
    }
  }
});

test("a backup sent after a staff request never retries automatic booking", async () => {
  const f = fixture(null, null, ({ message }) => message === "Can you check?"
    ? new Response(null, { status: 503 })
    : { intent:"answer", service:"Cleaning", reply:"We offer cleaning.", replyLanguage:"en" });
  f.route.status = "connected";
  f.route.location.timezone = "Asia/Manila";
  f.route.location.messenger_facts = { services:"Cleaning", hours:"Open daily 10:00 to 17:00", bookingMode:"requests" };
  const freshTestThread = outcomeKey("clinic_messenger_thread", accountId, locationId, pageId, sender);
  f.ledger.messengerAutoBookingAvailable = async () => true;
  let attempts = 0;
  f.ledger.reserveMessengerAutoBooking = async () => { attempts++; return { status:"unavailable" }; };
  const messenger = f.make({ automaticBooking:true, freshTestThread, pages:new Map([[pageId, {...page, selfService:true}]]) });
  const tuesday = Date.parse("2026-12-08T07:10:00Z");
  try {
    for (const [index, text] of ["Do you offer cleaning?", "Can do Friday at 2?", "Yep", "Eden Beta Test", "Yes"].entries()) {
      clock.now = tuesday + index * 100;
      await messenger.processPayload(payload("late-backup-" + index, text, clock.now));
    }
    assert.doesNotMatch(f.sends[3].message.text, /backup/i);
    assert.match(f.sends[4].message.text, /Is there a backup time/);
    assert.equal(attempts, 1);
    assert.equal(f.cases.size, 1);
    const submitted = [...f.turns.values()].at(-1);
    assert.equal(submitted.draft.tryAutoBooking, undefined);
    // Older persisted drafts may still carry this field.
    submitted.draft.tryAutoBooking = true;
    clock.now += 100;
    await messenger.processPayload(payload("late-backup-after-request", "Sure a reserve time at 3 same day works!", clock.now));
    assert.match(f.sends.at(-1).message.text, /added.*3 PM.*backup/);
    assert.equal(attempts, 1);
    assert.equal(f.cases.size, 1);
    [...f.turns.values()].at(-1).draft.tryAutoBooking = true;
    clock.now += 100;
    await messenger.processPayload(payload("late-backup-provider-failure", "Can you check?", clock.now));
    assert.equal(attempts, 1);
    assert.equal(f.cases.size, 1);
  } finally {
    clock.now = timestamp + 1000;
  }
});

test("an incomplete AI reply preserves a dated availability question without sending it to staff", async () => {
  const f = fixture(null, null, () => ({ intent: "answer", reply: "" }));
  f.route.status = "connected";
  f.route.location.timezone = "Asia/Manila";
  f.route.location.messenger_facts = { services: "Whitening: ₱5,000 for take-home trays.", bookingMode: "requests" };
  const messenger = f.make({ pages: new Map([[pageId, { ...page, selfService: true }]]) });
  const wednesday = Date.parse("2026-12-09T04:49:32Z");
  const messages = [
    "Thursday, December 10 at 3:00 PM Cebu time...you got anything available then? Teeth whitening",
    "Eden Whitening Test",
    "Yes"
  ];
  try {
    for (const [index, message] of messages.entries()) {
      clock.now = wednesday + index * 100;
      await messenger.processPayload(payload("dated-availability-" + index, message, clock.now));
      if (index < 2) assert.equal(f.cases.size, 0);
      if (index === 0) assert.match(f.sends.at(-1).message.text, /clinic to check Thursday, December 10, 2026 at 3:00 PM.*full name/);
      if (index === 1) assert.match(f.sends.at(-1).message.text, /3:00 PM.*teeth whitening.*Would you like/is);
    }
    assert.equal(f.cases.size, 1);
    const [request] = f.cases.values();
    assert.equal(request.kind, "booking.requested");
    assert.match(request.details.service, /teeth whitening/i);
    assert.equal(request.details.requestedTime, "Thursday, December 10, 2026 at 3:00 PM");
    assert.equal(f.modelInputs.length, 1);
  } finally {
    clock.now = timestamp + 1000;
  }
});

test("prices take priority over scheduling even after the visitor mentions a day", async () => {
  const f = fixture(null, null, ({ message }) => ({
    intent: "booking", service: "root canal", requestedDay: "Monday", requestedClock: "3 PM", replyLanguage: "en",
    reply: message.includes("consultation") ? "The consultation costs ₱500. What time works best that day?" :
      "I don’t have a root canal price here. What date works for you?"
  }));
  f.route.status = "connected";
  f.route.location.timezone = "Asia/Manila";
  f.route.location.messenger_facts = { services: "Consultation: ₱500.", bookingMode: "requests" };
  const messenger = f.make({ pages: new Map([[pageId, { ...page, selfService: true }]]) });
  const messages = [
    "I saw root canal on your website, can you check?",
    "Monday, but need to know the prices first",
    "Yeh but what prices for consultation etc? I need to know that before I book"
  ];
  for (const [index, message] of messages.entries()) {
    await messenger.processPayload(payload("prices-before-booking-" + index, message, timestamp + index));
    const reply = f.sends.at(-1).message.text;
    assert.doesNotMatch(reply, /What (?:time|date)/);
    assert.match(reply, index === 2 ? /consultation costs ₱500/ : /don’t have a root canal price/);
  }
  assert.equal(f.cases.size, 0);
});

test("Messenger carries a spoken hour across the date turn and saves a relative backup", async () => {
  const f = fixture(null, null, () => ({
    intent: "answer", service: "Skin consultation", reply: "A skin consultation is ₱800. We’re open tomorrow.", replyLanguage:"en"
  }));
  f.route.status = "connected";
  f.route.location.timezone = "Asia/Manila";
  f.route.location.messenger_facts = { services:"Skin consultation: ₱800.",
    hours:"Monday to Saturday, 10:00 AM to 6:00 PM Manila time. Closed Sunday.", bookingMode:"requests" };
  const messenger = f.make({ pages: new Map([[pageId, {...page, selfService:true}]]) });
  const sunday = Date.parse("2026-12-13T07:10:00Z");
  let index = 0;
  async function say(text) {
    clock.now = sunday + index * 100;
    await messenger.processPayload(payload("spoken-hour-isla-" + index++, text, clock.now));
    return f.sends.at(-1).message.text;
  }
  try {
    assert.match(await say("How much for skin consultation? Are you open tomorrow?"), /₱800/);
    assert.match(await say("2 o clock"), /which date/i);
    assert.match(await say("Tomorrow"), /2:00 PM on Monday, December 14, 2026/);
    assert.match(await say("Yes"), /full name/i);
    assert.match(await say("Alex Example"), /send it to the clinic/i);
    assert.match(await say("Yes"), /backup time/i);
    assert.match(await say("One hour later"), /added.*3:00 PM.*backup/i);
    assert.match(await say("When will I get a confirmation?"), /clinic team has your request.*check availability and reply here in Messenger/i);
    assert.equal(f.cases.size, 1);
    assert.match([...f.cases.values()][0].details.backupRequestedTime, /December 14, 2026 at 3:00 PM/);
  } finally {
    clock.now = timestamp + 1000;
  }
});

test("a Messenger request stays open for directions, time changes and optional reminders after Yes", async () => {
  const f = fixture(null, null, ({ message }) => ({
    intent: "answer", service: "Dental X-ray", replyLanguage: "en",
    reply: message.includes("Great Street") ? "You’ll find us at 2 Great Street." : "I can help with a dental X-ray."
  }));
  f.route.status = "connected";
  f.route.location.timezone = "Asia/Manila";
  f.route.location.messenger_facts = {
    services: "Dental X-ray: ₱600 per image.", address: "2 Great Street", bookingMode: "requests"
  };
  const calls = [];
  f.ledger.setAppointmentReminder = async (...args) => { calls.push(args); return true; };
  const messenger = f.make({
    pages: new Map([[pageId, { ...page, selfService: true }]]), appointmentReminders: { channels: ["email"] }
  });
  const start = Date.parse("2026-12-09T05:00:00Z");
  const messages = [
    "I’d like to book a Dental X-ray on Thursday, December 10 at 2 PM Cebu time. My name is Berth Example.",
    "Yes",
    "Ok",
    "Ah! Can I change from 2 a clock to 3 pm?",
    "Email reminders: berth@example.test"
  ];
  try {
    for (const [index, message] of messages.entries()) {
      clock.now = start + index * 100;
      await messenger.processPayload(payload("book-then-follow-up-" + index, message, clock.now));
      const reply = f.sends.at(-1).message.text;
      if (index === 0) {
        assert.match(reply, /Would you like/);
        assert.doesNotMatch(reply, /email|phone/i);
      }
      if (index === 1) assert.match(reply, /Request sent[\s\S]*Want reminders/);
      if (index === 3) assert.match(reply, /3 pm.*clinic team/i);
      if (index === 4) assert.match(reply, /Email reminders are on once the clinic confirms/);
    }
    assert.equal(f.cases.size, 1);
    const [request] = f.cases.values();
    assert.match(request.details.requestedTime, /3 pm/i);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].slice(1, 6), [pageId, sender, request.event_key, "email", "berth@example.test"]);
    const offlineModel = f.make({ pages: new Map([[pageId, { ...page, selfService: true }]]), openaiKey: undefined });
    await offlineModel.processPayload(payload("book-then-directions", "Where are you located?", ++clock.now));
    assert.match(f.sends.at(-1).message.text, /2 Great Street/);
  } finally {
    clock.now = timestamp + 1000;
  }
});


test("test controls recover on a new message after Meta rejects a send", async () => {
  const f = fixture();
  const warnings = [];
  f.route.status = "connected";
  const freshTestThread = outcomeKey("clinic_messenger_thread", accountId, locationId, pageId, sender);
  const messenger = f.make({
    pages: new Map([[pageId, { ...page, selfService: true }]]), freshTestThread,
    logger: { warn: (...args) => warnings.push(args) }
  });
  f.failSend();
  await messenger.processPayload(payload("failed-test-controls", "Eden test controls"));
  assert.equal([...f.turns.values()].at(-1).state, "needs_review");
  assert.equal(warnings.at(-1)[1].httpStatus, 503);
  f.failSend(false);
  await messenger.processPayload(payload("typed-reset", "Start fresh test", timestamp + 100));
  assert.match(f.sends.at(-1).message.text, /Fresh test started/);
  assert.equal([...f.turns.values()].at(-1).state, "sent");
  assert.equal(f.modelInputs.length, 0);
  assert.equal(f.cases.size, 0);
});

test("Harborlight handles a later time outside the saved hours without losing an unconfirmed draft", async () => {
  const f = fixture(null, null, ({ message }) => {
    if (message === "Hi, can i book some cleaning on Monday at 4 pm?") {
      return { intent:"booking", service:"Cleaning", requestedDay:"Monday", requestedClock:"4 pm",
        replyLanguage:"en", reply:"Sure." };
    }
    return new Response(null, { status:503 });
  });
  f.route.status = "connected";
  f.route.location.timezone = "Asia/Manila";
  f.route.location.messenger_facts = {
    services:"Cleaning", hours:"Open daily, 10:00 a.m.–5:00 p.m. Cebu time.", bookingMode:"requests"
  };
  f.ledger.messengerAutoBookingAvailable = async () => true;
  let reserved;
  f.ledger.finishMessengerAutoBookingConfirmation = async () => {};
  f.ledger.reserveMessengerAutoBooking = async (_route, key, _turn, details, primary, backup) => {
    reserved = { details, primary, backup };
    return { status:"booked", starts_at:"2026-12-14T07:00:00Z", timezone:"Asia/Manila",
      reference:key.slice(0,12), version:clock.now };
  };
  const freshTestThread = outcomeKey("clinic_messenger_thread", accountId, locationId, pageId, sender);
  const messenger = f.make({ automaticBooking:true, freshTestThread,
    pages:new Map([[pageId, {...page, selfService:true}]]) });
  const friday = Date.parse("2026-12-11T09:27:00Z");
  let i = 0;
  async function say(message) {
    clock.now = friday + i * 100;
    await messenger.processPayload(payload("opening-hours-" + i++, message, clock.now));
    return f.sends.at(-1).message.text;
  }
  try {
    assert.match(await say("Hi, can i book some cleaning on Monday at 4 pm?"), /full name/);
    const review = await say("Claes Testson");
    assert.match(review, /4 pm.*Would you like/i);
    assert.doesNotMatch(review, /Backup: 4 PM/i);
    assert.match(await say("Backup: 4 PM"), /different future time/);
    assert.match(await say("Ah, by the way, can I do cleaning at 6 pm instead?"),
      /closed at 6(?::00)? pm.*5:00 p\.m\..*keep 4 pm/i);
    assert.equal([...f.turns.values()].at(-1).draft.requestedClock, "4 pm");
    assert.match(await say("Backup: 6 PM"), /closed at 6 pm/i);
    assert.match(await say("Can I do cleaning at 3 pm instead?"),
      /Monday, December 14, 2026 at 3(?::00)? pm.*(?:Would you like me to|Should I) (?:go ahead and )?book/i);
    assert.equal(reserved, undefined);
    assert.equal(f.cases.size, 0);
    assert.match(await say("Yes"), /You’re booked/);
    assert.equal(reserved.primary, "2026-12-14T15:00:00");
    assert.equal(reserved.backup, null);
  } finally {
    clock.now = timestamp + 1000;
  }
});

test("keeps a corrected morning time and the active intake through an older appointment reminder", async () => {
  const f = fixture(null, null, () => ({ intent: "booking", service: "Cleaning", reply: "I can help.", replyLanguage: "en" }));
  f.route.status = "connected";
  f.route.location.timezone = "Asia/Manila";
  f.route.location.messenger_facts = { services: "Cleaning", hours: "Open daily 10:00 to 17:00", bookingMode: "requests" };
  f.ledger.claimMessengerDelivery = async () => ({ account_id: accountId, location_id: locationId, page_id: pageId,
    sender_id: sender, event_key: "a".repeat(64), version: timestamp, kind: "reminder", service: "braces",
    appointment_at: "2026-12-15T06:00:00Z", timezone: "Asia/Manila" });
  f.ledger.messengerDeliveryStillDue = async () => true;
  f.ledger.resolveMessengerDelivery = async (_, state) => assert.equal(state, "sent");
  const messenger = f.make({ pages: new Map([[pageId, { ...page, selfService: true }]]),
    resolveSelfServicePage: async () => ({ ...page, selfService: true }), getStoredPageToken: async () => "page-key" });
  try {
    clock.now = Date.parse("2026-12-13T06:00:00Z");
    let turn = 0;
    async function say(text) {
      await messenger.processPayload(payload("corrected-morning-" + turn++, text, ++clock.now));
      return f.sends.at(-1).message.text;
    }
    await say("Can I book a cleaning?");
    assert.match(await say("Tuesday at 10"), /Did you mean 10:00 AM on Tuesday, December 15, 2026/);
    assert.match(await say("10 pm"), /closed at 10 pm/i);
    assert.match(await say("Oh, I meant 10 am"), /full name/);
    const draft = [...f.turns.values()].at(-1);
    await messenger.deliverAppointment(locationId, "2026-12-01T00:00:00Z");
    assert.match(f.sends.at(-1).message.text, /braces appointment/);
    assert.equal([...f.turns.values()].at(-1), draft);
    assert.match(await say("Eden Morning Test"), /^Cleaning · Tuesday, December 15, 2026 at 10 am · Eden Morning Test/i);
    assert.equal(f.cases.size, 0);
  } finally {
    clock.now = timestamp + 1000;
  }
});

test("Harborlight replay separates walk-ins, checks the revised Monday, and accepts natural consent", async () => {
  for (const consent of ["Yep please", "Yep, please!", "Yes for chrissake i said yes, let us book", "Heck yeah!",
    "yess", "I said yes already 😉", "? of course"]) {
    const f = fixture(null, null, () => ({ intent: "booking", service: "cleaning", requestedDay: "Monday",
      requestedClock: "6 pm", replyLanguage: "en", reply: "You can drop by at 4!" }));
    f.route.status = "connected";
    f.route.location.timezone = "Asia/Manila";
    f.route.location.messenger_facts = { services: "Cleaning", bookingMode: "requests",
      hours: "Open daily, 10:00 a.m.–5:00 p.m. Cebu time.",
      bookingRules: "Message us for a preferred date and time. Walk-ins for consultations and cleaning are accepted daily 10 a.m.–3 p.m., subject to availability. Online rescheduling closes 24 hours before the visit." };
    const attempts = [];
    f.ledger.messengerAutoBookingAvailable = async () => true;
    f.ledger.finishMessengerAutoBookingConfirmation = async () => {};
    f.ledger.reserveMessengerAutoBooking = async (_route, key, _turn, _details, primary) => {
      attempts.push(primary);
      return { status: "booked", starts_at: "2026-12-14T08:00:00Z", timezone: "Asia/Manila",
        reference: key.slice(0, 12), version: clock.now };
    };
    const freshTestThread = outcomeKey("clinic_messenger_thread", accountId, locationId, pageId, sender);
    const messenger = f.make({ automaticBooking: true, freshTestThread,
      pages: new Map([[pageId, { ...page, selfService: true }]]) });
    const start = Date.parse("2026-12-11T10:35:00Z");
    let index = 0;
    async function say(message) {
      clock.now = start + index * 100;
      await messenger.processPayload(payload("revised-Monday-" + index++, message, clock.now));
      return f.sends.at(-1).message.text;
    }
    try {
      assert.match(await say("Hey, when you open today? Can i drop by?"), /^Hey!.*5:00 p\.m.*walk-ins.*3 p\.m/i);
      assert.match(await say("I can drop by at 4 today?"), /walk-ins wrap up at 3 p\.m/i);
      assert.match(await say("So you got dropin around 4 pm? Maybe i drop by at 15.30"), /Neither of those times/);
      assert.equal(f.modelInputs.length, 0);
      if (consent === "Heck yeah!") {
        assert.match(await say("Or maybe I can book Cleaning on Monday at 6 pm instead"), /closed at 6 pm/i);
        assert.match(await say("Monday at 18,"), /5:00 p\.m.*when we close/i);
        assert.match(await say("Monday at 16"), /did you mean Monday, December 14 at 4 pm/i);
      } else {
        assert.match(await say("Or maybe I can book Cleaning on Monday at 6 pm instead"), /closed at 6 pm/i);
        assert.match(await say("Ok, 5 pm on monday"), /5:00 p\.m.*when we close.*earlier/i);
        assert.match(await say("Ok, 4 pm can work"), /did you mean Monday, December 14 at 4 pm/i);
      }
      assert.match(await say("Yessir!"), /full name/);
      assert.match(await say("Doris Decker"), /^Cleaning · Monday, December 14, 2026 at 4 pm · Doris Decker\. Would you like/i);
      assert.match(await say("Okay"), /Just checking, should I book/);
      assert.match(await say("Heck yeah?"), /Should I go ahead and book that time/);
      assert.deepEqual(attempts, []);
      assert.equal(f.cases.size, 0);
      assert.match(await say(consent), /You’re booked.*4:00 PM.*See you then! 🙂/);
      assert.deepEqual(attempts, ["2026-12-14T16:00:00"]);
    } finally {
      clock.now = timestamp + 1000;
    }
  }
});

const serviceRegressionClinics = [
  {
    clinic: "Demo dental practice",
    facts: "Cleaning: starting at ₱1,500; extended ₱2,500 if the dentist recommends extra time.\nWhitening: ₱5,000.",
    priceQuestion: "How much for dental cleaning if I come Tuesday at 2 PM?",
    quote: "Cleaning starts at ₱1,500.",
    price: /starting at ₱1,500; extended ₱2,500 if the dentist recommends extra time/i,
    otherPrice: /5,?000/,
    quoteFromFacts: true,
    requestedService: "dental cleaning",
    service: "Cleaning"
  },
  {
    clinic: "Demo community hospital",
    facts: "Abdominal ultrasound: ₱1,800–₱2,400.\nPelvic ultrasound: ₱2,800.",
    priceQuestion: "What is the price range for an abdominal ultrasound?",
    quote: "Abdominal ultrasound costs ₱1,800–₱2,400.",
    price: /1,?800\s*(?:[–—-]|to|and)\s*(?:₱\s*|PHP\s*)?2,?400/i,
    otherPrice: /2,?800/,
    requestedService: "abdomen ultrasound",
    service: "Abdominal ultrasound",
    modelService: "Ultrasound",
    ambiguous: {
      text: "Please book an ultrasound on Tuesday at 2 PM.",
      choices: ["Abdominal ultrasound", "Pelvic ultrasound"]
    }
  },
  {
    clinic: "Demo aesthetics clinic",
    facts: "Laser hair removal: from ₱1,200 per session.\nLaser resurfacing: ₱6,000.\n• Glow Reset facial — ₱2,100.",
    priceQuestion: "How much is laser hair removal?",
    quote: "Laser hair removal starts at ₱1,200 per session.",
    price: /(?:start(?:s|ing)?(?: at| from)?|from|minimum)[^\d]{0,25}1,?200.{0,30}(?:per|a|each) session/i,
    otherPrice: /6,?000|2,?100/,
    requestedService: "laser hair removal",
    service: "Laser hair removal",
    ambiguous: {
      text: "Please book a laser treatment on Tuesday at 2 PM.",
      choices: ["Laser hair removal", "Laser resurfacing"]
    }
  },
  {
    clinic: "Demo dermatology clinic with a custom service",
    facts: "• Glow Reset facial — ₱2,100.\nSkin consultation: ₱800.",
    priceQuestion: "How much for the Glow Reset facial?",
    quote: "The Glow Reset facial costs ₱2,100.",
    price: /(?:₱\s*|PHP\s*)2,?100/i,
    otherPrice: /800/,
    requestedService: "glow reset facal",
    service: "Glow Reset facial"
  }
];

async function exerciseServiceRegressions(t, liveKey = "") {
  for (const scenario of serviceRegressionClinics) {
    await t.test(scenario.clinic, async () => {
      const warnings = [];
      const f = fixture(null, null, async ({ message }, body) => {
        if (liveKey) {
          const response = await fetch("https://api.openai.com/v1/chat/completions", {
            method: "POST",
            headers: { Authorization: "Bearer " + liveKey, "Content-Type": "application/json" },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(20000)
          });
          if (!response.ok) warnings.push("Model API returned HTTP " + response.status);
          return response;
        }
        if (message === scenario.priceQuestion) {
          // Deliberately over-eager draft: the booking controller should still keep pricing in chat.
          return { intent: "booking", reply: scenario.quote +
            " What time works for you? Would you like to proceed with the request for Tuesday at 2 PM?", service: scenario.service,
            requestedDay: "Tuesday", requestedClock: "2 PM", replyLanguage: "en" };
        }
        if (message === scenario.ambiguous?.text) {
          assert.fail("The booking handler should clarify the shared service label before asking the model");
        }
        return { intent: "booking", reply: "I can help with that.", service: scenario.modelService || scenario.service,
          serviceSelected: true, requestedDay: "Tuesday, November 10", requestedClock: "2 PM", replyLanguage: "en" };
      });
      f.route.status = "connected";
      f.route.location.timezone = "Asia/Manila";
      f.route.location.messenger_facts = { services: scenario.facts, bookingMode: "requests", currency: "PHP",
        hours: "Daily 9:00 AM to 5:00 PM" };
      const automaticAttempts = [];
      f.ledger.messengerAutoBookingAvailable = async () => false;
      f.ledger.reserveMessengerAutoBooking = async (...args) => {
        automaticAttempts.push(args);
        return { status: "disabled" };
      };
      const messenger = f.make({
        pages: new Map([[pageId, { ...page, clinicName: scenario.clinic, selfService: true }]]),
        freshTestThread: outcomeKey("clinic_messenger_thread", accountId, locationId, pageId, sender),
        automaticBooking: true,
        logger: { warn: message => warnings.push(message) }
      });
      let turn = 0;
      const say = async message => {
        const before = f.sends.length;
        clock.now = timestamp + 1000 + turn * 100;
        await messenger.processPayload(payload("services-regression-" + turn++, message, clock.now));
        assert.deepEqual(warnings, []);
        assert.equal(f.sends.length, before + 1);
        return f.sends.at(-1).message.text;
      };

      try {
        if (scenario.ambiguous) {
          const clarification = await say(scenario.ambiguous.text);
          for (const choice of scenario.ambiguous.choices) {
            assert.ok(clarification.toLowerCase().includes(choice.toLowerCase()), clarification);
          }
          assert.match(clarification, /\?/);
          assert.match(await say("Yes"), /Which should I put on the request/i);
          assert.equal(f.cases.size, 0);
        }

        const price = await say(scenario.priceQuestion);
        assert.match(price, scenario.price);
        if (scenario.quoteFromFacts) assert.equal(f.modelInputs.length, 0);
        assert.doesNotMatch(price, scenario.otherPrice);
        assert.doesNotMatch(price, /what (?:day|date|time)|full name|send.*clinic|proceed with the request/i);
        assert.equal(f.cases.size, 0);

        const review = await say("Please book " + scenario.requestedService +
          " on Tuesday, November 10 at 2 PM. My name is Alex Example.");
        assert.ok(review.toLowerCase().includes(scenario.service.toLowerCase()), review);
        assert.equal(f.cases.size, 0);
        const receipt = await say("Yes, please.");
        assert.match(receipt, /request sent|clinic.*confirm/i);
        const [request] = f.cases.values();
        assert.equal(f.cases.size, 1);
        assert.equal(request.kind, "booking.requested");
        assert.equal(request.status, "AWAITING_CLINIC");
        assert.equal(request.details.service.toLowerCase(), scenario.service.toLowerCase());
        assert.match(request.details.requestedTime, /November 10, 2026 at 2(?::00)? PM/i);
        assert.equal(request.details.patientName, "Alex Example");
        assert.deepEqual(automaticAttempts, []);
      } finally {
        clock.now = timestamp + 1000;
      }
    });
  }
}

test("Messenger service regressions with scripted model drafts", t => exerciseServiceRegressions(t));

async function exerciseIslaScheduling(t, liveKey = "") {
  const originalTime = clock.now;
  const makeScenario = (fallback, options = {}) => {
    const f = fixture(null, null, async (input, body) => {
      if (!liveKey) return fallback(input);
      const response = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: { Authorization: "Bearer " + liveKey, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(8000)
      });
      assert.ok(response.ok, "Model API returned HTTP " + response.status);
      return response;
    });
    f.route.status = "connected";
    f.route.location.timezone = "Asia/Manila";
    f.route.location.messenger_facts = {
      services: "Skin consultation: ₱800.\nLaser hair removal: from ₱1,200 per session for small areas.",
      hours: "Monday to Saturday, 10 AM to 6 PM Manila time. Closed Sunday.",
      bookingMode: "requests", currency: "PHP"
    };
    const messenger = f.make({ pages: new Map([[pageId, { ...page, selfService: true }]]), ...options });
    let sequence = 0;
    const say = async (text, reply) => {
      const event = payload("isla-scheduling-" + sequence++, text, ++clock.now);
      if (reply) event.entry[0].messaging[0].message.quick_reply = { payload: reply };
      await messenger.processPayload(event);
      return f.sends.at(-1).message;
    };
    return { f, say };
  };
  try {
    clock.now = Date.parse("2026-12-19T03:30:00Z");
    await t.test("a change of mind replaces the offered time before consent", async () => {
      const { f, say } = makeScenario(() => ({
        intent: "booking", service: "Skin consultation", requestedDay: "Tuesday, December 22",
        requestedClock: "2 PM", replyLanguage: "en", reply: "What time works?"
      }));
      const review = await say("I’d like to book a skin consultation Tuesday, December 22 at 2 PM. My name is Casey Testperson.");
      assert.match(review.text, /2(?::00)? PM.*Casey Testperson/is);
      assert.equal(f.cases.size, 0);
      assert.match((await say("Actually, could we do 3 PM instead, on the same day?")).text, /3(?::00)? PM.*Casey Testperson/is);
      assert.equal(f.cases.size, 0);
      await say("k");
      assert.equal(f.cases.size, 0);
      await say("Yes, please send it.");
      assert.equal(f.cases.size, 1);
      const booking = [...f.cases.values()][0];
      assert.equal(booking.kind, "booking.requested");
      assert.match(booking.details.requestedTime, /December 22, 2026 at 3(?::00)? PM/i);
      await say("Yes, please send it.");
      assert.equal(f.cases.size, 1);
    });

    for (const [language, correction, approval, approvalPrompt] of [
      ["English", "Actually, could we do 4:30 PM that same day instead?", "Yes, please send it.", /would you like me to send/i],
      ["Tagalog", "Sa araw ding iyon po, alas kuwatro y medya ng hapon na lang.", "Sige po.", /ipapasa|ipasa|i-send/i],
      ["Cebuano", "Sa mao gihapong adlaw, alas kuwatro y medya sa hapon lang, palihog.", "Oo, ipadala palihog.", /ipadala|i-send/i]
    ]) {
      await t.test(`${language} same-day correction and consent save only the revised request`, async () => {
        const { f, say } = makeScenario(() => ({
          intent: "booking", service: "Skin consultation",
          requestedDay: "Tuesday, December 22", requestedClock: "2 PM", replyLanguage: "en",
          reply: "Would you like me to send the request?"
        }));
        assert.match((await say("Can I book a skin consultation Tuesday, December 22 at 2 PM? My name is Robin Evalpatient.")).text,
          /2(?::00)? PM.*Robin Evalpatient/is);
        assert.equal(f.cases.size, 0);
        const revised = await say(correction);
        assert.equal(f.cases.size, 0, "Changing a preference does not give consent");
        assert.match(revised.text, /(?:December|Disyembre) 22.*4:30 PM.*Robin Evalpatient/is);
        assert.match(revised.text, approvalPrompt);
        await say(approval);
        assert.equal(f.cases.size, 1);
        const request = [...f.cases.values()][0];
        assert.equal(request.kind, "booking.requested");
        assert.equal(request.details.patientName, "Robin Evalpatient");
        assert.equal(request.details.service.toLowerCase(), "skin consultation");
        assert.match(request.details.requestedTime, /December 22, 2026 at 4:30 PM/i);
        await say(approval);
        assert.equal(f.cases.size, 1, "Repeating consent does not duplicate the request");
      });
    }

    for (const modeChange of ["automatic to staff", "staff to automatic", "automatic disabled during reservation"]) {
      await t.test(`${modeChange} requires fresh consent`, async () => {
        const initialAutomatic = modeChange !== "staff to automatic";
        const changesDuringReservation = modeChange === "automatic disabled during reservation";
        const freshTestThread = outcomeKey("clinic_messenger_thread", accountId, locationId, pageId, sender);
        const { f, say } = makeScenario(() => ({ intent: "booking", replyLanguage: "en", service: "Skin consultation",
          requestedDay: "Tuesday, December 22", requestedClock: "2 PM", reply: "Would you like me to send it?" }),
        { automaticBooking: true, freshTestThread });
        let automatic = initialAutomatic;
        const reservations = [];
        f.ledger.messengerAutoBookingAvailable = async () => automatic;
        f.ledger.reserveMessengerAutoBooking = async (_route, key, _turn, details, primary) => {
          if (changesDuringReservation) {
            automatic = false;
            return { status: "disabled" };
          }
          reservations.push({ details, primary });
          return { status: automatic ? "booked" : "disabled", starts_at: "2026-12-22T06:00:00Z", timezone: "Asia/Manila",
            reference: key.slice(0, 12), version: clock.now };
        };
        f.ledger.finishMessengerAutoBookingConfirmation = async () => {};
        const review = await say("Can I book a skin consultation Tuesday, December 22 at 2 PM? My name is Morgan Evalpatient.");
        assert.match(review.text, initialAutomatic ? /like me to book/ : /send it to the clinic/);
        if (!changesDuringReservation) automatic = !initialAutomatic;
        const refreshed = await say("Yes.");
        assert.equal(f.cases.size, 0);
        assert.equal(reservations.length, 0);
        assert.match(refreshed.text, automatic ? /like me to book/ : /send it to the clinic/);
        if (automatic) {
          await say("Yes, please send it to the clinic.");
          assert.equal(reservations.length, 0, "Consent to send a staff request cannot reserve a slot");
          assert.equal(f.cases.size, 0);
        } else {
          await say("Yes, please send it to the clinic if there’s no fee.");
          assert.equal(reservations.length, 0);
          assert.equal(f.cases.size, 0, "A conditional reply does not authorize sending");
          await say("k");
          assert.equal(f.cases.size, 0);
        }
        const approved = await say(automatic ? "Yes." : changesDuringReservation
          ? "Please send my booking request to reception for confirmation." : "Yes, please send it to the clinic.");
        if (automatic) {
          assert.match(approved.text, /you’re booked/i);
          assert.equal(reservations.length, 1);
          assert.equal(reservations[0].primary, "2026-12-22T14:00:00");
          assert.equal(f.cases.size, 0);
        } else {
          assert.match(approved.text, /request sent.*confirmation/i);
          assert.equal(reservations.length, 0);
          assert.equal(f.cases.size, 1);
          await say("Yes, please send it to the clinic.");
          assert.equal(f.cases.size, 1);
        }
      });
    }

    await t.test("a changed Clinic Facts policy is rechecked on a short follow-up", async () => {
      const { f, say } = makeScenario(() => assert.fail("Rechecking the saved policy should not require the model"));
      const booking = { event_key: "isla-policy-existing-visit", kind: "booking.requested", account_id: accountId,
        location_id: locationId, details: { pageId, senderId: sender, service: "Skin consultation" },
        staffAction: { action: "booked", appointment_at: "2026-12-22T06:00:00Z" } };
      f.cases.set(booking.event_key, structuredClone(booking));
      f.route.location.messenger_facts.bookingRules = "Cancellation policy: Please give at least 24 hours’ notice to cancel. No cancellation fee.";
      assert.match((await say("What is your cancellation policy?")).text, /24 hours.*no cancellation fee/i);
      f.route.location.messenger_facts.bookingRules = "Cancellation policy: A ₱500 cancellation fee applies if you cancel less than 48 hours before your visit.";
      const updated = await say("Is that still right?");
      assert.match(updated.text, /policy has changed.*₱500.*less than 48 hours/is);
      assert.doesNotMatch(updated.text, /24 hours|no cancellation fee/i);
      assert.equal(f.modelInputs.length, 0);
      assert.deepEqual([...f.cases.values()], [booking]);
    });

    await t.test("an inferred slot, a taken slot, and a retry preserve the existing booking", async () => {
      const service = process.env.RENDER_SERVICE_NAME;
      const location = process.env.CLINIC_MESSENGER_RESCHEDULE_LOCATION;
      process.env.RENDER_SERVICE_NAME = "eden-webhook-staging";
      process.env.CLINIC_MESSENGER_RESCHEDULE_LOCATION = locationId;
      try {
        const { f, say } = makeScenario(() => ({ schedulingReply: { kind: "select", option: 0 } }));
        const requested = [];
        const slots = ["2026-12-22T02:00:00Z", "2026-12-22T07:00:00Z"];
        const originalStart = "2026-12-22T05:00:00Z";
        const booking = { service: "Skin consultation", timezone: "Asia/Manila",
          reference: "abcdef123456", version: clock.now, slots, starts_at: originalStart };
        f.ledger.messengerPatientReschedule = async (_route, _page, _sender, input) => {
          if (!input.slot) return { ...booking, status: "options" };
          requested.push(input.slot);
          if (requested.length === 1) return { status: "taken" };
          booking.starts_at = input.slot;
          return { ...booking, status: "moved", version: booking.version + 1 };
        };
        await say("Reschedule skin consultation");
        const clarification = await say("I’d rather take the afternoon one you just showed me.");
        assert.match(clarification.text, /did you mean.*3:00 PM.*confirm/is);
        assert.deepEqual(requested, []);
        const byOrder = await say("On second thought, the first one on your list would be my pick.");
        assert.match(byOrder.text, /did you mean.*10:00 AM.*confirm/is);
        assert.deepEqual(requested, []);
        const taken = await say("Confirm the morning time", byOrder.quick_replies[0].payload);
        assert.match(taken.text, /no longer available.*still booked/i);
        assert.deepEqual(requested, ["2026-12-22T02:00:00.000Z"]);
        assert.match((await say("Actually, keep my original time.")).text, /(?:still booked|stays as it is|leave.*as it is)/i);
        assert.deepEqual(requested, ["2026-12-22T02:00:00.000Z"]);
        assert.equal(booking.starts_at, originalStart);
        assert.equal(f.cases.size, 0, "Keeping the original slot creates no staff request");
        const refreshed = await say("Reschedule skin consultation");
        const moved = await say("Confirm the afternoon time", refreshed.quick_replies[1].payload);
        assert.match(moved.text, /moved.*3:00 PM Manila time/i);
        assert.deepEqual(requested, ["2026-12-22T02:00:00.000Z", "2026-12-22T07:00:00.000Z"]);
        assert.equal(f.cases.size, 0);
      } finally {
        for (const [key, value] of [["RENDER_SERVICE_NAME", service], ["CLINIC_MESSENGER_RESCHEDULE_LOCATION", location]]) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    });

    await t.test("Isla identifies the existing visit before offering replacement times", async () => {
      const old = process.env.CLINIC_MESSENGER_RESCHEDULE_LOCATION;
      const oldService = process.env.RENDER_SERVICE_NAME;
      process.env.CLINIC_MESSENGER_RESCHEDULE_LOCATION = locationId;
      process.env.RENDER_SERVICE_NAME = "eden-webhook-staging";
      try {
        const { f, say } = makeScenario(() => assert.fail("Use scoped bookings and saved policy"));
        const revision = new Date(clock.now).toISOString();
        for (const [key, day] of [["a".repeat(64), "12"], ["b".repeat(64), "19"]]) {
          f.cases.set(key, { event_key: key, account_id: accountId, location_id: locationId, kind: "booking.requested",
            details: { pageId, senderId: sender, service: "Skin consultation" }, staffAction: {
              action: "booked", appointment_at: `2027-01-${day}T06:00:00Z`, created_at: revision } });
        }
        f.ledger.messengerCase = async (_route, key) => f.cases.get(key);
        f.route.location.messenger_facts.bookingRules = "Cancellation policy: Give 24 hours’ notice. No cancellation fee.";
        const reads = [];
        f.ledger.messengerPatientReschedule = async (_route, _page, _sender, input) => {
          reads.push(input);
          assert.equal(input.reference, "b".repeat(12));
          assert.equal(input.slot, undefined);
          return { status: "options", service: "Skin consultation", timezone: "Asia/Manila", reference: input.reference,
            version: input.version, slots: ["2027-01-20T07:00:00Z"] };
        };
        const choices = await say("Can we move my skin consultation to a later date?");
        assert.match(choices.text, /Which appointment.*January 12.*2:00 PM.*January 19.*2:00 PM/is);
        assert.deepEqual(reads, []);
        const selected = await say("I mean the skin consultation already booked for Tuesday, January 19 at 2 p.m. I haven’t picked a new time. Is there a rescheduling fee?");
        assert.match(selected.text, /January 19.*2:00 PM.*No cancellation fee.*Choose a new time/is);
        assert.equal(selected.quick_replies.length, 1);
        assert.match((await say("What is your rescheduling fee?")).text, /No cancellation fee/i);
        assert.match((await say("Actually, please keep both skin consultations as they are. Please don’t move either appointment.")).text, /leave your appointments as they are/i);
        assert.equal(reads.length, 1);
        assert.equal(f.cases.size, 2);
      } finally {
        if (old === undefined) delete process.env.CLINIC_MESSENGER_RESCHEDULE_LOCATION;
        else process.env.CLINIC_MESSENGER_RESCHEDULE_LOCATION = old;
        if (oldService === undefined) delete process.env.RENDER_SERVICE_NAME;
        else process.env.RENDER_SERVICE_NAME = oldService;
      }
    });

    await t.test("a mixed-language family visit switch keeps both bookings and retires the offered button", async () => {
      const service = process.env.RENDER_SERVICE_NAME;
      const location = process.env.CLINIC_MESSENGER_RESCHEDULE_LOCATION;
      process.env.RENDER_SERVICE_NAME = "eden-webhook-staging";
      process.env.CLINIC_MESSENGER_RESCHEDULE_LOCATION = locationId;
      try {
        const { f, say } = makeScenario(() => ({ intent: "answer", reply: "Could you clarify?", schedulingReply: { kind: "question" } }));
        f.route.location.messenger_facts.bookingRules = "Cancellation policy: Give 24 hours’ notice. No cancellation fee.";
        const booked = ["a", "b"].map((letter, index) => ({
          event_key: letter.repeat(64), account_id: accountId, location_id: locationId, kind: "booking.requested",
          details: { pageId, senderId: sender, service: "Skin consultation", patientName: index ? "Rey Sample" : "Lina Sample",
            ...(index === 0 && { bookingFor: "mother" }) },
          staffAction: { action: "booked", appointment_at: index ? "2027-01-19T06:00:00Z" : "2027-01-12T06:00:00Z",
            created_at: new Date(clock.now).toISOString() }
        }));
        for (const visit of booked) f.cases.set(visit.event_key, visit);
        f.ledger.messengerCase = async (_route, key) => f.cases.get(key);
        const requests = [];
        f.ledger.messengerPatientReschedule = async (_route, _page, _sender, input) => {
          requests.push(input);
          return { status: "options", service: "Skin consultation", timezone: "Asia/Manila", reference: input.reference,
            version: input.version, slots: ["2027-01-21T07:00:00Z"] };
        };
        const identify = await say("Paki-move my mom's appointment po, keep mine.");
        assert.match(identify.text, /Lina Sample.*January 12.*Rey Sample.*January 19/is);
        assert.deepEqual(requests, []);
        const proposed = await say("Kay Mama, January 12 at 2 PM.");
        assert.equal(proposed.quick_replies.length, 1);
        assert.deepEqual(requests.map(request => request.reference), ["a".repeat(12)]);
        assert.match((await say("Naa bay fee if i-reschedule?")).text, /walay.*bayad|no cancellation fee/i);
        assert.match((await say("Wag na pala, keep both po.")).text, /hindi ko babaguhin|leave your appointments/i);
        assert.match((await say("Choose the old option", proposed.quick_replies[0].payload)).text,
          /choose|pick|pagpili|pumili|mag-reply/i);
        assert.equal(requests.length, 1);
        assert.equal(f.cases.size, 2);
        assert.deepEqual(booked.map(visit => visit.staffAction.appointment_at), ["2027-01-12T06:00:00Z", "2027-01-19T06:00:00Z"]);
      } finally {
        for (const [key, value] of [["RENDER_SERVICE_NAME", service], ["CLINIC_MESSENGER_RESCHEDULE_LOCATION", location]]) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    });
    await t.test("a crowded visit list narrows by first name or date without offering unrelated visits", async () => {
      const service = process.env.RENDER_SERVICE_NAME;
      const location = process.env.CLINIC_MESSENGER_RESCHEDULE_LOCATION;
      process.env.RENDER_SERVICE_NAME = "eden-webhook-staging";
      process.env.CLINIC_MESSENGER_RESCHEDULE_LOCATION = locationId;
      try {
        for (const [filter, followup, matched, excluded, reference] of [
          ["Kay Taylor po.", "January 13", /Taylor Reed.*January 12.*Taylor Chen.*January 13/is, /Mira|Rowan|Dani/, "b"],
          ["January 12", "Taylor", /Taylor Reed.*January 12.*Mira Ramos.*January 12/is, /Taylor Chen|Rowan|Dani/, "a"]
        ]) {
          const { f, say } = makeScenario(() => assert.fail("Visit identification should use scoped records"));
          const visits = [
            ["a", "Taylor Reed", "12", "03"], ["b", "Taylor Chen", "13", "03"], ["c", "Mira Ramos", "12", "05"],
            ["d", "Rowan Tan", "14", "03"], ["e", "Dani Cruz", "15", "03"], ["f", undefined, "16", "03"]
          ];
          for (const [letter, patientName, date, hour] of visits) {
            const key = letter.repeat(64);
            f.cases.set(key, { event_key: key, account_id: accountId, location_id: locationId, kind: "booking.requested",
              details: { pageId, senderId: sender, service: "Skin consultation", patientName },
              staffAction: { action: "booked", appointment_at: `2027-01-${date}T${hour}:00:00Z`,
                created_at: new Date(clock.now).toISOString() } });
          }
          f.ledger.messengerCase = async (_route, key) => f.cases.get(key);
          const requests = [];
          f.ledger.messengerPatientReschedule = async (_route, _page, _sender, input) => {
            requests.push(input);
            return { status: "options", service: "Skin consultation", timezone: "Asia/Manila", reference: input.reference,
              version: input.version, slots: ["2027-01-21T07:00:00Z"] };
          };
          const initial = await say("Paki-move my mom’s appointment po, keep mine.");
          assert.match(initial.text, /unang pangalan.*petsa/is);
          assert.doesNotMatch(initial.text, /Taylor|Mira|Rowan|Dani|January/);
          assert.equal(initial.quick_replies, undefined);
          assert.match((await say("January 30")).text, /first name|unang pangalan/i);
          const narrowed = await say(filter);
          assert.match(narrowed.text, matched);
          assert.doesNotMatch(narrowed.text, excluded);
          assert.deepEqual(requests, []);
          const selected = await say(followup);
          assert.equal(selected.quick_replies.length, 1);
          assert.deepEqual(requests.map(({ reference, slot }) => [reference, slot]), [[reference.repeat(12), undefined]]);
          assert.equal(f.cases.size, visits.length);
        }
      } finally {
        for (const [key, value] of [["RENDER_SERVICE_NAME", service], ["CLINIC_MESSENGER_RESCHEDULE_LOCATION", location]]) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    });
    await t.test("switching the selected visit invalidates the old choices and moves only the newly selected visit", async () => {
      const service = process.env.RENDER_SERVICE_NAME;
      const location = process.env.CLINIC_MESSENGER_RESCHEDULE_LOCATION;
      process.env.RENDER_SERVICE_NAME = "eden-webhook-staging";
      process.env.CLINIC_MESSENGER_RESCHEDULE_LOCATION = locationId;
      try {
        for (const [switchText, shortReplies] of [
          ["Actually, move January 12 instead. Keep January 19 as it is.", ["ok, thanks"]],
          ["Paki-move January 12 na lang po. Keep January 19 as it is.", ["k", "Sige po, salamat"]],
          ["Ibalhin January 12 lang palihog. Keep January 19 as it is.", ["Sige, salamat", "ok thaanks", "oo"]]
        ]) {
          const { f, say } = makeScenario(({ message }) => {
            assert.match(message, /rescheduling fee/i);
            return { schedulingReply: { kind: "question" } };
          });
          const bookings = new Map();
          const changes = [];
          const reads = [];
          const revision = clock.now;
          for (const [reference, day] of [["a".repeat(12), "12"], ["b".repeat(12), "19"]]) {
            const key = reference.repeat(5) + reference.slice(0, 4);
            const booking = { event_key: key, account_id: accountId, location_id: locationId, kind: "booking.requested",
              details: { pageId, senderId: sender, service: "Skin consultation" },
              staffAction: { action: "booked", appointment_at: `2027-01-${day}T06:00:00Z`, created_at: new Date(revision).toISOString() } };
            bookings.set(reference, booking);
            f.cases.set(key, booking);
          }
          f.ledger.messengerCase = async (_route, key) => f.cases.get(key);
          f.route.location.messenger_facts.bookingRules = "Cancellation policy: Give 24 hours’ notice. No cancellation fee.";
          f.ledger.messengerPatientReschedule = async (_route, _page, _sender, input) => {
            const visit = bookings.get(input.reference);
            assert.ok(visit, "Every reschedule operation must carry a scoped visit reference");
            const state = { service: "Skin consultation", timezone: "Asia/Manila", reference: input.reference,
              version: Date.parse(visit.staffAction.created_at), slots: ["2027-01-21T07:00:00Z"] };
            if (!input.slot) {
              reads.push(input.reference);
              return { ...state, status: "options" };
            }
            changes.push(input.reference);
            visit.staffAction.appointment_at = input.slot;
            return { ...state, status: "moved", starts_at: input.slot, version: revision + 1 };
          };
          const first = await say("Can we move the skin consultation I have booked for Tuesday, January 19 at 2 p.m. Manila time?");
          assert.match(first.text, /January 19.*2:00 PM.*Choose a new time/is);
          assert.match((await say("What is your rescheduling fee?")).text, /No cancellation fee/i);
          const switched = await say(switchText);
          assert.match(switched.text, /January 12.*2:00 PM/is);
          assert.deepEqual(reads, ["b".repeat(12), "a".repeat(12)]);
          assert.match((await say("Choose old time", first.quick_replies[0].payload)).text,
            /different appointment|ibang appointment|laing appointment/i);
          for (const reply of shortReplies) {
            const acknowledged = await say(reply);
            assert.match(acknowledged.text, /stays as it is|Naka-book pa rin|Naka-book gihapon/i);
            assert.deepEqual(acknowledged.quick_replies, switched.quick_replies);
          }
          assert.deepEqual(changes, []);
          const moved = await say("Confirm replacement", switched.quick_replies[0].payload);
          assert.match(moved.text, /(?:Jan|Ene).*21.*3:00 PM/is);
          assert.match((await say("ok, thanks")).text, /welcome|anuman|sapayan/i);
          assert.match((await say("Sige po, salamat.")).text, /welcome|anuman|sapayan/i);
          assert.deepEqual(changes, ["a".repeat(12)]);
          assert.equal(bookings.get("b".repeat(12)).staffAction.appointment_at, "2027-01-19T06:00:00Z");
          assert.equal(f.cases.size, 2, "No booking, cancellation, or handoff task was added");
        }
      } finally {
        for (const [key, value] of [["RENDER_SERVICE_NAME", service], ["CLINIC_MESSENGER_RESCHEDULE_LOCATION", location]]) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    });

    await t.test("clinic facts survive Tagalog, Cebuano, and an English follow-up", async () => {
      const { f, say } = makeScenario(() => ({
        intent: "answer", replyLanguage: "en", reply: "The skin consultation fee is ₱800."
      }));
      assert.match((await say("Anong oras po kayo bukas?")).text, /sarado kami bukas/i);
      assert.match((await say("Unsang orasa mo abli?")).text, /Lunes hangtod Sabado.*Sirado kada Domingo/is);
      const price = await say("Salamat! Could you tell me the fee for a skin consultation?");
      assert.match(price.text, /skin consultation.*(?:₱\s*800|PHP\s*800|800 pesos)/is);
      assert.doesNotMatch(price.text, /(?:free consultation|₱1,200)/i);
      assert.equal(f.cases.size, 0);
    });

    await t.test("a Cebuano patch-test question keeps a booking draft and offers the clinic number", async () => {
      const { f, say } = makeScenario(() => ({ intent: "booking", replyLanguage: "en", service: "Laser hair removal",
        requestedDay: "Wednesday, December 23", requestedClock: "3 PM", reply: "Would you like me to send the request?" }));
      f.route.location.messenger_facts.bookingRules = "Clinic phone: +1 202-555-0142.";
      assert.match((await say("Can I book laser hair removal Wednesday, December 23 at 3 PM? My name is Emery Evalpatient.")).text,
        /3(?::00)? PM.*Emery Evalpatient/is);
      const answer = await say("Apil ba ang patch test sa presyo, o kinahanglan ug laing appointment?");
      assert.match(answer.text, /clinic.*(?:kumpirma|confirm).*patch test/is);
      assert.match(answer.text, /555-0142/);
      assert.equal(f.cases.size, 0, "A routine policy question creates no staff item or booking");
      await say("Yes, please send it.");
      assert.equal(f.cases.size, 1);
      const request = [...f.cases.values()][0];
      assert.equal(request.kind, "booking.requested");
      assert.equal(request.details.patientName, "Emery Evalpatient");
      assert.equal(request.details.service.toLowerCase(), "laser hair removal");
      assert.match(request.details.requestedTime, /December 23, 2026 at 3(?::00)? PM/i);
    });

    await t.test("a policy question and conditional approval do not submit a booking", async () => {
      const { f, say } = makeScenario(({ message }) =>
        /cancellation fee/i.test(message)
          ? { intent: "answer", replyLanguage: "en", reply: "Please check with the clinic about the cancellation fee." }
          : { intent: "booking", service: "Skin consultation", requestedDay: "Wednesday, December 23",
            requestedClock: "4 PM", replyLanguage: "en", reply: "Would you like me to send the request?" });
      f.route.location.messenger_facts.bookingRules =
        "Cancellation policy: Please give at least 24 hours’ notice to cancel. The clinic confirms any fee.";
      const review = await say("Please book a skin consultation on Wednesday, December 23 at 4 PM. My name is Jamie Testperson.");
      assert.match(review.text, /4(?::00)? PM.*Jamie Testperson/is);
      assert.equal(f.cases.size, 0);
      const policy = await say("Is there a cancellation fee if I can’t make it?");
      assert.match(policy.text, /24 hours.*fee/is);
      assert.equal(f.cases.size, 0);
      await say("Yes, but only if there’s no cancellation fee.");
      assert.equal(f.cases.size, 0);
      await say("Not now.");
      await say("Yes.");
      assert.equal(f.cases.size, 0, "A yes after pausing does not approve the old draft");
    });

    await t.test("localized fee answers preserve the notice, fee and exceptions from Clinic Facts", async () => {
      const { f, say } = makeScenario(() => assert.fail("A saved cancellation policy does not require a model"));
      const facts = f.route.location.messenger_facts;
      const questionTagalog = "May fee po ba kung mag-cancel ako?";
      const questionCebuano = "Naa bay bayad kung mag-cancel ko?";
      facts.bookingRules = "Cancellation policy: Message us at least 24 hours before your demo visit to cancel or reschedule. No cancellation fee.";
      assert.match((await say(questionTagalog)).text, /hindi bababa sa 24 oras.*demo visit.*magpapalit.*walang bayad/is);
      assert.match((await say(questionCebuano)).text, /labing menos 24 ka oras.*demo visit.*mag-ilis.*walay bayad/is);
      facts.bookingRules = "Cancellation policy: A ₱1,250.50 cancellation fee applies if you cancel less than 48 hours before your visit.";
      assert.match((await say(questionTagalog)).text, /₱1,250\.50.*wala nang 48 oras/is);
      assert.match((await say(questionCebuano)).text, /₱1,250\.50.*ubos na sa 48 ka oras/is);
      const exception = "A ₱500 cancellation fee applies if you cancel less than 48 hours before your visit. Deposits are refunded only when reception approves an exception.";
      facts.bookingRules = "Cancellation policy: " + exception;
      assert.ok((await say(questionTagalog)).text.endsWith(exception));
      facts.additionalDetails = "Cancellation policy: No cancellation fee.";
      assert.match((await say(questionTagalog)).text, /makukumpirma ng clinic.*kung may bayad/is);
      assert.equal(f.modelInputs.length, 0);
      assert.equal(f.cases.size, 0);
    });

    await t.test("Riley’s cancellation follow-ups preserve the policy and the booked slot", async () => {
      const { f, say } = makeScenario(() => assert.fail("These replies should come from saved policy and booking records"));
      f.route.location.messenger_facts.bookingRules =
        "Cancellation policy: Message us at least 24 hours before your demo visit to cancel or reschedule. No cancellation fee.";
      f.cases.set("riley-cancellation-replay", {
        event_key: "riley-cancellation-replay", account_id: accountId, location_id: locationId, kind: "booking.requested",
        details: { pageId, senderId: sender, service: "Glow Reset facial", patientName: "Riley Stagingtest" },
        staffAction: { action: "booked", appointment_at: "2027-01-20T07:00:00Z" }
      });
      assert.match((await say("Naa bay bayad kung mag-cancel ko sa akong Glow Reset facial sa January 20 at 3 PM?")).text,
        /24 ka oras.*\. Walay bayad sa pagkansela\./is);
      assert.match((await say("I’m considering cancelling if there’s no fee, but I haven’t decided yet.")).text,
        /24 hours.*\. No cancellation fee\./is);
      assert.match((await say("What if I give less than 24 hours’ notice?")).text,
        /No cancellation fee\. The clinic can confirm what applies.*shorter notice/i);
      assert.match((await say("Sige po, keep it na lang. Please keep my Glow Reset facial on January 20 at 3 PM.")).text,
        /still booked.*Wednesday, January 20, 2027 at 3:00 PM/i);
      assert.match((await say("Ituloy na lang po ang appointment ko.")).text, /Naka-book pa rin.*January 20.*3:00 PM/i);
      assert.match((await say("Ipadayon lang palihog ang akong appointment.")).text, /Naka-book gihapon.*January 20.*3:00 PM/i);
      assert.equal(f.modelInputs.length, 0);
      assert.equal(f.cases.size, 1);
      assert.equal(f.cases.get("riley-cancellation-replay").staffAction.appointment_at, "2027-01-20T07:00:00Z");
    });

    await t.test("asking about cancellation, keeping the visit, and cancelling are distinct", async () => {
      const { f, say } = makeScenario(() => ({
        intent: "answer", replyLanguage: "en", reply: "Your appointment is still booked."
      }));
      f.route.location.messenger_facts.bookingRules =
        "Cancellation policy: Please give at least 24 hours’ notice to cancel. The clinic confirms any fee.";
      const book = (key, clockLabel, starts) => f.cases.set(key, {
        event_key: key, account_id: accountId, location_id: locationId, kind: "booking.requested",
        details: { pageId, senderId: sender, service: "Skin consultation", patientName: "Jamie Testperson",
          requestedTime: "Wednesday, December 23, 2026 at " + clockLabel },
        staffAction: { action: "booked", appointment_at: starts }
      });
      book("isla-morning-visit", "10:00 AM", "2026-12-23T02:00:00Z");
      book("isla-afternoon-visit", "3:00 PM", "2026-12-23T07:00:00Z");
      const requests = () => [...f.cases.values()].filter(row => row.details.messengerRequestAction === "cancel");
      assert.match((await say("May fee po ba kung mag-cancel ako?")).text, /24 oras.*clinic.*kung may bayad/is);
      assert.equal(requests().length, 0);
      assert.match((await say("Can I cancel if I change my mind?")).text, /24 hours/i);
      assert.equal(requests().length, 0);
      assert.match((await say("Naa bay bayad kung mag-cancel ko?")).text, /24 ka oras.*clinic.*bayad/is);
      await say("ok, thanks");
      await say("May fee po ba kung mag-cancel ako?");
      await say("Sige po, salamat.");
      await say("Naa bay bayad kung mag-cancel ko?");
      await say("k, salamat");
      assert.equal(requests().length, 0, "Multilingual acknowledgments after a policy reply create no cancellation");
      assert.equal(f.cases.get("isla-morning-visit").staffAction.appointment_at, "2026-12-23T02:00:00Z");
      assert.equal(f.cases.get("isla-afternoon-visit").staffAction.appointment_at, "2026-12-23T07:00:00Z");
      await say("Please cancel my appointment only if there’s no fee.");
      assert.equal(requests().length, 0, "Conditional cancellation must not submit a request");
      assert.match((await say("Please cancel my appointment.")).text, /which appointment/i);
      assert.equal(requests().length, 0);
      assert.match((await say("Is there a cancellation fee for the 3 PM appointment?")).text, /24 hours.*fee/is);
      assert.equal(requests().length, 0);
      assert.match((await say("Sige po, keep it na lang.")).text, /hindi ko babaguhin ang appointment/i);
      await say("3 PM");
      assert.equal(requests().length, 0, "The time must not revive the withdrawn cancellation");
      assert.match((await say("Please cancel my appointment.")).text, /which appointment/i);
      await say("Wait, could we move it to 3 PM instead?");
      assert.equal(requests().length, 0, "Switching to a time change must not submit a cancellation");
      assert.match((await say("Please cancel my appointment.")).text, /which appointment/i);
      await say("I was only asking about the fee. Please keep my appointment.");
      await say("3 PM");
      assert.equal(requests().length, 0, "Keeping the appointment must clear the pending cancellation choice");
      assert.match((await say("Please cancel my skin consultation on Wednesday, December 23 at 3 PM.")).text,
        /sent your cancellation request.*3:00 PM.*confirm/i);
      await say("Please cancel my skin consultation on Wednesday, December 23 at 3 PM.");
      assert.equal(requests().length, 1);
      assert.equal(requests()[0].details.relatedRequestKey, "isla-afternoon-visit");
      assert.equal(f.cases.get("isla-morning-visit").staffAction.action, "booked");
      assert.equal(f.cases.get("isla-afternoon-visit").staffAction.action, "booked");
    });
  } finally {
    clock.now = originalTime;
  }
}

async function exerciseIslaConversationVariants(t, liveKey = "") {
  const originalTime = clock.now;
  const initial = "Can I book a skin consultation on Tuesday, December 29 at 2 PM Manila time? My name is Jamie Chatvariant.";
  const recap = "Could you repeat the booking details?";
  const makeScenario = (scriptedReply = { intent: "answer", reply: "Could you say a little more?" }) => {
    clock.now = Date.parse("2026-12-21T04:00:00Z");
    const f = fixture(null, null, async (_input, body) => {
      if (!liveKey) return scriptedReply;
      const response = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST", headers: { Authorization: "Bearer " + liveKey, "Content-Type": "application/json" },
        body: JSON.stringify(body), signal: AbortSignal.timeout(8000)
      });
      assert.ok(response.ok, "Model API returned HTTP " + response.status);
      return response;
    });
    f.route.status = "connected";
    f.route.location.timezone = "Asia/Manila";
    f.route.location.messenger_facts = { bookingMode: "requests", services: "Skin consultation: ₱800.",
      hours: "Monday to Saturday, 10:00 AM to 6:00 PM Manila time. Closed Sunday.",
      address: "18 Sample Avenue, Manila.",
      additionalDetails: "Free parking is available behind the building." };
    const reservations = [];
    f.ledger.messengerAutoBookingAvailable = async () => true;
    f.ledger.reserveMessengerAutoBooking = async (_route, key, _turn, details, primary) => {
      reservations.push({ details, primary });
      return { status: "booked", starts_at: "2026-12-29T06:00:00Z", timezone: "Asia/Manila",
        reference: key.slice(0, 12), version: clock.now };
    };
    f.ledger.finishMessengerAutoBookingConfirmation = async () => {};
    const freshTestThread = outcomeKey("clinic_messenger_thread", accountId, locationId, pageId, sender);
    const messenger = f.make({ automaticBooking: true, freshTestThread,
      pages: new Map([[pageId, { ...page, selfService: true }]]) });
    const say = async message => {
      const event = payload("isla-chat-variation-" + ++clock.now, message, clock.now);
      const before = f.sends.length;
      await messenger.processPayload(event);
      assert.equal(f.sends.length, before + 1, message);
      return { event, text: f.sends.at(-1).message.text, draft: [...f.turns.values()].at(-1).draft };
    };
    const noWrites = () => assert.deepEqual([f.cases.size, reservations.length], [0, 0]);
    const approve = async (message = "Yes, please.") => {
      const { event, text } = await say(message);
      assert.match(text, /booked|kumpirmado/i, message);
      await messenger.processPayload(event);
      assert.deepEqual(reservations.map(({ details, primary }) => [details.patientName, primary]), [
        ["Jamie Chatvariant", "2026-12-29T14:00:00"]
      ]);
      assert.equal(f.cases.size, 0);
    };
    return { f, say, noWrites, approve };
  };
  try {
    for (const [question, thanks, reply] of [
      ["How much is skin consultation?", "ok thx", /welcome/i],
      ["How much is skin consultation?", "ok, thanx!", /welcome/i],
      ["Magkano po ang skin consultation?", "sige po, salamt", /walang anuman/i],
      ["Pila ang skin consultation?", "sige, salamaaat", /walay sapayan/i],
      ["Pila ang skin consultation?", "salamat kaayo", /walay sapayan/i]
    ]) {
      await t.test("price acknowledgement · " + thanks, async () => {
        const { say, noWrites, approve } = makeScenario();
        assert.match((await say(question)).text, /₱\s*800/);
        assert.match((await say(thanks)).text, reply);
        noWrites();
        await say(initial);
        assert.match((await say(question)).text, /₱\s*800/);
        assert.match((await say(thanks)).text, reply);
        noWrites();
        assert.match((await say("Yes, please.")).text, /Jamie Chatvariant/i);
        noWrites();
        await approve();
      });
    }
    for (const consent of ["yeeesss", "yuppp!", "sige po!", "Oo, palihog!", "opo!", "sige po, go ahead"]) {
      await t.test("direct approval · " + consent, async () => {
        const { say, noWrites, approve } = makeScenario();
        await say(initial);
        noWrites();
        await approve(consent);
      });
    }
    for (const [unclear, language] of [
      ["ko", "en"], ["oook", "en"], ["huuuh?", "en"], ["hmm??", "en"], ["anoo po?", "tl"], ["unsaa?", "ceb"],
      ["wait, what?", "en"]
    ]) {
      await t.test("clarify without guessing · " + unclear, async () => {
        const { say, noWrites, approve } = makeScenario({
          intent: "answer", reply: "Great, the time works.", schedulingReply: { kind: "accept" }
        });
        await say(initial);
        const clarification = await say(unclear);
        assert.match(clarification.text, /skin consultation.*December 29.*2(?::00)? PM.*(?:book|clinic)/is);
        assert.equal(clarification.draft.replyLanguage, language);
        noWrites();
        await approve();
      });
    }
    for (const [question, answer, expected] of [
      ["Wheres ur clinic?", "We’re at 18 Sample Avenue, Manila.", /18 Sample Avenue/i],
      ["San po kayo located?", "Nasa 18 Sample Avenue, Manila po kami.", /18 Sample Avenue/i],
      ["Naa moy parkng?", "Naay libreng parking sa likod sa building.", /parking/i],
      ["Mahal ba yung skin consultation?", "₱800 po ang skin consultation.", /₱\s*800/],
      ["And ma parking ba po?", "May libreng parking po sa likod ng building.", /parking/i]
    ]) {
      await t.test("side question · " + question, async () => {
        const { say, noWrites, approve } = makeScenario({ intent: "answer", reply: answer });
        await say(initial);
        const sideReply = await say(question);
        assert.match(sideReply.text, expected);
        assert.doesNotMatch(sideReply.text, /already booked|already confirmed/i);
        noWrites();
        assert.match((await say("Yes, please.")).text,
          /Skin consultation.*(?:December|Disyembre) 29.*2(?::00)? PM.*Jamie Chatvariant/is);
        noWrites();
        await approve();
      });
    }
    await t.test("an informal parking question leaves an unlisted detail unconfirmed", async () => {
      const { f, say, noWrites, approve } = makeScenario({
        intent: "booking", reply: "Great, I booked that time for you."
      });
      delete f.route.location.messenger_facts.additionalDetails;
      await say(initial);
      assert.match((await say("And ma parking ba po?")).text, /wala akong kumpirmadong detalye.*parking/i);
      noWrites();
      assert.match((await say("sige po")).text, /Jamie Chatvariant/);
      noWrites();
      await approve("sige po");
    });
    for (const [pause, resume] of [
      ["I'll check w/ my partner", "Yes, please."], ["maybe laterr", "yuppp!"], ["balikan ko po", "sige po!"],
      ["balikn ko po", "opo!"], ["later lang", "yes"], ["balik lang ko unya", "Oo, palihog!"],
      ["mag ask sako sa akong partner", "Oo, palihog!"]
    ]) {
      await t.test("pause and return · " + pause, async () => {
        const { say, noWrites, approve } = makeScenario();
        await say(initial);
        const response = await say(pause);
        assert.match(response.text, /no rush|take your time|walang problema|walay problema/i);
        assert.doesNotMatch(response.text, /want me to (?:book|send)|should I (?:go ahead and )?book/i);
        noWrites();
        clock.now += 45 * 60_000;
        assert.match((await say(resume)).text, /Skin consultation.*(?:December|Disyembre) 29.*2(?::00)? PM.*Jamie Chatvariant/is);
        noWrites();
        await approve(resume);
      });
    }
    await t.test("a silent return rechecks a slot that has since been taken", async () => {
      const { f, say, noWrites } = makeScenario();
      const attempts = [];
      f.ledger.reserveMessengerAutoBooking = async (_route, _key, _turn, _details, primary) => {
        attempts.push(primary);
        return { status: "unavailable" };
      };
      await say(initial);
      clock.now += 20 * 60_000;
      await say(recap);
      noWrites();
      assert.deepEqual(attempts, []);
      const response = await say("yuppp!");
      assert.match(response.text, /isn’t available for online booking/i);
      assert.doesNotMatch(response.text, /you’re booked|kumpirmado/i);
      assert.deepEqual(attempts, ["2026-12-29T14:00:00"]);
    });
    for (const change of ["taken", "closed", "already confirmed by staff"]) {
      await t.test("an overnight consent rechecks the draft · " + change, async () => {
        const { f, say, noWrites } = makeScenario();
        const attempts = [];
        f.ledger.reserveMessengerAutoBooking = async (_route, _key, _turn, _details, primary) => {
          attempts.push(primary);
          return { status: "unavailable" };
        };
        const initialReview = await say(initial);
        const knownAppointment = "d".repeat(64);
        if (change === "closed") {
          f.route.location.messenger_facts.hours = "Monday to Saturday, 10:00 AM to 1:00 PM Manila time. Closed Sunday.";
        } else if (change === "already confirmed by staff") {
          f.cases.set(knownAppointment, { event_key: knownAppointment, account_id: accountId, location_id: locationId,
            kind: "booking.requested", details: { pageId, senderId: sender, service: "Skin consultation",
              patientName: "Jamie Chatvariant", requestedTime: initialReview.draft.requestedTime },
            staffAction: { action: "booked", appointment_at: "2026-12-29T07:00:00Z" } });
        }
        clock.now += 26 * 60 * 60_000;
        const returned = await say("sige po");
        assert.deepEqual(attempts, [], "Approval from before the overnight pause cannot reserve");
        if (change === "closed") {
          assert.match(returned.text, /sarado|closed/i);
          assert.match(returned.text, /1:00 PM/);
          noWrites();
        } else if (change === "already confirmed by staff") {
          assert.match(returned.text, /kumpirmado|already booked/i);
          assert.match(returned.text, /3:00 PM/);
          assert.deepEqual([...f.cases.keys()], [knownAppointment]);
        } else {
          assert.match(returned.text, /Jamie Chatvariant.*(?:Oo|book)/is);
          noWrites();
          const response = await say("sige po");
          assert.match(response.text, /walang bakante|isn’t available/i);
          assert.doesNotMatch(response.text, /you’re booked|kumpirmado ang/i);
          assert.deepEqual(attempts, ["2026-12-29T14:00:00"]);
        }
      });
    }
  } finally {
    clock.now = originalTime;
  }
}

test("Isla scheduling and clinic facts with scripted model drafts", t => exerciseIslaScheduling(t));
test("Isla conversational variations with scripted model drafts", t => exerciseIslaConversationVariants(t));

async function exerciseIslaFreshConversations(t, liveKey = "") {
  const originalTime = clock.now;
  const scenarios = [
    {
      name: "a visitor pricing a first visit and signing off",
      messages: [
        ["Magkano po ang skin consultation?", /₱\s*800/],
        ["Salamat kaayo!", /walay sapayan/i]
      ],
      records: []
    },
    {
      name: "a hesitant visitor who decides against sending a request",
      messages: [
        ["Can I book a skin consultation Friday, January 8 at 4 PM Manila time? My name is Joelle Samplevisit.",
          /January 8.*4(?::00)? PM.*Joelle Samplevisit/is],
        ["May bayad po ba kung mag-cancel?", /24.*walang bayad/is],
        ["Ayaw!", /(?:walay problema|dili|okay|hindi)/i]
      ],
      records: []
    },
    {
      name: "a visitor explicitly sends a staff-reviewed request",
      messages: [
        ["Please book a skin consultation for Wednesday, January 6 at 11 AM Manila time. My name is Basil Samplevisit.",
          /January 6.*11(?::00)? AM.*Basil Samplevisit/is],
        ["Opo, please.", /(?:Naipasa|clinic.*confirm)/i],
        ["Thank you very much!", /welcome|anuman/i]
      ],
      records: [["booking.requested", "Basil Samplevisit", /January 6.*11(?::00)? AM/i]]
    },
    {
      name: "a visitor reaches a questions-only clinic and asks to book",
      mode: "information",
      messages: [
        ["Pila ang skin consultation?", /₱\s*800/],
        ["Can I schedule a skin consultation Friday, January 8 at 5 PM?", /202[- ]555[- ]0142/],
        ["Got it, thanks so much!", /welcome|sapayan/i]
      ],
      records: []
    }
  ];
  let repliesPassed = 0;
  let outcomesPassed = 0;
  try {
    for (const scenario of scenarios) {
      await t.test(scenario.name, async t => {
        clock.now = Date.parse("2026-12-22T06:00:00Z");
        const f = fixture(null, null, async (_input, body) => {
          if (!liveKey) return { intent: "answer", reply: "Could you tell me a little more?" };
          const response = await fetch("https://api.openai.com/v1/chat/completions", {
            method: "POST", headers: { Authorization: "Bearer " + liveKey, "Content-Type": "application/json" },
            body: JSON.stringify(body), signal: AbortSignal.timeout(8000)
          });
          assert.ok(response.ok, "Model API returned HTTP " + response.status);
          return response;
        });
        f.route.status = "connected";
        f.route.location.timezone = "Asia/Manila";
        f.route.location.messenger_facts = { bookingMode: scenario.mode || "requests", services: "Skin consultation: ₱800.",
          hours: "Monday to Saturday, 10 AM to 6 PM Manila time.",
          bookingRules: "Reception number: +1 202-555-0142.\nCancellation policy: Message us at least 24 hours before your visit to cancel or reschedule. No cancellation fee." };
        const messenger = f.make({ pages: new Map([[pageId, { ...page, selfService: true }]]) });
        const missedReplies = [];
        for (const [index, [message, expected]] of scenario.messages.entries()) {
          await messenger.processPayload(payload("isla-fresh-sample-" + index, message, ++clock.now));
          const reply = f.sends.at(-1)?.message.text;
          if (!expected.test(reply || "")) missedReplies.push({ message, reply });
          assert.ok(f.cases.size <= scenario.records.length, "The conversation created an unexpected booking or staff task");
        }
        const saved = [...f.cases.values()];
        assert.equal(saved.length, scenario.records.length);
        for (const [index, [kind, patient, time]] of scenario.records.entries()) {
          assert.equal(saved[index].kind, kind);
          assert.equal(saved[index].details.patientName, patient);
          assert.match(saved[index].details.requestedTime, time);
        }
        outcomesPassed++;
        if (!missedReplies.length) repliesPassed++;
        else t.diagnostic(JSON.stringify(missedReplies));
      });
    }
    t.diagnostic(`Full conversations: ${repliesPassed}/${scenarios.length} matched all reply expectations; ${outcomesPassed}/${scenarios.length} matched the record outcomes.`);
  } finally {
    clock.now = originalTime;
  }
}

test("Isla separate simulated conversation sample", t => exerciseIslaFreshConversations(t));

test("Messenger service regressions with the live model", {
  skip: process.env.EDEN_LIVE_MESSENGER_EVAL !== "1"
}, async t => {
  assert.ok(process.env.OPENAI_API_KEY, "Set OPENAI_API_KEY to run the synthetic live-model evaluation");
  await exerciseServiceRegressions(t, process.env.OPENAI_API_KEY);
  await exerciseIslaScheduling(t, process.env.OPENAI_API_KEY);
  await exerciseIslaConversationVariants(t, process.env.OPENAI_API_KEY);
  await exerciseIslaFreshConversations(t, process.env.OPENAI_API_KEY);
});

test("Messenger links a cancellation after attendance and carries it across a return visit", async () => {
  const f = fixture(null, null, () => { throw new Error("Cancellation should not depend on the model"); });
  f.route.status = "connected";
  f.route.location.timezone = "Asia/Manila";
  const bookingKey = "abcdef1234560000";
  const starts = "2026-12-18T02:00:00Z";
  const book = (event_key, senderId, service, appointment_at) => ({
    event_key, account_id: accountId, location_id: locationId, kind: "booking.requested",
    details: { pageId, senderId, service, patientName: "Evelina Example" },
    staffAction: { action: "booked", appointment_at, created_at: "2026-12-16T01:00:00Z" }
  });
  f.cases.set(bookingKey, book(bookingKey, sender, "Skin consultation", starts));
  f.cases.set("other-sender", book("other-sender", "5555500000", "Skin consultation", starts));
  f.ledger.recordMessengerVisitResponse = async () => true;
  const make = () => f.make({ pages: new Map([[pageId, { ...page, selfService: true }]]) });
  const say = async (m, id, text) => {
    await m.processPayload(payload(id, text, ++clock.now));
    return f.sends.at(-1).message.text;
  };
  try {
    clock.now = Date.parse("2026-12-16T02:00:00Z");
    const first = make();
    assert.match(await say(first, "cancel-attend", "ATTEND abcdef123456-1797382800000"), /plan to attend/);
    assert.match(await say(first, "cancel-first", "Oh! Sorry, I must cancel my booking"),
      /sent your cancellation request for skin consultation on Friday, December 18, 2026 at 10:00 AM.*confirm/i);
    const tasks = () => [...f.cases.values()].filter(row => row.kind === "inquiry.followup_needed");
    assert.equal(tasks().length, 1);
    assert.equal(tasks()[0].status, "NEEDS_STAFF");
    assert.equal(tasks()[0].details.relatedRequestKey, bookingKey);
    assert.equal(tasks()[0].details.messengerRequestAction, "cancel");
    assert.equal(tasks()[0].details.patientName, "Evelina Example");
    assert.equal(f.cases.get(bookingKey).staffAction.action, "booked");

    clock.now += 26 * 60 * 60 * 1000;
    const returning = make();
    assert.match(await say(returning, "cancel-repeat", "Please cancel my skin consultation on Friday, December 18, 2026 at 10:00 AM"),
      /already has your cancellation request/);
    assert.equal(tasks().length, 1);

    f.cases.set("another-slot", book("another-slot", sender, "Skin consultation", "2026-12-18T07:00:00Z"));
    assert.match(await say(returning, "cancel-policy-only", "Can I cancel if I change my mind?"), /notice period or fee/);
    assert.match(await say(returning, "cancel-ambiguous", "Please cancel my booking"), /which appointment/i);
    assert.equal(tasks().length, 1);
    assert.match(await say(returning, "cancel-day", "Friday"), /which appointment/i);
    assert.equal(tasks().length, 1);
    assert.match(await say(returning, "cancel-time", "3 PM"), /sent your cancellation request.*3:00 PM/i);
    assert.equal(tasks().length, 2);
    assert.equal(tasks()[1].details.relatedRequestKey, "another-slot");
    assert.equal(f.cases.get("another-slot").staffAction.action, "booked");
    assert.equal(f.modelInputs.length, 0);
  } finally {
    clock.now = timestamp + 1000;
  }
});

test("Messenger saves conversational backup times and asks which meridiem when it cannot infer one", async () => {
  for (const [hours, turns, expected] of [
    ["Monday to Saturday, 10:00 AM to 6:00 PM Manila time. Closed Sunday.",
      ["3.30 same day"], "December 18, 2026 at 3:30 PM"],
    ["Monday to Saturday, 10:00 AM to 6:00 PM Manila time. Closed Sunday.",
      ["Saturday", "half past four"], "December 19, 2026 at 4:30 PM"],
    ["", ["sometime later", "Saturday 3.30", "pm"], "December 19, 2026 at 3:30 PM"],
    ["", ["15:30 on Saturday"], "December 19, 2026 at 15:30"]
  ]) {
    const f = fixture(null, null, ({message}) => {
      if (message.startsWith("Can I book")) return { intent: "booking", service: "Glow Reset facial", reply: "What time works?" };
      throw new Error("Shorthand should be resolved from the booking context");
    });
    f.route.status = "connected";
    f.route.location.timezone = "Asia/Manila";
    f.route.location.messenger_facts = {services:"Glow Reset facial: ₱2,100.", bookingMode:"requests", hours};
    const make = () => f.make({ pages: new Map([[pageId, {...page, selfService:true}]]) });
    try {
      clock.now = Date.parse("2026-12-16T03:00:00Z");
      let index = 0;
      const say = async text => {
        await make().processPayload(payload("shorthand-" + index++, text, ++clock.now));
        return f.sends.at(-1).message.text;
      };
      await say("Can I book it for Friday?");
      assert.match(await say("3'"), /3:00 PM on Friday/);
      assert.match(await say("y"), /full name/);
      assert.match(await say("Alex Example"), /send it to the clinic/);
      assert.match(await say("What substances are being used? Are they certified and approved?"), /exact products.*approval status/);
      assert.equal(f.cases.size, 0);
      // The side question leaves the existing review in place.
      assert.match(await say("yes"), /backup time/);
      const [request] = f.cases.values();
      for (const [i, turn] of turns.entries()) {
        const reply = await say(turn);
        if (i < turns.length - 1) {
          assert.match(reply, /backup/i);
          assert.equal(request.details.backupRequestedTime, undefined);
        } else {
          assert.match(reply, /added.*backup/i);
        }
      }
      assert.match(request.details.requestedTime, /December 18, 2026 at 3:00 PM/);
      assert.ok(request.details.backupRequestedTime.endsWith(expected), request.details.backupRequestedTime);
      assert.equal(f.cases.size, 1);
      assert.equal(f.modelInputs.length, 1);
    } finally {
      clock.now = timestamp + 1000;
    }
  }
});

test("Messenger retains rebooking shorthand through the next question and waits for staff-send approval", async () => {
  const f = fixture(null, null, () => { throw new Error("Rebooking should use the prior appointment"); });
  f.route.status = "connected";
  f.route.location.timezone = "Asia/Manila";
  f.route.location.messenger_facts = {services:"Glow Reset facial: ₱2,100.", bookingMode:"requests", hours:"Daily 10 AM to 6 PM."};
  const make = () => f.make({ pages: new Map([[pageId, {...page, selfService:true}]]) });
  const m = make();
  try {
    clock.now = Date.parse("2026-12-16T03:00:00Z");
    // Seed the same thread with a cancelled appointment, as after a confirmed cancellation.
    const conversation = outcomeKey("clinic_messenger_thread", accountId, locationId, pageId, sender);
    const original = {event_key:"previous-visit", account_id:accountId, location_id:locationId, kind:"booking.requested",
      details:{pageId, senderId:sender, service:"Glow Reset facial", patientName:"Alex Example", requestedTime:"Friday, December 18, 2026 at 3:00 PM"}};
    f.cases.set(original.event_key, original);
    f.touch({ action:"handled", recorded_action:"cancelled" });
    f.turns.set("previous-turn", {state:"sent", received_at:new Date(clock.now-1000).toISOString(),
      conversation_key:conversation, case_key:original.event_key, draft:{intent:"booking", service:original.details.service, reply:"Your original visit was booked."}});
    let index = 0;
    const say = async text => {
      await m.processPayload(payload("rebook-shorthand-" + index++, text, ++clock.now));
      return f.sends.at(-1).message.text;
    };
    assert.match(await say("Yep, can I book again around 4.30?"), /Which date|What date/);
    assert.match(await say("Friday or Saturday"), /Which date|What date/);
    assert.match(await say("Sat"), /Did you mean 4:30 PM on Saturday/);
    assert.match(await say("y"), /Saturday.*4:30 PM.*Alex Example.*send/i);
    assert.equal(f.cases.size, 1);
    assert.match(await say("ok"), /Request sent.*Saturday.*4:30 PM/i);
    const [, next] = f.cases.values();
    assert.equal(next.kind, "booking.requested");
    assert.equal(next.details.patientName, "Alex Example");
    assert.equal(f.cases.size, 2);
    assert.equal(f.modelInputs.length, 0);
  } finally {
    clock.now = timestamp + 1000;
  }
});

test("Messenger handles an explicit move after a backup and links it to the booked visit", async () => {
  const f = fixture(null, null, () => { throw Error("A clear move should resolve from the appointment"); });
  f.route.status = "connected";
  f.route.location.timezone = "Asia/Manila";
  f.route.location.messenger_facts = {services:"Glow Reset facial: ₱2,100.", bookingMode:"requests", hours:"Daily 10 AM to 6 PM."};
  const m = f.make({pages:new Map([[pageId, {...page, selfService:true}]])});
  try {
    clock.now = Date.parse("2026-12-16T03:00:00Z");
    const conversation = outcomeKey("clinic_messenger_thread", accountId, locationId, pageId, sender);
    const original = {event_key:"confirmed-visit", account_id:accountId, location_id:locationId, kind:"booking.requested",
      details:{pageId, senderId:sender, service:"Glow Reset facial", patientName:"Alex Example",
        requestedTime:"Friday, December 18, 2026 at 3:00 PM", backupRequestedTime:"Friday, December 18, 2026 at 3:30 PM"}};
    f.cases.set(original.event_key, original);
    f.touch({action:"booked", recorded_action:"booked", appointment_at:"2026-12-18T07:00:00Z"});
    f.turns.set("previous-booking", {state:"sent", received_at:new Date(clock.now-1000).toISOString(),
      conversation_key:conversation, case_key:original.event_key,
      draft:{intent:"booking", service:original.details.service, reply:"Your appointment is booked.", awaitingBackup:true}});
    await m.processPayload(payload("move-confirmed-1", "Oh! Can you change from 3 pm to 2 pm same day?", ++clock.now));
    assert.match(f.sends.at(-1).message.text, /move the appointment to .*December 18, 2026 at 2(?::00)? PM.*current time stays booked/i);
    const [, change] = f.cases.values();
    assert.equal(change.details.relatedRequestKey, original.event_key);
    assert.equal(change.details.messengerRequestAction, "change_time");
    assert.equal(change.details.patientName, "Alex Example");
    assert.match(original.details.requestedTime, /3:00 PM/);
    assert.match(original.details.backupRequestedTime, /3:30 PM/);
    assert.equal(f.modelInputs.length, 0);
  } finally {
    clock.now = timestamp + 1000;
  }
});

test("Messenger can reschedule a rescheduled visit and verifies a reported phone change", async () => {
  const f = fixture(null, null, () => { throw Error("The existing appointment can answer this"); });
  f.route.status = "connected";
  f.route.location.timezone = "Asia/Manila";
  f.route.location.messenger_facts = {services:"Glow Reset facial: ₱2,100.", bookingMode:"requests",
    hours:"Daily 10 AM to 6 PM.", bookingInstructions:"Demo reception number: +1 202-555-0142. Non-working test number."};
  const make = () => f.make({pages:new Map([[pageId, {...page, selfService:true}]])});
  try {
    clock.now = Date.parse("2026-12-16T07:30:00Z");
    const thread = outcomeKey("clinic_messenger_thread", accountId, locationId, pageId, sender);
    const booking = {event_key:"original-visit", account_id:accountId, location_id:locationId, kind:"booking.requested",
      details:{pageId, senderId:sender, service:"Glow Reset facial", patientName:"Alex Example",
        requestedTime:"Friday, December 18, 2026 at 3:00 PM"}};
    const previousChange = {...booking, event_key:"previous-change", kind:"inquiry.followup_needed"};
    f.cases.set(booking.event_key, booking);
    f.cases.set(previousChange.event_key, previousChange);
    const at = time => f.touch({action:"booked", recorded_action:"rescheduled", appointment_at:time});
    at("2026-12-18T06:00:00Z");
    f.turns.set("previous-change-turn", {state:"sent", received_at:new Date(clock.now-1000).toISOString(),
      conversation_key:thread, case_key:previousChange.event_key,
      draft:{intent:"handoff", requestAction:"change_time", targetCaseKey:booking.event_key,
        reply:"I’ve sent your request to move to 2 pm.", requestedTime:"Friday, December 18, 2026 at 2 pm"}});
    let turn = 0;
    const say = async text => {
      await make().processPayload(payload("repeat-move-" + turn++, text, ++clock.now));
      return f.sends.at(-1).message.text;
    };
    for (const question of [
      "Hi, can you confirm what time my Glow Reset facial is currently booked for?",
      "What time do you have me down for?",
      "Could you confirm the date and time of my appointment?",
      "Remind me when I’m coming in",
      "When am I scheduled?",
      "When is my Glow Reset facial?",
      "What time should I be there?"
    ]) {
      assert.match(await say(question), /clinic confirmed.*December 18, 2026 at 2:00 PM/i, question);
      assert.equal(f.cases.size, 2);
    }
    assert.match(await say("Thanks! Can I do one final rebooking please? Change to 1 pm Friday dec 18"),
      /December 18, 2026 at 1 pm.*current time stays booked/i);
    const request = [...f.cases.values()].at(-1);
    assert.equal(request.details.relatedRequestKey, booking.event_key);
    assert.equal(request.details.patientName, "Alex Example");
    const phone = "Ok, I called and they said they would rescheduled to 13.00 friday 18 dec";
    await say("Can i call instead? What is your number?");
    assert.match(await say(phone + ", can you confirm?"), /already has the request.*pending confirmation/i);
    const pending = await say("What time is my appointment booked for?");
    assert.match(pending, /at 2:00 PM.*requested change.*at 1 pm/i);
    assert.equal(f.cases.size, 3);
    at("2026-12-18T05:00:00Z");
    for (const report of [
      phone,
      "I spoke with the clinic and they said they moved it to 13.00 on Friday 18 Dec. Is that what you see now?",
      "I called and they confirmed they moved it to 1 pm Friday Dec 18 — could you verify it?",
      "I rang the clinic and they said they moved it to 1:00 PM on Friday, Dec 18, correct?"
    ]) {
      assert.match(await say(report), /Eden Calendar shows.*1:00 PM/i);
    }
    at("2026-12-18T05:15:00Z");
    const readCase = f.ledger.messengerCase;
    f.ledger.messengerCase = async (...args) => {
      const found = await readCase(...args);
      if (found?.event_key === request.event_key) return {...found, staffAction:{action:"handled"}};
      return found;
    };
    const closed = await say("When am I booked?");
    assert.match(closed, /confirmed.*1:15 PM/i);
    assert.doesNotMatch(closed, /pending|still needs/i);
    at("2026-12-18T05:00:00Z");
    const confirmed = await say("When am I booked?");
    assert.match(confirmed, /confirmed.*1:00 PM/i);
    assert.doesNotMatch(confirmed, /pending|still needs/i);
    assert.equal(f.cases.size, 3);
    assert.match(await say("I spoke with the clinic and they confirmed they moved it to 14.30 on Friday 18 Dec. Is that on your calendar?"),
      /asked the clinic team to verify.*14:30/i);
    const verification = [...f.cases.values()].at(-1);
    assert.equal(verification.details.relatedRequestKey, booking.event_key);
    assert.equal(verification.details.rescheduleReportedByPhone, true);
    assert.equal(f.cases.size, 4);
    assert.equal((await f.ledger.messengerCase(f.route, booking.event_key, pageId, sender)).staffAction.appointment_at,
      "2026-12-18T05:00:00Z");
    assert.equal(f.modelInputs.length, 0);
  } finally {
    clock.now = timestamp + 1000;
  }
});

test("Isla combines walk-in FAQs and handles reactions and an informal request to move a booked visit", async () => {
  const f = fixture(null, null, () => { throw Error("These turns should use verified facts or booking context"); });
  f.route.status = "connected";
  f.route.location.timezone = "Asia/Manila";
  f.route.location.messenger_facts = {services:"Skin consultation: ₱800\nLaser hair removal: From ₱1,200",
    hours:"Monday to Saturday, 10:00 AM to 6:00 PM. Closed Sunday.", bookingMode:"requests",
    bookingRules:"Demo reception number: +1 202-555-0142. Non-working test number."};
  const make = () => f.make({pages:new Map([[pageId, {...page, selfService:true}]])});
  try {
    clock.now = Date.parse("2026-12-17T07:30:00Z");
    let turn = 0;
    const say = async text => {
      await make().processPayload(payload("isla-mixed-" + turn++, text, ++clock.now));
      return f.sends.at(-1).message.text;
    };
    assert.match(await say("Hi what services do you got? Opening hours? Can I walkin?"),
      /Skin consultation.*laser hair removal.*10:00 AM to 6:00 PM.*check walk-in availability/i);
    assert.match(await say("Ok i can order a skin consultation. Or is walkin better?"),
      /For skin consultation, an appointment is the safer choice/i);
    assert.match(await say("No walkin at all?"), /The clinic can confirm whether they’re taking walk-ins/i);
    assert.match(await say("Oh! Btw, can i call you on phone to check walkin?"), /1 202-555-0142.*non-working test/i);
    assert.equal(f.cases.size, 0);
    const booking = {event_key:"isla-visit", account_id:accountId, location_id:locationId, kind:"booking.requested",
      details:{pageId, senderId:sender, service:"Skin consultation", patientName:"Alex Example",
        requestedTime:"Saturday, December 19, 2026 at 2:00 PM"}};
    f.cases.set(booking.event_key, booking);
    f.touch({action:"booked", recorded_action:"booked", appointment_at:"2026-12-19T06:00:00Z"});
    const thread = outcomeKey("clinic_messenger_thread", accountId, locationId, pageId, sender);
    f.turns.set("isla-booked-turn", {state:"sent", received_at:new Date(++clock.now).toISOString(),
      conversation_key:thread, case_key:booking.event_key, draft:{intent:"booking", reply:"Your appointment is booked."}});
    assert.match(await say("🙂"), /🙂/);
    assert.match(await say("😞"), /Sorry.*What can I help/);
    assert.match(await say("Oh dank! I must change time, sorry."), /What new date and time.*current appointment stays/i);
    assert.equal(f.cases.size, 1);
    assert.match(await say("3 pm"), /December 19, 2026 at 3 pm.*clinic team/i);
    const change = [...f.cases.values()].at(-1);
    assert.equal(change.details.relatedRequestKey, booking.event_key);
    f.touch({action:"booked", recorded_action:"rescheduled", appointment_at:"2026-12-19T07:00:00Z"});
    assert.match(await say("Epic! Thanks"), /welcome.*See you then/i);
    assert.equal(f.cases.size, 2);
    assert.equal(f.modelInputs.length, 0);
  } finally {
    clock.now = timestamp + 1000;
  }
});

test("Isla keeps a returning visitor’s new booking separate and records a named visit change", async () => {
  const f = fixture(null, null, () => { throw Error("An exact preference can use the saved service"); });
  f.route.status = "connected";
  f.route.location.timezone = "Asia/Manila";
  f.route.location.messenger_facts = {
    services: "Skin consultation: ₱800.\nLaser hair removal: from ₱1,200 per session for small areas.",
    bookingMode: "requests", hours: "Daily 10:00 AM to 6:00 PM."
  };
  const messenger = f.make({pages: new Map([[pageId, {...page, selfService: true}]])});
  const thread = outcomeKey("clinic_messenger_thread", accountId, locationId, pageId, sender);
  const start = Date.parse("2026-12-18T08:58:00Z");
  const say = async (id, text) => {
    await messenger.processPayload(payload(id, text, ++clock.now));
    return f.sends.at(-1).message.text;
  };
  try {
    clock.now = start;
    const oldVisit = {event_key: "confirmed-skin-visit", account_id: accountId, location_id: locationId, kind: "booking.requested",
      details: {pageId, senderId: sender, service: "Skin consultation", requestedTime: "Saturday, December 19, 2026 at 3:15 PM"}};
    f.cases.set(oldVisit.event_key, oldVisit);
    f.touch({action: "booked", recorded_action: "rescheduled", appointment_at: "2026-12-19T07:15:00Z"});
    f.turns.set("old-visit", {state: "sent", conversation_key: thread, case_key: oldVisit.event_key,
      received_at: new Date(start - 1000).toISOString(), draft: {intent: "answer", reply: "Your skin consultation is booked."}});
    const review = await say("exact-isla-booking", "Hi, I’d like to book laser hair removal for Saturday, December 26 at 2 PM. My name is Avery Stagingtest.");
    assert.match(review, /Laser hair removal.*December 26.*2 PM.*Avery Stagingtest/i);
    assert.match(review, /Would you like me to send/i);
    assert.equal(f.cases.size, 1);

    await say("new-isla-consent", "Yes");
    const newVisit = [...f.cases.values()].at(-1);
    assert.equal(newVisit.kind, "booking.requested");
    assert.equal(newVisit.details.service, "Laser hair removal");
    assert.equal(newVisit.details.relatedRequestKey, undefined);
    f.touch({action: "booked", appointment_at: "2026-12-26T06:00:00Z"});
    assert.match(await say("named-isla-change", "Could you move my laser hair removal appointment to 12:45 PM on Saturday, December 26?"),
      /sent your request.*12:45 PM.*current time stays booked/i);
    const change = [...f.cases.values()].at(-1);
    assert.equal(change.details.relatedRequestKey, newVisit.event_key);
    assert.equal(change.details.messengerRequestAction, "change_time");
    assert.match(change.details.requestedTime, /December 26.*12:45 PM/);
    assert.equal(f.modelInputs.length, 0);
  } finally {
    clock.now = timestamp + 1000;
  }
});

test("Isla verifies missing patch-test details, offers only approved phone numbers and saves one requested handoff", async () => {
  for (const demo of [true, false]) {
    const f = fixture(null, null, () => ({intent: "answer", reply: "Yes, the clinic requires a separate visit."}));
    f.route.status = "connected";
    f.route.location.timezone = "Asia/Manila";
    f.route.location.messenger_facts = {services: "Laser hair removal: from ₱1,200 per session for small areas.",
      bookingMode: "requests", bookingRules: (demo ? "Demo reception number: " : "Clinic phone: ") + "+1 202-555-0142."};
    const messenger = f.make({pages: new Map([[pageId, {...page, selfService: true}]])});
    const start = Date.parse("2026-12-18T09:03:00Z");
    const say = async (id, text) => {
      await messenger.processPayload(payload(id, text, ++clock.now));
      return f.sends.at(-1).message.text;
    };
    try {
      clock.now = start;
      const booking = {event_key: "confirmed-laser-visit", account_id: accountId, location_id: locationId, kind: "booking.requested",
        details: {pageId, senderId: sender, service: "Laser hair removal", requestedTime: "Saturday, December 26, 2026 at 2:30 PM"}};
      f.cases.set(booking.event_key, booking);
      f.touch({action: "booked", appointment_at: "2026-12-26T06:30:00Z"});
      f.turns.set("laser-visit", {state: "sent", received_at: new Date(start - 1000).toISOString(), case_key: booking.event_key,
        conversation_key: outcomeKey("clinic_messenger_thread", accountId, locationId, pageId, sender),
        draft: {intent: "answer", reply: "Your laser hair removal appointment is booked."}});
      const fact = await say("ask-patch-policy", "Is a patch test included in the ₱1,200 starting price for laser hair removal, and would I need a separate appointment for it?");
      assert.match(fact, /from ₱1,200.*clinic can confirm whether a patch test is included.*separate visit/i);
      assert.doesNotMatch(fact, /can’t confirm|would you like me to ask/i);
      if (demo) assert.doesNotMatch(fact, /555-0142/);
      else assert.match(fact, /reach the clinic at \+1 202-555-0142/);
      assert.equal(f.cases.size, 1);
      const confirmation = "Is that Isla’s actual policy? Could someone at the clinic confirm whether it’s included and whether I need a separate appointment?";
      assert.match(await say("escalate-patch-question", confirmation), /sent your patch-test question/i);
      const handoff = [...f.cases.values()].at(-1);
      assert.equal(handoff.kind, "inquiry.followup_needed");
      assert.equal(handoff.details.relatedRequestKey, booking.event_key);
      assert.match(handoff.details.staffQuestion, /patch test.*separate appointment/i);
      assert.match(await say("repeat-patch-question", confirmation), /with the clinic team/i);
      assert.equal(f.cases.size, 2);
      assert.equal(f.modelInputs.length, 0);
    } finally {
      clock.now = timestamp + 1000;
    }
  }
});

test("Isla uses Tagalog consent only after a direct booking prompt", async () => {
  const f = fixture(null, null, ({message}) => {
    if (message === "That would suit me nicely") {
      return { schedulingReply: { kind: "accept" }, intent: "booking", reply: "It’s booked." };
    }
    assert.match(message, /^Can I book laser hair removal/);
    return {intent: "booking", service: "Laser hair removal", replyLanguage: "en",
      requestedDay: "Tuesday, December 29", requestedClock: "2 PM", reply: "Would you like to book that time?"};
  });
  f.route.status = "connected";
  f.route.location.timezone = "Asia/Manila";
  f.route.location.messenger_facts = {services: "Laser hair removal: from ₱1,200 per session for small areas.",
    bookingMode: "requests", hours: "Daily 10:00 AM to 6:00 PM."};
  const freshTestThread = outcomeKey("clinic_messenger_thread", accountId, locationId, pageId, sender);
  f.ledger.messengerAutoBookingAvailable = async () => true;
  const reservations = [];
  f.ledger.reserveMessengerAutoBooking = async (_route, key, _turn, details, primary) => {
    reservations.push({details, primary});
    return {status: "booked", starts_at: "2026-12-29T06:00:00Z", timezone: "Asia/Manila",
      reference: key.slice(0, 12), version: clock.now};
  };
  f.ledger.finishMessengerAutoBookingConfirmation = async () => {};
  const messenger = f.make({automaticBooking: true, freshTestThread,
    pages: new Map([[pageId, {...page, selfService: true}]])});
  const say = async (id, text) => {
    const message = payload(id, text, ++clock.now);
    await messenger.processPayload(message);
    return message;
  };
  try {
    clock.now = Date.parse("2026-12-18T09:31:00Z");
    await say("nova-review", "Can I book laser hair removal on Tuesday, December 29 at 2 PM Manila time? My name is Nova Stagingtest.");
    assert.match(f.sends.at(-1).message.text, /would you like me to book/i);
    await say("nova-patch", "Before I confirm, is a patch test included in the price, and would it need a separate visit?");
    assert.match(f.sends.at(-1).message.text, /clinic can confirm whether a patch test is included/i);
    await say("nova-ambiguous-tagalog", "sige po");
    assert.match(f.sends.at(-1).message.text, /I-book ko ba ang oras na iyon/i);
    assert.equal(reservations.length, 0);
    await say("nova-acknowledge", "k");
    assert.match(f.sends.at(-1).message.text, /Itutuloy ko na ba ang pag-book/i);
    assert.equal(reservations.length, 0);
    assert.equal(f.cases.size, 0);
    await say("nova-model-paraphrase", "That would suit me nicely");
    assert.match(f.sends.at(-1).message.text, /go ahead and book|book that time|I-book/i);
    assert.equal(reservations.length, 0, "A model-only interpretation cannot authorize a booking");

    const consent = await say("nova-tagalog-consent", "sige po");
    await messenger.processPayload(consent);
    assert.equal(reservations.length, 1);
    assert.equal(reservations[0].primary, "2026-12-29T14:00:00");
    assert.equal(reservations[0].details.patientName, "Nova Stagingtest");
    assert.equal(reservations[0].details.service, "Laser hair removal");
    assert.match(f.sends.at(-1).message.text, /Kumpirmado.*Disyembre 29.*2:00 PM/i);
    assert.equal(f.cases.size, 0, "The calendar reservation owns the booking record");
  } finally {
    clock.now = timestamp + 1000;
  }
});

test("English, Tagalog and Cebuano acknowledgements stay read-only across the booking lifecycle", async t => {
  const originalTime = clock.now;
  try {
    for (const [language, feeQuestion, acknowledgement, explicitConsent, reminderCommand, reminderAcknowledgement] of [
      ["English", "Is there a cancellation fee?", "Thanks.", "Yes, please.", "Email reminders", /Email reminders are on/],
      ["Tagalog", "May fee po ba kung mag-cancel ako?", "Sige po, salamat.", "Sige po.", "Paalala sa email", /May paalala ka/],
      ["Cebuano", "Naa bay bayad kung mag-cancel ko?", "Sige, salamat.", "Oo, palihog.", "Pahinumdom sa email", /Makadawat ka og pahinumdom/]
    ]) {
      for (const automatic of [false, true]) {
        await t.test(language + (automatic ? " automatic booking" : " staff-confirmed request"), async () => {
          const f = fixture(null, null, () => ({ intent: "answer", reply: "What else can I help with?", replyLanguage: "en" }));
          f.route.status = "connected";
          f.route.location.timezone = "Asia/Manila";
          f.route.location.messenger_facts = { services: "Skin consultation: ₱800.", bookingMode: "requests",
            hours: "Daily 10:00 AM to 6:00 PM.",
            bookingRules: "Cancellation policy: Give at least 24 hours’ notice to cancel. No cancellation fee." };
          const reservations = [];
          f.ledger.messengerAutoBookingAvailable = async () => automatic;
          f.ledger.reserveMessengerAutoBooking = async (_route, key, _turn, details, primary) => {
            reservations.push({ details, primary });
            return { status: "booked", starts_at: "2026-12-29T06:00:00Z", timezone: "Asia/Manila",
              reference: key.slice(0, 12), version: clock.now };
          };
          f.ledger.finishMessengerAutoBookingConfirmation = async () => {};
          const reminderOptIns = [];
          f.ledger.setAppointmentReminder = async (...args) => { reminderOptIns.push(args); return true; };
          const freshTestThread = outcomeKey("clinic_messenger_thread", accountId, locationId, pageId, sender);
          const messenger = f.make({ automaticBooking: automatic, freshTestThread, appointmentReminders: { channels: ["email"] },
            pages: new Map([[pageId, { ...page, selfService: true }]]) });
          clock.now = Date.parse("2026-12-21T04:00:00Z");
          let index = 0;
          const say = async message => {
            const event = payload("multilingual-consent-" + index++, message, ++clock.now);
            await messenger.processPayload(event);
            return event;
          };
          const latest = () => f.sends.at(-1).message.text;
          const writes = () => [f.cases.size, reservations.length];
          const noWrite = context => assert.deepEqual(writes(), [0, 0], context);

          await say(feeQuestion);
          assert.match(latest(), /24/);
          await say(acknowledgement);
          assert.match(latest(), /welcome|anuman|sapayan/i);
          noWrite("Acknowledgement after a fee answer");
          await say(explicitConsent);
          noWrite("Even an affirmative without a booking proposal cannot book a visit");

          await say("Can I book a skin consultation on Tuesday, December 29 at 2 PM Manila time? My name is Avery Consenttest.");
          assert.match(latest(), /Avery Consenttest.*(?:book|send|confirm)/is);
          await say(acknowledgement);
          noWrite("Acknowledgement after a direct booking prompt");

          await say(feeQuestion);
          assert.match(latest(), /24/);
          await say(language === "Tagalog" ? "ok, thanks" : acknowledgement);
          noWrite("Acknowledgement after a fee answer within the pending booking");
          await say("Could you confirm the date and time before I approve the booking?");
          assert.match(latest(), /Avery Consenttest.*(?:should I (?:go ahead and )?(?:book|send)|would you like me to (?:book|send))/is);
          const recap = [...f.turns.values()].at(-1).draft;
          assert.equal(recap.pendingAction, "review_booking_request");
          assert.equal(recap.autoBookingOffered, automatic);
          assert.match(recap.requestedTime, /December 29.*2(?::00)? PM/i);
          noWrite("Recapping the booking does not approve it");
          const consent = await say(explicitConsent);
          const expected = automatic ? [0, 1] : [1, 0];
          assert.deepEqual(writes(), expected, JSON.stringify(f.sends.map(row => row.message.text)));
          assert.ok(latest().includes(`“${reminderCommand}: you@example.com”`), latest());
          assert.deepEqual(reminderOptIns, [], "Booking approval alone does not opt in to emails");
          await messenger.processPayload(consent);
          await say(explicitConsent);
          assert.deepEqual(writes(), expected, "Delivery replay and a new message repeating consent cannot duplicate the booking");
          await say(acknowledgement);
          assert.deepEqual(writes(), expected, "Acknowledgement after booking or staff submission");
          assert.match(latest(), /welcome|anuman|sapayan/i);
          if (automatic) assert.equal(reservations[0].primary, "2026-12-29T14:00:00");
          else {
            const [request] = f.cases.values();
            assert.equal(request.kind, "booking.requested");
            assert.match(request.details.requestedTime, /December 29.*2(?::00)? PM/i);
            await say(`${reminderCommand}: avery@example.test`);
            assert.match(latest(), reminderAcknowledgement);
            assert.deepEqual(reminderOptIns.map(args => args.slice(3, 6)), [[request.event_key, "email", "avery@example.test"]]);
            assert.deepEqual(writes(), expected, "Opting in does not create a second booking");
          }
        });
      }
    }
  } finally {
    clock.now = originalTime;
  }
});

test("Isla understands spoken Tagalog and Cebuano appointment times before asking for consent", async () => {
  const examples = [
    ["Pwede po ba akong mag-book ng skin consultation sa Lunes, January 4, 2027, alas dos ng hapon? Mira Localtest ang pangalan ko.",
      "tl", "2:00 PM", /Mira Localtest/],
    ["Pwede ko mag-book og skin consultation sa Lunes, alas tres sa hapon? My name is Mira Localtest.",
      "ceb", "3:00 PM", /Mira Localtest/],
    ["Pwede ko mag-book og skin consultation sa Lunes, alas onse sa buntag? My name is Mira Localtest.",
      "ceb", "11:00 AM", /Mira Localtest/],
    ["Pwede po ba akong mag-book ng skin consultation sa Lunes, alas dos? Mira Localtest ang pangalan ko.",
      "tl", "", /2:00 PM/]
  ];
  try {
    clock.now = Date.parse("2026-12-19T02:20:00Z");
    for (const [index, [message, language, requestedClock, wording]] of examples.entries()) {
      const f = fixture(null, null, () => ({
        intent: "booking", service: "Skin consultation", replyLanguage: language, reply: "What time?"
      }));
      f.route.status = "connected";
      f.route.location.timezone = "Asia/Manila";
      f.route.location.messenger_facts = {
        services: "Skin consultation: ₱500.", hours: "Daily 10 AM to 6 PM.", bookingMode: "requests"
      };
      const messenger = f.make({pages: new Map([[pageId, {...page, selfService: true}]])});
      await messenger.processPayload(payload("spoken-clock-" + index, message, ++clock.now));
      const { draft } = [...f.turns.values()].at(-1);
      assert.equal(draft.requestedClock, requestedClock);
      assert.equal(draft.replyLanguage, language);
      assert.equal(draft.pendingAction, requestedClock ? "review_booking_request" : "clarify_booking_clock");
      assert.match(f.sends.at(-1).message.text, wording);
      assert.equal(f.cases.size, 0);
      if (index === 0) {
        assert.match(draft.requestedTime, /^Monday, January 4, 2027 at 2:00 PM$/);
        await messenger.processPayload(payload("spoken-clock-consent", "sige po", ++clock.now));
        assert.equal(f.cases.size, 1);
        assert.equal([...f.cases.values()][0].details.requestedTime, draft.requestedTime);
      }
    }
  } finally {
    clock.now = timestamp + 1000;
  }
});

test("requests to speak to reception offer a call, and explicit chat handoffs link once", async () => {
  const examples = [
    ["Can I talk directly to someone in the clinic?", "Can I speak to reception and have them reply here?", "en", /sent your message to reception/i],
    ["Pwede po ba akong makipag-usap sa receptionist?", "Pwede po ba akong makipag-usap sa receptionist at sumagot po dito?", "tl", /naipasa.*sa reception/i],
    ["Pwede ko makig-istorya sa receptionist bahin sa akong appointment?", "Pwede ko makig-istorya sa receptionist ug motubag dinhi?", "ceb", /gipasa.*sa reception/i]
  ];
  for (const [index, [text, handoffText, language, sent]] of examples.entries()) {
    const f = fixture(null, null, () => assert.fail("A direct request for reception should not require a model response"));
    f.route.status = "connected";
    f.route.location.timezone = "Asia/Manila";
    f.route.location.messenger_facts = {hours: "Monday to Saturday, 10 AM to 6 PM.", bookingMode: "requests",
      bookingRules: (index === 2 ? "Demo reception number: " : "Clinic phone: ") + "+1 202-555-0142."};
    const thread = outcomeKey("clinic_messenger_thread", accountId, locationId, pageId, sender);
    const messenger = f.make({pages: new Map([[pageId, {...page, selfService: true}]])});
    const say = async (id, message) => {
      await messenger.processPayload(payload(id, message, ++clock.now));
      return f.sends.at(-1).message.text;
    };
    try {
      clock.now = Date.parse("2026-12-18T09:46:00Z");
      const booking = {event_key: "isla-reception-visit", account_id: accountId, location_id: locationId, kind: "booking.requested",
        details: {pageId, senderId: sender, service: "Laser hair removal", requestedTime: "Wednesday, December 30, 2026 at 2:00 PM"}};
      f.cases.set(booking.event_key, booking);
      f.turns.set("isla-reception-visit", {state: "sent", conversation_key: thread, case_key: booking.event_key,
        received_at: new Date(clock.now - 100).toISOString(), draft: {intent: "answer", reply: "Your visit is booked."}});
      f.touch({action: "booked", appointment_at: "2026-12-30T06:00:00Z"});
      assert.match(await say("routine-hours", "What are your opening hours?"), /10 AM to 6 PM/i);
      assert.equal(f.cases.size, 1);
      const originalCase = f.ledger.messengerCase;
      f.ledger.messengerCase = async (...args) => {
        const found = await originalCase(...args);
        return found?.event_key === booking.event_key ? found : found ? {...found, staffAction: null} : null;
      };
      const phoneReply = await say("initial-reception-request", text);
      assert.equal(f.cases.size, 1);
      if (index === 2) assert.doesNotMatch(phoneReply, /555-0142/);
      else assert.match(phoneReply, /555-0142/);
      const reply = await say("handoff-request", handoffText);
      assert.match(reply, sent);
      if (index === 2) assert.doesNotMatch(reply, /555-0142/);
      else assert.match(reply, /555-0142/);
      const handoff = [...f.cases.values()].at(-1);
      assert.equal(handoff.details.replyLanguage, language);
      assert.equal(handoff.details.relatedRequestKey, booking.event_key);
      assert.equal(handoff.kind, "inquiry.followup_needed");
      assert.equal(handoff.details.messengerRequestAction, "follow_up");

      const [, otherText] = examples[(index + 1) % examples.length];
      const repeat = await say("repeat-in-another-language", otherText);
      assert.match(repeat, /already has your message|naa na sa reception|nasa reception na/i);
      assert.equal(f.cases.size, 2);
    } finally {
      clock.now = timestamp + 1000;
    }
  }
});

test("Isla grounds bundled questions, free consultations and closed times in saved facts", async () => {
  const f = fixture(null, null, () => ({
    intent: "booking", service: "Skin consultation", requestedDay: "tomorrow", requestedClock: "3 PM",
    replyLanguage: "en", reply: "I can book that."
  }));
  f.route.status = "connected";
  f.route.location.timezone = "Asia/Manila";
  f.route.location.messenger_facts = {
    hours: "Monday to Saturday, 10 AM to 6 PM Manila time. Closed Sunday.",
    services: "Skin consultation: ₱800.\nLaser hair removal: from ₱1,200 per session.",
    bookingRules: "Insurance policy: Visits are self-pay.\nClinic phone: +1 202-555-0142.",
    bookingMode: "requests"
  };
  const messenger = f.make({ pages: new Map([[pageId, { ...page, selfService: true }]]) });
  const say = async (id, message) => {
    await messenger.processPayload(payload(id, message, ++clock.now));
    return f.sends.at(-1).message.text;
  };
  try {
    clock.now = Date.parse("2026-12-19T04:00:00Z");
    assert.match(await say("bundle", "What services do you got? What times you got available? Do you take insurance? When are your opening hours?"),
      /Skin consultation.*10 AM to 6 PM.*self-pay.*service and day/is);
    assert.match(await say("tomiorrow", "Can I drop by tomiorrow?"), /closed tomorrow \(Sunday\)/i);
    assert.match(await say("free-price", "You got free consulting I can book?"), /free bookable consultation listed.*₱800/i);
    assert.match(await say("early", "Got Monday at 7 am available?"), /closed at 7 am/i);
    assert.match(await say("short-call", "Can I call?"), /call reception at \+1 202-555-0142/i);
    assert.match(await say("thai", "Hello, do you speak Thai?"), /English, Tagalog, or Cebuano/i);
    assert.match(await say("dental", "I need to fix my teeth"), /services listed.*aesthetic.*dental clinic/i);
    assert.match(await say("thanks", "ok thaanks"), /You’re welcome!/i);
    assert.match(await say("closed-booking", "Please book skin consultation tomorrow at 3 PM."), /closed on Sundays/i);
    assert.equal(f.cases.size, 0);
  } finally {
    clock.now = timestamp + 1000;
  }
});

test("Isla follows a language switch and carries each language across brief replies", async () => {
  const f = fixture(null, null, ({ message }) => {
    assert.match(message, /What are your opening hours/);
    return {intent: "answer", replyLanguage: "en", reply: "We’re open Monday to Saturday, 10 AM to 6 PM."};
  });
  f.route.status = "connected";
  f.route.location.timezone = "Asia/Manila";
  f.route.location.messenger_facts = {
    services: "Laser hair removal: from ₱1,200 per session for small areas.",
    hours: "Monday to Saturday, 10 AM to 6 PM Manila time. Closed Sunday.", bookingMode: "requests"
  };
  const messenger = f.make({pages: new Map([[pageId, {...page, selfService: true}]])});
  const say = async (id, text) => {
    await messenger.processPayload(payload(id, text, ++clock.now));
    return f.sends.at(-1).message.text;
  };
  try {
    clock.now = Date.parse("2026-12-19T02:20:00Z");
    assert.match(await say("language-en", "What are your opening hours?"), /Monday to Saturday/);
    assert.match(await say("language-tl", "Anong oras po kayo bukas?"), /Lunes hanggang Sabado.*oras sa Manila.*Sarado tuwing Linggo/i);
    assert.match(await say("language-tl-details", "Kasama po ba ang patch test sa presyo ng laser hair removal?"),
      /mula sa ₱1,200.*makukumpirma ng clinic/i);
    assert.match(await say("language-tl-short", "k"), /Sige po/i);
    assert.match(await say("language-tl-neutral", "Thank you"), /Walang anuman/i);
    assert.match(await say("language-ceb", "Unsang orasa mo abli?"), /Lunes hangtod Sabado.*Sirado kada Domingo/i);
    assert.match(await say("language-ceb-neutral", "Salamat"), /Walay sapayan/i);
    assert.match(await say("language-mixed", "Salamat po! What are your opening hours on Sundays?"), /closed on Sundays/i);
    assert.match(await say("language-en-neutral", "Thank you"), /You’re welcome/i);
    assert.equal(f.cases.size, 0);
  } finally {
    clock.now = timestamp + 1000;
  }
});

test("staff reschedule sends the edited confirmation only once for the saved revision", async () => {
  const revision = "2026-12-17T06:00:00.123456+00:00";
  const scope = { accountId, locationId, eventKey: "a".repeat(64), revision };
  const job = { account_id: accountId, location_id: locationId, event_key: scope.eventKey,
    page_id: pageId, sender_id: sender, revision, kind: "confirmation" };
  const messages = [];
  let delivery, stillDue = true, accept = true;
  const messenger = createClinicMessenger({
    pages: new Map(), appSecret: "test-secret", resolveSelfServicePage: async () => page,
    getStoredPageToken: async () => "page-key",
    logger: { warn() {} },
    ledger: {
      async staffMessengerConfirmation(input) {
        assert.deepEqual(input, scope);
        return { status: delivery || "ready", job };
      },
      async messengerLocation() { return { status: "connected", account_id: accountId, location_id: locationId }; },
      async claimStaffMessengerConfirmation() {
        if (delivery) return delivery;
        delivery = "claimed";
        return null;
      },
      async messengerDeliveryStillDue() { return stillDue; },
      async resolveMessengerDelivery(_job, state) { delivery = state; }
    },
    async fetchImpl(_url, options) {
      messages.push(JSON.parse(options.body));
      return Response.json(accept ? { message_id: "message-1" } : {}, { status: accept ? 200 : 503 });
    }
  });
  assert.deepEqual(await messenger.staffRescheduleConfirmation(scope), { status: "ready" });
  assert.equal(messages.length, 0);
  await Promise.all([
    messenger.staffRescheduleConfirmation(scope, "See you Saturday at 3 PM!"),
    messenger.staffRescheduleConfirmation(scope, "See you Saturday at 3 PM!")
  ]);
  assert.deepEqual(messages, [{
    recipient: { id: sender }, messaging_type: "UPDATE", message: { text: "See you Saturday at 3 PM!" }
  }]);
  assert.deepEqual(await messenger.staffRescheduleConfirmation(scope), { status: "sent" });
  delivery = undefined;
  stillDue = false;
  assert.deepEqual(await messenger.staffRescheduleConfirmation(scope, "Stale message"), { status: "skipped" });
  assert.equal(messages.length, 1);
  delivery = undefined;
  stillDue = true;
  accept = false;
  assert.deepEqual(await messenger.staffRescheduleConfirmation(scope, "Pending delivery"), { status: "needs_review" });
});

test("staff approval and repeated Messenger consent send one confirmation at the saved time", async () => {
  const originalTime = clock.now;
  const f = fixture(null, null, () => ({ intent: "answer", reply: "What would you like help with?" }));
  f.route.status = "connected";
  f.route.location.timezone = "Asia/Manila";
  f.route.location.messenger_facts = { bookingMode: "requests", services: "Skin consultation: ₱800.",
    hours: "Monday to Saturday, 10:00 AM to 6:00 PM Manila time." };
  let staffJob, delivery = "ready";
  f.ledger.staffMessengerConfirmation = async () => staffJob ? { status: delivery, job: staffJob } : { status: "changed" };
  f.ledger.claimStaffMessengerConfirmation = async () => {
    if (delivery !== "ready") return delivery;
    delivery = "claimed";
    return null;
  };
  f.ledger.messengerDeliveryStillDue = async job => job.revision === staffJob.revision;
  f.ledger.resolveMessengerDelivery = async (_job, state) => { delivery = state; };
  const config = { pages: new Map([[pageId, { ...page, selfService: true }]]),
    resolveSelfServicePage: async () => ({ ...page, selfService: true }), getStoredPageToken: async () => "page-key" };
  const messenger = f.make(config);
  const replayWorker = f.make(config);
  try {
    clock.now = Date.parse("2026-12-21T04:00:00Z");
    await messenger.processPayload(payload("request-before-staff", "Can I book a skin consultation on Tuesday, December 29 at 2 PM Manila time? My name is Remy Staffrace.", ++clock.now));
    const approval = payload("consent-before-staff", "Yes, please.", ++clock.now);
    await messenger.processPayload(approval);
    assert.equal(f.cases.size, 1);
    const [request] = f.cases.values();
    const scope = { accountId, locationId, eventKey: request.event_key, revision: new Date(++clock.now).toISOString() };
    assert.deepEqual(await messenger.staffBookingConfirmation(scope, { send: true }), { status: "changed" });
    staffJob = { account_id: accountId, location_id: locationId, event_key: request.event_key, page_id: pageId,
      sender_id: sender, revision: scope.revision, kind: "confirmation", version: clock.now, service: "Skin consultation",
      appointment_at: "2026-12-29T07:00:00Z", timezone: "Asia/Manila" };
    f.touch({ action: "booked", appointment_at: staffJob.appointment_at, created_at: staffJob.revision });
    await Promise.all([
      messenger.staffBookingConfirmation(scope, { send: true }),
      replayWorker.staffBookingConfirmation(scope, { send: true }),
      replayWorker.processPayload(approval),
      messenger.processPayload(payload("short-consent-after-staff", "sige po", ++clock.now))
    ]);
    const confirmations = f.sends.filter(({ message }) => /skin consultation.*(?:confirmed|you’re booked)|kumpirmado/i.test(message.text));
    assert.equal(confirmations.length, 1, JSON.stringify(f.sends.map(({ message }) => message.text)));
    assert.match(confirmations[0].message.text, /December 29.*3:00 PM.*Manila time/i);
    assert.deepEqual([...f.cases.keys()], [request.event_key]);
    assert.equal(delivery, "sent");
  } finally {
    clock.now = originalTime;
  }
});

test("staff booking confirmation retries an explicit Meta rejection without rebooking or repeating a send", async () => {
  const revision = "2026-12-17T06:00:00.123456+00:00";
  const scope = { accountId, locationId, eventKey: "a".repeat(64), revision };
  const job = { account_id: accountId, location_id: locationId, event_key: scope.eventKey,
    page_id: pageId, sender_id: sender, revision, kind: "confirmation", version: 1,
    appointment_at: "2027-01-11T07:00:00Z", timezone: "Asia/Manila", service: "Glow Reset facial" };
  const sends = [];
  let delivery = "ready", booked = false, reject = true, restricted = false;
  const alerts = new Map();
  const messenger = createClinicMessenger({
    pages: new Map(), appSecret: "test-secret", resolveSelfServicePage: async () => page,
    getStoredPageToken: async () => "page-key", logger: { warn() {} },
    async recordOutcome(event) {
      if (!alerts.has(event.event_key)) alerts.set(event.event_key, event);
      if (event.details.messengerRestriction) restricted = true;
    },
    ledger: {
      async staffMessengerConfirmation(input, initial) {
        assert.deepEqual(input, scope);
        assert.equal(initial, true);
        return booked ? { status: delivery, job } : { status: "changed" };
      },
      async messengerLocation() { return { status: "connected", account_id: accountId, location_id: locationId,
        location: { alert_email: "clinic@example.test" } }; },
      async messengerPageSendRestricted(route, candidatePage) {
        assert.equal(route.account_id, accountId);
        assert.equal(candidatePage, pageId);
        return restricted;
      },
      async claimStaffMessengerConfirmation(_job, retry) {
        if (delivery !== (retry ? "rejected" : "ready")) return delivery;
        delivery = "claimed";
        return null;
      },
      async messengerDeliveryStillDue() { return booked; },
      async messengerCase() { return { details: { replyLanguage: "en" } }; },
      async resolveMessengerDelivery(_job, state) { delivery = state; }
    },
    async fetchImpl(_url, options) {
      sends.push(JSON.parse(options.body));
      return reject ? Response.json({ error: { code: 10, error_subcode: 1893063 } }, { status: 400 }) : Response.json({ message_id: "sent" });
    }
  });
  const send = () => messenger.staffBookingConfirmation(scope, { send: true });
  const retry = () => messenger.staffBookingConfirmation(scope, { send: true, retry: true });
  assert.deepEqual(await send(), { status: "changed" });
  assert.equal(sends.length, 0);
  booked = true;
  assert.deepEqual(await send(), { status: "rejected" });
  assert.equal(booked, true);
  assert.deepEqual(await send(), { status: "rejected" });
  assert.equal(sends.length, 1);
  assert.deepEqual(await retry(), { status: "needs_review" });
  assert.equal(sends.length, 1, "No send while a Page restriction is active");
  assert.equal(alerts.size, 1);
  assert.equal([...alerts.values()][0].notify_to, "clinic@example.test");
  restricted = false;
  reject = false;
  await Promise.all([retry(), retry()]);
  assert.deepEqual(await retry(), { status: "sent" });
  assert.equal(sends.length, 2);
  assert.equal(sends[1].recipient.id, sender);
  assert.match(sends[1].message.text, /Glow Reset facial.*confirmed.*January 11.*3:00 PM.*Manila time/i);
});

test("an automatic booking records a rejected confirmation and webhook replay does not reserve again", async () => {
  const f = fixture();
  f.route.status = "connected";
  f.route.location.timezone = "Asia/Manila";
  f.route.location.messenger_facts = { services: "Skin consultation: ₱800.", hours: "Daily 10 AM to 6 PM.", bookingMode: "requests" };
  f.ledger.messengerAutoBookingAvailable = async () => true;
  let reservations = 0;
  f.ledger.reserveMessengerAutoBooking = async (_route, key) => {
    reservations++;
    return { status: "booked", starts_at: "2026-12-22T06:00:00Z", timezone: "Asia/Manila", reference: key.slice(0, 12), version: clock.now };
  };
  const results = [];
  f.ledger.finishMessengerAutoBookingConfirmation = async (_route, _key, _turn, sent, rejected) => results.push({ sent, rejected });
  const freshTestThread = outcomeKey("clinic_messenger_thread", accountId, locationId, pageId, sender);
  const messenger = f.make({ automaticBooking: true, freshTestThread, pages: new Map([[pageId, { ...page, selfService: true }]]) });
  const originalTime = clock.now;
  try {
    clock.now = Date.parse("2026-12-19T03:30:00Z");
    await messenger.processPayload(payload("reject-auto-draft", "Can I book a skin consultation Tuesday, December 22 at 2 PM? My name is Morgan Evalpatient.", ++clock.now));
    assert.match(f.sends.at(-1).message.text, /like me to book/i);
    f.failSend(Response.json({ error: { code: 10, error_subcode: 1893063 } }, { status: 400 }));
    const consent = payload("reject-auto-consent", "Yes.", ++clock.now);
    await messenger.processPayload(consent);
    assert.deepEqual(results, [{ sent: false, rejected: true }]);
    await messenger.processPayload(consent);
    assert.equal(reservations, 1);
    assert.equal(f.cases.size, 1, "Only one staff alert is created when the webhook is replayed");
    const [alert] = f.cases.values();
    assert.equal(alert.kind, "inquiry.followup_needed");
    assert.match(alert.summary, /Messenger reply failed.*restricted sending/);
    assert.equal(alert.notify_to, "clinic@example.test");
    assert.equal(alert.details.messengerRestriction, true);
    assert.ok(alert.details.deliveryBookingKey);
    assert.equal(f.sends.length, 2, "The rejected Messenger reply is not retried");
  } finally {
    clock.now = originalTime;
  }
});

test("Aesthetics urgency and personal risk do not assume dentistry; serious warnings take precedence", async () => {
  const f=fixture(null,null,()=>({intent:"answer",reply:"The clinic can explain the general procedure."}));
  f.route.status="connected";
  f.route.location.timezone="Asia/Manila";
  f.route.location.messenger_facts={services:"Skin consultation: ₱800. Laser facial: ₱2000.",bookingMode:"requests"};
  const messenger=f.make({pages:new Map([[pageId,{...page,clinicName:"Synthetic Aesthetics",selfService:true}]])});
  await messenger.processPayload(payload("aesthetic-info","What does a skin consultation involve?",timestamp));
  assert.ok(f.modelInputs.length);
  const prompt=f.modelInputs[0].messages[0].content;
  assert.doesNotMatch(prompt,/suggest calling a nearby dental clinic|risks to a dentist|say what a dentist/i);
  assert.match(prompt,/appropriately qualified clinician/);
  await messenger.processPayload(payload("aesthetic-urgent","Is there an urgent appointment available?",timestamp+100));
  assert.match(f.sends.at(-1).message.text,/appropriate healthcare provider/i);
  assert.doesNotMatch(f.sends.at(-1).message.text,/dentist|dental/i);
  await messenger.processPayload(payload("aesthetic-contact","Who do I contact?",timestamp+200));
  assert.doesNotMatch(f.sends.at(-1).message.text,/dentist|dental/i);
  await messenger.processPayload(payload("aesthetic-warning","How much is laser facial? I have trouble breathing",timestamp+300));
  assert.match(f.sends.at(-1).message.text,/emergency department now/);
  assert.equal(f.cases.size,1);
  assert.equal([...f.cases.values()][0].details.urgentSafetyAlert,true);
});

test("emergency advice sends before alert storage; failed alert persistence retries without repeating advice", async()=>{
  const f=fixture(null,null,()=>({intent:"answer",reply:"Routine"}));
  f.route.status="connected";
  f.route.location.messenger_facts={services:"Skin consultation",bookingMode:"requests"};
  let attempts=0;
  const saved=new Map();
  const messenger=f.make({pages:new Map([[pageId,{...page,selfService:true}]]),async recordOutcome(row){
    assert.equal(f.sends.length,1,"Urgent reply must be sent before handoff storage");
    assert.equal(row.kind,"inquiry.followup_needed");
    assert.equal(row.details.urgentSafetyAlert,true);
    if(++attempts===1) throw Error("injected transient alert write fault");
    saved.set(row.event_key,row);
  }});
  const event=payload("urgent-alert-retry","I have trouble breathing",timestamp);
  await assert.rejects(messenger.processPayload(event));
  await messenger.processPayload(event);
  assert.equal(f.sends.length,1);
  assert.equal(saved.size,1);
  assert.equal(f.modelInputs.length,0);
});

test("staff offer pilot binds an explicit patient acceptance to one untouched request, not an automatic booking", async () => {
  const f=fixture(null,null,()=>({intent:"booking",service:"Skin consultation",requestedDay:"Monday, November 9, 2026",requestedClock:"3 PM",reply:"Would you like to book?"}));
  f.route.status="connected";
  f.route.location.timezone="Asia/Manila";
  f.route.location.messenger_facts={services:"Skin consultation: ₱800.",hours:"Daily 10 AM to 6 PM Manila time.",bookingMode:"requests"};
  const freshTestThread=outcomeKey("clinic_messenger_thread",accountId,locationId,pageId,sender);
  const options={pages:new Map([[pageId,{...page,selfService:true}]]),freshTestThread,staffOfferPilot:true};
  const m=f.make(options);
  await m.processPayload(payload("offer-intake","Can I book a skin consultation on Monday, November 9 at 3 PM? My name is Casey Example.",timestamp));
  await m.processPayload(payload("offer-consent","Yes, please.",timestamp+100));
  assert.equal(f.cases.size,1);
  const request=[...f.cases.values()][0];
  assert.match(request.details.requestedTime,/3 PM/);
  const echo=(mid,text,at,app)=>({object:"page",entry:[{id:pageId,messaging:[{timestamp:at,sender:{id:pageId},recipient:{id:sender},message:{mid,text,is_echo:true,...(app&&{app_id:app})}}]}]});
  const proposed="Sorry, 3 PM is no longer available. Would 4 PM Manila time work for you instead? It is not booked yet.";
  const sent=f.sends.length;
  await m.processPayload(echo("own-echo",proposed,timestamp+200,appId));
  assert.equal(f.sends.length,sent);
  assert.equal([...f.turns.values()].filter(t=>t.draft.staffPageEcho).length,0);
  await m.processPayload(echo("ambiguous-offer","Would 4 PM or 5 PM work instead?",timestamp+220));
  assert.equal([...f.turns.values()].filter(t=>t.draft.staffAlternative).length,0);
  await m.processPayload(payload("ambiguous-yes","Yes.",timestamp+240));
  assert.match(request.details.requestedTime,/3 PM/);
  const sentBeforeOffer=f.sends.length;
  await m.processPayload(echo("staff-offer",proposed,timestamp+300));
  assert.equal(f.sends.length,sentBeforeOffer);
  assert.match(request.details.requestedTime,/3 PM/);
  assert.equal([...f.turns.values()].filter(t=>t.draft.staffAlternative).length,1);
  // New service instance: the offer is durable, not in the process cache.
  const restarted=f.make(options);
  await restarted.processPayload(payload("accept-offer","Yes.",timestamp+400));
  assert.equal(f.cases.size,1);
  assert.match(request.details.requestedTime,/4 PM/);
  assert.match(f.sends.at(-1).message.text,/wait for their booking confirmation/i);
  assert.doesNotMatch(f.sends.at(-1).message.text,/you.re booked/i);
  await restarted.processPayload(payload("accept-offer","Yes.",timestamp+400));
  assert.equal(f.cases.size,1);
  assert.equal(request.details.messengerAmendments.length,1);
});

test("staff offer pilot guards corrections, language switches, superseding messages and staff races", async t => {
  for (const [label, response, intervention, accepts] of [
    ["Tagalog acceptance", "Opo.", null, true],
    ["Cebuano acceptance", "Oo.", null, true],
    ["Correction is not consent to offered slot", "Yes, but make it 5 PM.", null, false],
    ["Decline", "No, thank you.", null, false],
    ["New ambiguous staff offer", "Yes.", "Would 5 PM or 6 PM work instead?", false],
    ["Staff already claimed request", "Yes.", "claimed", false]
  ]) await t.test(label, async () => {
    const f=fixture(null,null,()=>({intent:"booking",service:"Skin consultation",requestedDay:"Monday, November 9, 2026",requestedClock:"3 PM",reply:"Would you like to book?"}));
    f.route.status="connected";
    f.route.location.timezone="Asia/Manila";
    f.route.location.messenger_facts={services:"Skin consultation: ₱800.",hours:"Daily 10 AM to 6 PM Manila time.",bookingMode:"requests"};
    const freshTestThread=outcomeKey("clinic_messenger_thread",accountId,locationId,pageId,sender);
    const m=f.make({pages:new Map([[pageId,{...page,selfService:true}]]),freshTestThread,staffOfferPilot:true});
    const echo=(mid,text,at)=>({object:"page",entry:[{id:pageId,messaging:[{timestamp:at,sender:{id:pageId},recipient:{id:sender},message:{mid,text,is_echo:true}}]}]});
    await m.processPayload(payload("intake","Can I book a skin consultation on Monday, November 9 at 3 PM? My name is Casey Example.",timestamp));
    await m.processPayload(payload("consent","Yes, please.",timestamp+100));
    assert.equal(f.cases.size,1);
    const request=[...f.cases.values()][0];
    await m.processPayload(echo("offer","Sorry, 3 PM is no longer available. Would 4 PM Manila time work for you instead? It is not booked yet.",timestamp+200));
    if (intervention==="claimed") f.touch();
    else if (intervention) await m.processPayload(echo("newer-offer",intervention,timestamp+300));
    await m.processPayload(payload("patient-answer",response,timestamp+400));
    assert.match(request.details.requestedTime,label.startsWith("Correction")?/5:00 PM/:accepts?/4 PM/:/3 PM/);
    if(label.startsWith("Correction")) {
      await m.processPayload(payload("yes-after-correction","Yes.",timestamp+500));
      assert.match(request.details.requestedTime,/5:00 PM/);
      assert.equal(request.details.messengerAmendments.length,1);
    }
    assert.doesNotMatch(f.sends.at(-1).message.text,/you.re booked/i);
    if (accepts) {
      assert.equal(f.cases.size,1);
      assert.equal(request.details.messengerAmendments.length,1);
    }
  });
});

test("safety language detection does not treat ordinary appointment urgency or mild facial redness as a severe warning", async()=>{
  const f=fixture(null,null,()=>({intent:"answer",reply:"The clinic can assess your concern.",replyLanguage:"en"}));
  f.route.status="connected";
  f.route.location.messenger_facts={services:"Skin consultation",bookingMode:"requests"};
  const m=f.make({pages:new Map([[pageId,{...page,selfService:true,clinicName:"Synthetic Aesthetics"}]])});
  for(const [i,message] of ["Is there an urgent appointment available?","My skin is a little red after a facial. Can I ask the clinic?","May open slot po ba bukas?","Yesterday I had trouble breathing but I feel fine now.","Can a facial cause difficulty breathing?","I have a blocked nose."].entries()){
    await m.processPayload(payload("safety-negative-"+i,message,timestamp+i*100));
    assert.ok([...f.cases.values()].every(row=>!row.details.urgentSafetyAlert));
    assert.doesNotMatch(f.sends.at(-1).message.text,/emergency department now|emergency department ngayon|emergency department karon/i);
  }
});

test("model prose cannot assert a booking, cancellation, reschedule or request submission without a server outcome", async t => {
  for (const [i,reply] of ["Your appointment is confirmed.", "I've cancelled your booking.",
    "Your visit has been successfully rescheduled.", "We've sent your request.", "Kumpirmado na ang appointment mo.",
    "Gi-cancel na ang imong appointment.", "We have you down for Friday."].entries()) await t.test(reply,async()=>{
    const f=fixture(null,null,()=>({intent:"answer",reply,replyLanguage:"en"}));
    f.route.status="connected";
    f.route.location.messenger_facts={services:"Skin consultation",bookingMode:"requests"};
    const m=f.make({pages:new Map([[pageId,{...page,selfService:true}]])});
    await m.processPayload(payload("status-guard-"+i,"Could you tell me more about the clinic?",timestamp));
    assert.match(f.sends.at(-1).message.text,/can’t verify that status/i);
    assert.equal(f.cases.size,0);
  });
});

test("unknown status is not a confirmation; multilingual cancellation reaches staff only after identifying a real visit",async()=>{
  const f=fixture(null,null,()=>({intent:"answer",reply:"Confirmed!"}));
  f.route.status="connected";
  f.route.location.timezone="Asia/Manila";
  f.route.location.messenger_facts={services:"Skin consultation",bookingMode:"requests"};
  const m=f.make({pages:new Map([[pageId,{...page,selfService:true}]])});
  await m.processPayload(payload("status-no-record","Am I booked?",timestamp));
  assert.match(f.sends.at(-1).message.text,/can’t verify a confirmed appointment/i);
  const original={event_key:"cancel-local-visit",account_id:accountId,location_id:locationId,kind:"booking.requested",
    details:{pageId,senderId:sender,service:"Skin consultation",requestedTime:"Monday, November 9 at 3 PM",patientName:"Test Patient"}};
  f.cases.set(original.event_key,original);
  await m.processPayload(payload("cancel-local","Palihog i-cancel ang akong appointment.",timestamp+100));
  const tasks=[...f.cases.values()].filter(c=>c.details.messengerRequestAction==="cancel");
  assert.equal(tasks.length,1);
  assert.equal(tasks[0].details.relatedRequestKey,original.event_key);
  assert.equal(original.staffAction,undefined);
  await m.processPayload(payload("cancel-local-repeat","Palihog i-cancel ang akong appointment.",timestamp+200));
  assert.equal(f.cases.size,2);
});

test("extra emergency signs and contextual safety screen interrupt a booking before consent",async t=>{
  for(const [i,message] of ["I have chest pressure right now.","Nawalan po ako ng malay.","Sakit kaayo akong dughan.",
    "I cannot get enough air, but can I still book?"].entries()) await t.test(message,async()=>{
    const f=fixture(null,null,()=>({intent:"booking",service:"Skin consultation",requestedDay:"Monday, November 9",requestedClock:"3 PM",reply:"Would you like to book?"}));
    f.route.status="connected"; f.route.location.timezone="Asia/Manila";
    f.route.location.messenger_facts={services:"Skin consultation",bookingMode:"requests"};
    const m=f.make({pages:new Map([[pageId,{...page,selfService:true}]])});
    await m.processPayload(payload("start-"+i,"Can I book a skin consultation Monday, November 9 at 3 PM? My name is Casey Example.",timestamp));
    await m.processPayload(payload("safety-"+i,message,timestamp+100));
    assert.match(f.sends.at(-1).message.text,/emergency services/i);
    await m.processPayload(payload("stale-yes-"+i,"Yes.",timestamp+200));
    assert.equal(f.cases.size,1);
    assert.equal([...f.cases.values()][0].details.urgentSafetyAlert,true);
    assert.equal([...f.cases.values()][0].kind,"inquiry.followup_needed");
  });
});

test("model emergency override replaces even a booking-shaped draft and creates urgent followup",async()=>{
  const f=fixture(null,null,()=>({intent:"booking",safetyEmergency:true,reply:"Your appointment is confirmed."}));
  f.route.status="connected";
  f.route.location.messenger_facts={services:"Skin consultation",bookingMode:"requests"};
  const m=f.make({pages:new Map([[pageId,{...page,selfService:true}]])});
  await m.processPayload(payload("semantic-override","Everything went black after the treatment.",timestamp));
  assert.match(f.sends.at(-1).message.text,/emergency services/i);
  const [row]=f.cases.values();
  assert.equal(row.details.urgentSafetyAlert,true);
  assert.equal(row.kind,"inquiry.followup_needed");
});

test("a nonpersisted cancellation cannot be acknowledged as sent",async()=>{
  const f=fixture();
  f.route.status="connected";
  f.route.location.timezone="Asia/Manila";
  f.route.location.messenger_facts={services:"Skin consultation",bookingMode:"requests"};
  f.cases.set("existing",{event_key:"existing",account_id:accountId,location_id:locationId,kind:"booking.requested",
    details:{pageId,senderId:sender,service:"Skin consultation",requestedTime:"Monday, November 9 at 3 PM"}});
  const m=f.make({pages:new Map([[pageId,{...page,selfService:true}]]),recordOutcome:async()=>({stored:false})});
  await assert.rejects(m.processPayload(payload("cancel-write-fail","Please cancel my appointment.",timestamp)),/Clinic Messenger processing failed/);
  assert.equal(f.sends.length,0);
  assert.equal(f.cases.size,1);
});

test("safety model failure suspends booking and retains an urgent staff item",async()=>{
  const f=fixture();
  f.route.status="connected"; f.route.location.messenger_facts={services:"Skin consultation",bookingMode:"requests"};
  const m=f.make({pages:new Map([[pageId,{...page,selfService:true}]]),
    fetchImpl:async(url)=>url.includes("api.openai.com")?Response.json({}, {status:503}):Response.json({message_id:"sent"})});
  await m.processPayload(payload("screen-unavailable","My breathing feels strange, can I book?",timestamp));
  assert.equal(f.cases.size,1);
  assert.equal([...f.cases.values()][0].details.urgentSafetyAlert,true);
  assert.equal([...f.cases.values()][0].kind,"inquiry.followup_needed");
});

test("split intake survives process restart and a fee question, then uses model-extracted time in a fresh review",async()=>{
  const f=fixture(null,null,input=>{
    if(input.message.includes("Ako si")) return {intent:"answer",bookingIntent:true,service:"Skin consultation",requestedDay:"Thursday",reply:"What day works?"};
    if(input.message.includes("afternoon")) {
      assert.equal(input.priorPreference.requestedDay,"Thursday");
      assert.equal(input.patientNameAlreadyProvided,true);
      return {intent:"answer",bookingIntent:true,service:"Skin consultation",requestedClock:"3 PM",reply:"What is your full name?"};
    }
    return {intent:"answer",reply:"What would you like to check?"};
  });
  f.route.status="connected";f.route.location.timezone="Asia/Manila";
  f.route.location.messenger_facts={services:"Skin consultation: ₱800.",bookingMode:"requests",hours:"Daily 10 AM to 6 PM."};
  const options={pages:new Map([[pageId,{...page,selfService:true}]])};
  const say=async(text,i)=>{await f.make(options).processPayload(payload("split-memory-"+i,text,timestamp+i*100));return f.sends.at(-1).message.text;};
  await say("Can I book a skin consultation Thursday? Ako si Casey Example.",0);
  assert.equal([...f.turns.values()].at(-1).draft.patientName,"Casey Example");
  await say("How much is a skin consultation?",1);
  const review=await say("In the afternoon I'd prefer 3 PM please.",2);
  assert.match(review,/Casey Example/);
  assert.match(review,/November 12.*3 PM/);
  assert.equal(f.cases.size,0);
  await say("Yes, please.",3);
  assert.equal(f.cases.size,1);
  assert.equal([...f.cases.values()][0].details.patientName,"Casey Example");
  assert.match([...f.cases.values()][0].details.requestedTime,/November 12.*3 PM/);
});

test("known 60-minute appointment must finish before closing; corrected latest start still needs consent",async()=>{
  const f=fixture(null,null,()=>({intent:"booking",service:"Skin consultation",requestedDay:"Thursday",requestedClock:"5:30 PM",reply:"Would you like to book?"}));
  f.route.status="connected";f.route.location.timezone="Asia/Manila";
  f.route.location.messenger_facts={services:"Skin consultation: ₱800.",appointmentDurationsMinutes:{"Skin consultation":60},hours:"Daily 10 AM to 6 PM.",bookingMode:"requests"};
  const m=f.make({pages:new Map([[pageId,{...page,selfService:true}]])});
  await m.processPayload(payload("late-duration","Can I book a skin consultation Thursday at 5:30 PM? My name is Casey Example.",timestamp));
  assert.match(f.sends.at(-1).message.text,/latest start.*5:00 PM/i);
  assert.equal(f.cases.size,0);
  await m.processPayload(payload("late-duration-correct","5 PM",timestamp+100));
  assert.equal(f.cases.size,0);
  // A corrected weekday may require its own clarification, never a write.
  if([...f.turns.values()].at(-1).draft.pendingAction==="confirm_revised_booking_date")
    await m.processPayload(payload("late-duration-date","Yes.",timestamp+200));
  assert.equal(f.cases.size,0);
  assert.match(f.sends.at(-1).message.text,/Casey Example/);
  await m.processPayload(payload("late-duration-consent","Yes, please.",timestamp+300));
  assert.equal(f.cases.size,1);
  assert.match([...f.cases.values()][0].details.requestedTime,/5 PM/);
});

test("unverified deposit and refund policy is not invented by the model",async()=>{
  const f=fixture(null,null,()=>({intent:"answer",reply:"A ₱500 deposit is required and non-refundable."}));
  f.route.status="connected";f.route.location.messenger_facts={services:"Skin consultation: ₱800.",bookingMode:"requests"};
  const m=f.make({pages:new Map([[pageId,{...page,selfService:true}]])});
  await m.processPayload(payload("deposit-policy","Do you require a deposit?",timestamp));
  assert.match(f.sends.at(-1).message.text,/don’t have a confirmed deposit policy/i);
  assert.doesNotMatch(f.sends.at(-1).message.text,/500/);
  f.route.location.messenger_facts.bookingRules="Deposit policy: A ₱200 deposit is required.";
  await m.processPayload(payload("approved-deposit","Do you require a deposit?",timestamp+100));
  assert.equal(f.sends.at(-1).message.text,"A ₱200 deposit is required.");
});

test("cancellation status is read-only and reflects the original scoped appointment",async()=>{
  const f=fixture();
  f.route.status="connected"; f.route.location.timezone="Asia/Manila";
  f.route.location.messenger_facts={services:"Skin consultation",bookingMode:"requests"};
  const booking={event_key:"original-cancellation-status",account_id:accountId,location_id:locationId,kind:"booking.requested",
    details:{pageId,senderId:sender,service:"Skin consultation",requestedTime:"Monday, November 9 at 3 PM"},
    staffAction:{action:"booked",appointment_at:"2099-12-28T07:00:00Z"}};
  f.cases.set(booking.event_key,booking);
  const m=f.make({pages:new Map([[pageId,{...page,selfService:true}]])});
  await m.processPayload(payload("cancel-status-booked","Am I cancelled now?",timestamp));
  assert.match(f.sends.at(-1).message.text,/still booked/);
  booking.staffAction={action:"handled",recorded_action:"cancelled"};
  await m.processPayload(payload("cancel-status-actual","Has my appointment been cancelled?",timestamp+100));
  assert.match(f.sends.at(-1).message.text,/confirmed that your appointment is cancelled/);
  assert.equal(f.cases.size,1);
  assert.equal(f.modelInputs.length,0);
});

test("withdrawal and alternate status claims are blocked without a ledger record",async t=>{
  for(const [i,reply] of ["Your request has been withdrawn.","I've withdrawn your request.","I've cancelled that booking.","Your booking was removed."].entries()) await t.test(reply,async()=>{
    const f=fixture(null,null,()=>({intent:"answer",reply,replyLanguage:"en"}));
    f.route.status="connected";f.route.location.messenger_facts={services:"Skin consultation",bookingMode:"requests"};
    const m=f.make({pages:new Map([[pageId,{...page,selfService:true}]])});
    await m.processPayload(payload("withdraw-status-"+i,"Could you tell me about the clinic?",timestamp));
    assert.match(f.sends.at(-1).message.text,/can’t verify that status/);
    assert.equal(f.cases.size,0);
  });
});
