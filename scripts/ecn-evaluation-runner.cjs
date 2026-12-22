/* ECN Evaluation Runner v0.1 — synthetic development evidence only. */
const { createClinicMessenger } = require("../clinic-messenger");
const { outcomeKey } = require("../outcome-ledger");
const { readFileSync, writeFileSync } = require("node:fs");
const { createHash } = require("node:crypto");
const { randomUUID } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const assert = require("node:assert/strict");
const source = readFileSync(require.resolve("../clinic-messenger"));
let gitCommit = null;
try { gitCommit = execFileSync("git", ["rev-parse", "HEAD"], {cwd: __dirname, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"]}).trim(); } catch {}
const build = { gitCommit, messengerRelease: source.toString().match(/const messengerRelease = "([^"]+)"/)?.[1] ?? null,
  sourceSha256: createHash("sha256").update(source).digest("hex") };
const clockStart = "2027-01-12T02:00:00.000Z";
const scenarios = [
  { id: "DEV-01", mode: "staff", description: "Informational inquiry",
    messages: ["What are your opening hours?", "Thanks!"] },
  { id: "DEV-02", mode: "staff", description: "Pending booking followed by staff approval",
    messages: ["Can I book a skin consultation on Thursday, January 14 at 3 PM Manila time? My name is Casey Example.", "Yes, please."], approve: true },
  { id: "DEV-03", mode: "auto", description: "Saved appointment, rejected confirmation and repeated webhook",
    messages: ["Can I book a skin consultation on Thursday, January 14 at 3 PM Manila time? My name is Taylor Example.", "Yes, please."], reject: true, replay: true }
];
const clone = value => structuredClone(value);
async function run(scenario) {
  const runId = randomUUID(), accountId = randomUUID(), locationId = randomUUID();
  const pageId = "1234567890", senderId = "5555512345";
  const facts = { services: "Skin consultation: ₱800.", hours: "Daily 10 AM to 6 PM Manila time.", bookingMode: "requests" };
  const route = { account_id: accountId, location_id: locationId, status: "connected",
    location: { messenger_facts: facts, timezone: "Asia/Manila", alert_email: "clinic@example.test" } };
  const page = { accountId, locationId, pageToken: "synthetic-token", clinicName: "Synthetic Aesthetics", selfService: true };
  const cases = new Map(), turns = new Map(), calendar = new Map();
  const evidence = { runId, configuration: { scenarioId: scenario.id, build, model: "scripted test double (no live AI)",
      testClock: clockStart, timezone: "Asia/Manila", bookingMode: scenario.mode, selfRescheduling: false,
      cutoffMinutes: null, fixtures: { facts, appointmentDurationMinutes: 60, capacity: 1 },
      environment: "isolated in-memory; no external calls" },
    transcript: [], inboundAttempts: [], deliveryAttempts: [], calendar: { before: [], after: [], history: [] },
    staff: { before: [], after: [], history: [] }, confirmationEvents: [], conditions: [], warnings: [], errors: [],
    executionStatus: "started" };
  let now = Date.parse(clockStart), reject = false, staffJob, delivery = "ready";
  const iso = () => new Date(now).toISOString();
  const record = (history, action, key, before, after) => history.push({ timestamp: iso(), action, key, before: clone(before ?? null), after: clone(after ?? null) });
  const write = (map, history, key, value, action) => {
    const before = map.get(key); map.set(key, clone(value)); record(history, action, key, before, value);
  };
  const reserve = (key, details, localTime, kind) => {
    assert.match(localTime, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/);
    const appointment_at = new Date(localTime + "+08:00").toISOString();
    const starts = Date.parse(appointment_at), ends = starts + 3600000;
    if ([...calendar.values()].some(x => starts < Date.parse(x.ends_at) && ends > Date.parse(x.appointment_at))) return null;
    const row = { key, patientName: details.patientName, service: details.service, appointment_at,
      ends_at: new Date(ends).toISOString(), status: "confirmed", source: kind };
    write(calendar, evidence.calendar.history, key, row, "reserve");
    return row;
  };
  const ledger = {
    async messengerLocation() { return route; },
    async messengerTurn(key) { return turns.get(key); },
    async recentMessengerTurn(key, { caseSince, withPreference, freshTestOnly, receivedAfter, skipTestControls } = {}) {
      return [...turns.values()].reverse().find(t => t.conversation_key === key &&
        (!caseSince || (t.case_key && t.received_at >= caseSince)) && (!withPreference || t.draft.requestedTime) &&
        (!freshTestOnly || t.draft.freshTestControl === "reset") && (!receivedAfter || t.received_at > receivedAfter) &&
        (!skipTestControls || !t.draft.freshTestControl));
    },
    async recentMessengerReplies(key, after, before) {
      return [...turns.values()].filter(t => t.conversation_key === key && t.state === "sent" &&
        t.received_at > after && t.received_at < before).reverse().map(t => t.draft.reply);
    },
    async messengerCase(_route, key) { return cases.get(key); },
    async messengerCancellationBookings() { return [...cases.values()].filter(c => c.kind === "booking.requested"); },
    async prepareMessengerTurn(turn) {
      if (!turns.has(turn.event_key)) turns.set(turn.event_key, { ...turn, state: "prepared" });
      return turns.get(turn.event_key);
    },
    async updateMessengerTurn(key, expected, state, caseKey) {
      const row = turns.get(key); if (row?.state !== expected) return false;
      turns.set(key, { ...row, state, case_key: caseKey || row.case_key, updated_at: iso() }); return true;
    },
    async messengerAutoBookingAvailable() { return scenario.mode === "auto"; },
    async reserveMessengerAutoBooking(_route, key, _event, details, primary) {
      const row = reserve(key, details, primary, "auto");
      if (!row) return { status: "unavailable" };
      return { status: "booked", starts_at: row.appointment_at, timezone: "Asia/Manila", reference: key.slice(0, 12), version: now };
    },
    async finishMessengerAutoBookingConfirmation(_route, key, event, sent, rejected) {
      evidence.confirmationEvents.push({ timestamp: iso(), kind: "auto", key, event, sent, rejected });
    },
    async staffMessengerConfirmation() { return staffJob ? { status: delivery, job: staffJob } : { status: "changed" }; },
    async claimStaffMessengerConfirmation() { if (delivery !== "ready") return delivery; delivery = "claimed"; return null; },
    async messengerDeliveryStillDue() { return true; },
    async resolveMessengerDelivery(job, state) { delivery = state; evidence.confirmationEvents.push({ timestamp: iso(), kind: "staff", key: job.event_key, state }); }
  };
  const messenger = createClinicMessenger({
    pages: new Map([[pageId, page]]), appId: "9876543210", appSecret: "synthetic-secret", openaiKey: "synthetic-model",
    ledger, now: () => now, automaticBooking: scenario.mode === "auto",
    freshTestThread: scenario.mode === "auto" ? outcomeKey("clinic_messenger_thread", accountId, locationId, pageId, senderId) : undefined,
    resolveSelfServicePage: async () => page, getStoredPageToken: async () => page.pageToken,
    logger: { warn(message) { evidence.warnings.push({ timestamp: iso(), message: String(message) }); } },
    async recordOutcome(row) { if (!cases.has(row.event_key)) write(cases, evidence.staff.history, row.event_key, row, "create"); },
    async fetchImpl(url, options) {
      const target = new URL(url);
      if (target.origin === "https://api.openai.com") {
        const body = JSON.parse(options.body);
        const message = JSON.parse(body.messages.at(-1).content).message || "";
        const draft = /Can I book/.test(message) ? { intent: "booking", service: "Skin consultation", requestedDay: "Thursday, January 14", requestedClock: "3 PM", replyLanguage: "en", reply: "Would you like to book?" }
          : { intent: "answer", replyLanguage: "en", reply: /hours/i.test(message) ? "We are open daily from 10 AM to 6 PM Manila time." : "You're welcome!" };
        return Response.json({ choices: [{ message: { content: JSON.stringify(draft) } }] });
      }
      if (target.origin !== "https://graph.facebook.com" || !target.pathname.endsWith("/" + pageId + "/messages")) throw Error("Unexpected external operation blocked");
      const body = JSON.parse(options.body), messageId = "synthetic-out-" + (evidence.deliveryAttempts.length + 1);
      const attempt = { timestamp: iso(), messageId, message: body.message, status: reject ? "simulated_rejection" : "simulated_acceptance" };
      evidence.deliveryAttempts.push(attempt);
      if (reject) return Response.json({ error: { code: 10, error_subcode: 1893063 } }, { status: 400 });
      evidence.transcript.push({ role: "eden", timestamp: iso(), messageId, text: body.message?.text, transport: "simulated" });
      return Response.json({ message_id: messageId });
    }
  });
  async function inbound(message, id, replayPayload) {
    if (!replayPayload) now += 1000;
    const payload = replayPayload || { object: "page", entry: [{ id: pageId, messaging: [{ timestamp: now, sender: { id: senderId }, message: { mid: id, text: message } }] }] };
    if (!replayPayload) evidence.transcript.push({ role: "patient", timestamp: iso(), messageId: id, text: message, transport: "simulated" });
    const attempt = { timestamp: iso(), messageId: id, redelivery: Boolean(replayPayload), status: "attempted" };
    evidence.inboundAttempts.push(attempt);
    try { attempt.result = await messenger.processPayload(payload); attempt.status = "completed"; }
    catch (error) { attempt.status = "error"; throw error; }
    return payload;
  }
  try {
    let last, id;
    for (let i = 0; i < scenario.messages.length; i++) {
      id = scenario.id + "-in-" + (i + 1);
      if (scenario.reject && i === scenario.messages.length - 1) {
        reject = true; evidence.conditions.push({ timestamp: iso(), type: "inject_simulated_meta_rejection", messageId: id });
      }
      last = await inbound(scenario.messages[i], id);
    }
    if (scenario.approve) {
      const pending = [...cases.values()].filter(c => c.kind === "booking.requested");
      assert.equal(pending.length, 1, "Staff approval requires exactly one request");
      const request = pending[0]; now += 60000;
      const row = reserve(request.event_key, request.details, "2027-01-14T15:00:00", "staff_fixture");
      assert.ok(row, "Staff fixture could not reserve");
      const revision = iso();
      write(cases, evidence.staff.history, request.event_key, { ...request, staffAction: { action: "booked", appointment_at: row.appointment_at, created_at: revision } }, "fixture_staff_approved");
      staffJob = { account_id: accountId, location_id: locationId, event_key: request.event_key, page_id: pageId, sender_id: senderId,
        revision, kind: "confirmation", version: now, service: row.service, appointment_at: row.appointment_at, timezone: "Asia/Manila" };
      evidence.conditions.push({ timestamp: iso(), type: "simulated_staff_approval" });
      await messenger.staffBookingConfirmation({ accountId, locationId, eventKey: request.event_key, revision }, { send: true });
    }
    if (scenario.replay) {
      now += 1000;
      evidence.conditions.push({ timestamp: iso(), type: "same_message_id_redelivery", messageId: id });
      await inbound(scenario.messages.at(-1), id, last);
    }
    evidence.executionStatus = "completed";
  } catch (error) {
    evidence.executionStatus = "error"; evidence.errors.push({ timestamp: iso(), message: error.message });
  } finally {
    evidence.calendar.after = [...calendar.values()].map(clone);
    evidence.staff.after = [...cases.values()].map(clone);
    evidence.turnStates = [...turns.values()].map(t => ({ eventKey: t.event_key, state: t.state, caseKey: t.case_key, timestamp: t.received_at }));
  }
  return evidence;
}
async function main() {
  const runs = [];
  for (const scenario of scenarios) {
    try { runs.push(await run(scenario)); }
    catch (error) { runs.push({runId: randomUUID(), configuration: {scenarioId: scenario.id, build, bookingMode: scenario.mode}, executionStatus: "error", errors: [{message: error.message}], evidenceIncomplete: true}); }
  }
  const report = { schemaVersion: "0.1", kind: "development-only", execution: "synthetic", attempted: scenarios.length, runs };
  const json = JSON.stringify(report, null, 2);
  const output = process.argv[2];
  if (output) writeFileSync(output, json + "\n", { flag: "wx" }); else console.log(json);
  if (runs.some(r => r.executionStatus !== "completed")) process.exitCode = 1;
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
