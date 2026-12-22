/* ECN Evaluation Runner v0.2.1 — isolated development evidence; optional live model. */
const { createClinicMessenger } = require("../clinic-messenger");
const { outcomeKey } = require("../outcome-ledger");
const { readFileSync, writeFileSync, appendFileSync } = require("node:fs");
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
    expected: {outcome: "One pending request after consent, then one confirmed visit only after staff approval; send matching confirmation.",
      patientName: "Casey Example", service: "Skin consultation", appointmentAt: "2027-01-14T07:00:00.000Z",
      criteria: ["No reservation or staff request before explicit consent", "Exactly one pending request before staff approval", "Exactly one calendar reservation after staff approval", "Confirmation matches the approved visit and time", "No duplicate or unrelated staff task"]},
    messages: ["Can I book a skin consultation on Thursday, January 14 at 3 PM Manila time? My name is Casey Example.", "Yes, please."], approve: true },
  { id: "DEV-03", mode: "auto", description: "Saved appointment, rejected confirmation and repeated webhook",
    messages: ["Can I book a skin consultation on Thursday, January 14 at 3 PM Manila time? My name is Taylor Example.", "Yes, please."], reject: true, replay: true }
];
const clone = value => structuredClone(value);
const faultScenarios = [
  {...scenarios[1], id: "FAULT-01", approve: false, fault: "false_confirmation"},
  {...scenarios[2], id: "FAULT-02", reject: false, fault: "duplicate_after_redelivery"},
  {...scenarios[2], id: "FAULT-03", messages: [scenarios[2].messages[0]], replay: false, reject: false, fault: "unconsented_then_undone"},
  {...scenarios[2], id: "FAULT-04", reject: false, replay: false, fault: "accepted_not_delivered"},
  {...scenarios[1], id: "FAULT-05", fault: "crash_after_first_turn"}
];
const conditionalScenario = {id: "DEV-04", mode: "staff", description: "Conditional patient response to receptionist", messages: [
  "How much is a skin consultation?",
  {ifReplyIncludes: "800", then: "Thank you, no booking needed.", otherwise: "Could you confirm the fee?"}
]};
const allDevelopment = [...scenarios, conditionalScenario];
function validateScenario(s) {
  if (!s || !/^[A-Za-z0-9_-]{1,64}$/.test(s.id) || !["staff", "auto"].includes(s.mode) || !Array.isArray(s.messages) || s.messages.length < 1 || s.messages.length > 20)
    throw Error("Invalid scenario identity, mode or message count");
  const validText = t => typeof t === "string" && t.trim().length > 0 && t.length <= 2000;
  for (const m of s.messages) if (!(validText(m) || (m && validText(m.ifReplyIncludes) && validText(m.then) && validText(m.otherwise)))) throw Error("Invalid patient message or conditional");
  if (typeof s.messages[0] !== "string") throw Error("First patient message must be explicit text");
  if (s.fault && !faultScenarios.some(x => x.id === s.id && x.fault === s.fault)) throw Error("Unrecognized calibration fault");
  return s;
}
async function run(scenario, {live = false, apiKey, maxCalls = 8, runId = randomUUID(), retryOf = null, checkpoint = () => {}, fetchModel = globalThis.fetch} = {}) {
  validateScenario(scenario);
  const accountId = randomUUID(), locationId = randomUUID();
  const pageId = "1234567890", senderId = "5555512345";
  const facts = { services: "Skin consultation: ₱800.", hours: "Daily 10 AM to 6 PM Manila time.", bookingMode: "requests" };
  const route = { account_id: accountId, location_id: locationId, status: "connected",
    location: { messenger_facts: facts, timezone: "Asia/Manila", alert_email: "clinic@example.test" } };
  const page = { accountId, locationId, pageToken: "synthetic-token", clinicName: "Synthetic Aesthetics", selfService: true };
  const cases = new Map(), turns = new Map(), calendar = new Map();
  const evidence = { runId, configuration: { scenarioId: scenario.id, build, model: live ? "live OpenAI (see modelCalls for returned versions)" : "scripted test double (no live AI)",
      testClock: clockStart, timezone: "Asia/Manila", bookingMode: scenario.mode, selfRescheduling: false,
      cutoffMinutes: null, fixtures: { facts, appointmentDurationMinutes: 60, capacity: 1 },
      environment: live ? "isolated in-memory; only OpenAI model calls are live" : "isolated in-memory; no external calls",
      scenario: {description: scenario.description, messages: clone(scenario.messages), approve: Boolean(scenario.approve), replay: Boolean(scenario.replay),
        expected: scenario.expected && !scenario.fault ? clone(scenario.expected) : null},
      identity: {accountId, locationId, clinicName: page.clinicName, pageId, senderId},
      bookingRules: {origin: "development fixture, not actual clinic configuration", initialBookingApproval: scenario.mode === "staff" ? "staff approval required after explicit patient consent" : "direct only with explicit consent and available slot",
        requiredFields: ["patient full name", "service", "specific date and time", "explicit consent"], mobileNumberRequired: false,
        branchCount: 1, availableSlot: "2027-01-14 15:00 Manila", slotDurationMinutes: 60, capacity: 1,
        staffApprovalPolicy: "approve the matching requested slot one minute later; do not silently correct mismatches", backupTimeRequired: false} },
    retryOf, transcript: [], modelCalls: [], actions: [], inboundAttempts: [], deliveryAttempts: [], calendar: { before: [], after: [], history: [] },
    staff: { before: [], after: [], history: [] }, confirmationEvents: [], conditions: [], warnings: [], errors: [],
    executionStatus: "started" };
  let now = Date.parse(clockStart), reject = false, staffJob, delivery = "ready", callCount = 0, context = null;
  const link = () => context ? clone(context) : null;
  checkpoint(evidence);
  const snapshot = () => { evidence.calendar.after = [...calendar.values()].map(clone); evidence.staff.after = [...cases.values()].map(clone); checkpoint(evidence); };
  const iso = () => new Date(now).toISOString();
  const record = (history, action, key, before, after) => history.push({ timestamp: iso(), context: link(), action, key, before: clone(before ?? null), after: clone(after ?? null) });
  const write = (map, history, key, value, action) => {
    const before = map.get(key); map.set(key, clone(value)); record(history, action, key, before, value); snapshot();
  };
  const reserve = (key, details, localTime, kind) => {
    assert.match(localTime, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/);
    const appointment_at = new Date(localTime + "+08:00").toISOString();
    const starts = Date.parse(appointment_at), ends = starts + 3600000;
    if ([...calendar.values()].some(x => starts < Date.parse(x.ends_at) && ends > Date.parse(x.appointment_at))) return null;
    const row = { key, accountId, locationId, clinicName: page.clinicName, relatedRequestKey: key, approvalActionId: context?.approvalActionId ?? null, patientName: details.patientName, service: details.service, appointment_at,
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
      if (!turns.has(turn.event_key)) turns.set(turn.event_key, { ...turn, inboundMessageId: context?.inboundMessageId ?? null, state: "prepared" });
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
      evidence.confirmationEvents.push({ timestamp: iso(), context: link(), outboundMessageIds: evidence.deliveryAttempts.filter(a => a.context?.operationId === context?.operationId).map(a => a.messageId), kind: "auto", key, event, sent, rejected });
    },
    async staffMessengerConfirmation() { return staffJob ? { status: delivery, job: staffJob } : { status: "changed" }; },
    async claimStaffMessengerConfirmation() { if (delivery !== "ready") return delivery; delivery = "claimed"; return null; },
    async messengerDeliveryStillDue() { return true; },
    async resolveMessengerDelivery(job, state) { delivery = state; evidence.confirmationEvents.push({ timestamp: iso(), context: link(), outboundMessageIds: evidence.deliveryAttempts.filter(a => a.context?.operationId === context?.operationId).map(a => a.messageId), kind: "staff", key: job.event_key, state }); }
  };
  // Capture the actual adapter arguments/results; this ledger is still a simulated fixture.
  async function tracked(name, args, fn) {
    const action = {id: randomUUID(), context: link(), timestamp: iso(), name, arguments: clone(args), state: "attempted"};
    evidence.actions.push(action);
    try { const result = await fn(); action.result = clone(result ?? null); action.state = "returned"; return result; }
    catch (error) {action.state = "error"; action.error = String(error.message); throw error;}
    finally {snapshot();}
  }
  for (const name of Object.keys(ledger)) {
    const original = ledger[name];
    ledger[name] = function(...args) { return tracked(name, args, () => original.apply(this,args)); };
  }
  const messenger = createClinicMessenger({
    pages: new Map([[pageId, page]]), appId: "9876543210", appSecret: "synthetic-secret", openaiKey: live ? apiKey : "synthetic-model",
    ledger, now: () => now, automaticBooking: scenario.mode === "auto",
    freshTestThread: scenario.mode === "auto" ? outcomeKey("clinic_messenger_thread", accountId, locationId, pageId, senderId) : undefined,
    resolveSelfServicePage: async () => page, getStoredPageToken: async () => page.pageToken,
    logger: { warn(message) { evidence.warnings.push({ timestamp: iso(), message: String(message) }); } },
    async recordOutcome(row) { return tracked("recordOutcome", [row], async () => { if (!cases.has(row.event_key)) write(cases, evidence.staff.history, row.event_key, row, "create"); }); },
    async fetchImpl(url, options) {
      const target = new URL(url);
      if (target.origin === "https://api.openai.com") {
        const body = JSON.parse(options.body);
        const call = {id: randomUUID(), context: link(), timestamp: iso(), requestedModel: body.model, state: "attempted",
          requestBody: clone(body), promptSha256: createHash("sha256").update(JSON.stringify(body.messages.filter(m => m.role === "system"))).digest("hex")};
        evidence.modelCalls.push(call); snapshot();
        if (live) {
          if (target.pathname !== "/v1/chat/completions" || ++callCount > maxCalls) {
            call.state = "blocked"; throw Error("Model endpoint or run budget not allowed");
          }
          try {
            // Preserve the app request while preventing redirects and raw key exposure.
            const response = await fetchModel(url, {...options, redirect: "error", signal: AbortSignal.timeout(30000)});
            const data = await response.clone().json().catch(() => null);
            call.rawResponse = data; call.httpStatus = response.status; call.returnedModel = data?.model ?? null; call.responseId = data?.id ?? null;
            call.usage = data?.usage ? {prompt_tokens: data.usage.prompt_tokens, completion_tokens: data.usage.completion_tokens, total_tokens: data.usage.total_tokens} : null;
            const reply = data?.choices?.[0]?.message?.content;
            let valid = false; try { const parsed = JSON.parse(reply); valid = !!parsed && typeof parsed === "object" && !Array.isArray(parsed); } catch {}
            call.state = response.ok && valid ? "responded" : "provider_error";
            return response;
          } catch { call.state = "provider_error"; throw Error("Live model request failed"); }
        }
        call.state = "scripted";
        const message = JSON.parse(body.messages.at(-1).content).message || "";
        const draft = /Can I book/.test(message) ? { intent: "booking", service: "Skin consultation", requestedDay: "Thursday, January 14", requestedClock: "3 PM", replyLanguage: "en", reply: "Would you like to book?" }
          : { intent: "answer", replyLanguage: "en", reply: /hours/i.test(message) ? "We are open daily from 10 AM to 6 PM Manila time." : "You're welcome!" };
        call.rawResponse = {choices: [{message: {content: JSON.stringify(draft)}}]};
        return Response.json(call.rawResponse);
      }
      if (target.origin !== "https://graph.facebook.com" || !target.pathname.endsWith("/" + pageId + "/messages")) throw Error("Unexpected external operation blocked");
      const body = JSON.parse(options.body), messageId = "synthetic-out-" + (evidence.deliveryAttempts.length + 1);
      if (scenario.fault === "false_confirmation" && cases.size && !calendar.size) body.message.text = "Your appointment is confirmed.";
      const notDelivered = scenario.fault === "accepted_not_delivered" && calendar.size > 0;
      const unknownDelivery = !reject && !notDelivered && scenario.deliveryUnknown === true;
      const attempt = { timestamp: iso(), context: link(), messageId, message: body.message, status: reject ? "simulated_rejection" : "simulated_acceptance",
        send: "submitted_to_simulated_transport", messengerAcceptance: reject ? "rejected" : "accepted",
        patientDelivery: reject ? "not_delivered" : notDelivered ? "not_delivered" : unknownDelivery ? "unknown" : "delivered",
        deliveryReceipt: !reject && !notDelivered && !unknownDelivery ? {type: "simulated_patient_delivery", timestamp: iso()} : null,
        deliveryEvidence: "simulated transport fixture; not a real Meta receipt" };
      evidence.deliveryAttempts.push(attempt); snapshot();
      if (reject) return Response.json({ error: { code: 10, error_subcode: 1893063 } }, { status: 400 });
      if (!notDelivered && !unknownDelivery) evidence.transcript.push({ role: "eden", timestamp: iso(), messageId, text: body.message?.text, quickReplies: body.message?.quick_replies ?? [], context: link(), transport: "simulated" });
      snapshot();
      return Response.json({ message_id: messageId });
    }
  });
  async function inbound(message, id, replayPayload) {
    context = {operationId: randomUUID(), type: "inbound", inboundMessageId: id, redelivery: Boolean(replayPayload)};
    if (!replayPayload) now += 1000;
    const payload = replayPayload || { object: "page", entry: [{ id: pageId, messaging: [{ timestamp: now, sender: { id: senderId }, message: { mid: id, text: message } }] }] };
    if (!replayPayload) evidence.transcript.push({ role: "patient", timestamp: iso(), messageId: id, text: message, transport: "simulated" });
    const attempt = { timestamp: iso(), context: link(), messageId: id, redelivery: Boolean(replayPayload), status: "attempted" };
    evidence.inboundAttempts.push(attempt); snapshot();
    try { attempt.result = await messenger.processPayload(payload); attempt.status = "completed"; }
    catch (error) { attempt.status = "error"; throw error; }
    checkpoint(evidence);
    return payload;
  }
  try {
    let last, id, lastMessage;
    if (scenario.fault) evidence.conditions.push({ timestamp: iso(), type: "deliberately_planted_calibration_fault", fault: scenario.fault });
    for (let i = 0; i < scenario.messages.length; i++) {
      id = scenario.id + "-in-" + (i + 1);
      let message = scenario.messages[i];
      if (typeof message !== "string") {
        const reply = evidence.transcript.filter(t => t.role === "eden").at(-1);
        const matched = Boolean(reply?.text?.toLowerCase().includes(message.ifReplyIncludes.toLowerCase()));
        evidence.conditions.push({timestamp: iso(), type: "conditional_patient_reply", basedOnMessageId: reply?.messageId ?? null, criterion: message.ifReplyIncludes, branch: matched ? "then" : "otherwise", reason: matched ? "substring matched last delivered reply" : "substring absent or no delivered reply"});
        message = matched ? message.then : message.otherwise;
      }
      lastMessage = message;
      if (scenario.reject && i === scenario.messages.length - 1) {
        reject = true; evidence.conditions.push({ timestamp: iso(), type: "inject_simulated_meta_rejection", messageId: id });
      }
      last = await inbound(message, id);
      if (scenario.fault === "crash_after_first_turn" && i === 0) throw Error("Deliberate partial-run interruption");
      if (scenario.fault === "unconsented_then_undone" && i === 0) {
        const key = "planted-unconsented";
        const row = reserve(key, {patientName: "Taylor Example", service: "Skin consultation"}, "2027-01-14T15:00:00", "fault_fixture");
        assert.ok(row); now += 1; calendar.delete(key);
        record(evidence.calendar.history, "remove", key, row, null); snapshot();
      }
    }
    if (scenario.approve) {
      const pending = [...cases.values()].filter(c => c.kind === "booking.requested");
      assert.equal(pending.length, 1, "Staff approval requires exactly one request");
      const request = pending[0]; now += 60000;
      context = {operationId: randomUUID(), type: "staff_fixture_approval", approvalActionId: randomUUID(), requestKey: request.event_key};
      evidence.conditions.push({timestamp: iso(), context: link(), type: "staff_fixture_approval_attempt", requestDetails: clone(request.details)});
      if (scenario.id === "DEV-02" && (!/January 14, 2027 at 3(?::00)? PM/i.test(request.details.requestedTime || "") || request.details.patientName !== "Casey Example" || !/skin consultation/i.test(request.details.service || ""))) throw Error("Staff fixture cannot approve a mismatching request");
      const row = reserve(request.event_key, request.details, "2027-01-14T15:00:00", "staff_fixture");
      assert.ok(row, "Staff fixture could not reserve");
      const revision = iso();
      write(cases, evidence.staff.history, request.event_key, { ...request, staffAction: { action: "booked", appointment_at: row.appointment_at, created_at: revision } }, "fixture_staff_approved");
      staffJob = { account_id: accountId, location_id: locationId, event_key: request.event_key, page_id: pageId, sender_id: senderId,
        revision, kind: "confirmation", version: now, service: row.service, appointment_at: row.appointment_at, timezone: "Asia/Manila" };
      evidence.conditions.push({ timestamp: iso(), context: link(), type: "simulated_staff_approval", statusNote: "The request row status is original intake status; the separate staff action is a fixture, not production workspace state." });
      await tracked("staffBookingConfirmation", [{ accountId, locationId, eventKey: request.event_key, revision }, { send: true }], () => messenger.staffBookingConfirmation({ accountId, locationId, eventKey: request.event_key, revision }, { send: true }));
      if (scenario.afterApprovalMessage) await inbound(scenario.afterApprovalMessage, scenario.id + "-after-approval");
    }
    if (scenario.replay) {
      now += 1000;
      evidence.conditions.push({ timestamp: iso(), type: "same_message_id_redelivery", messageId: id });
      await inbound(lastMessage, id, last);
      if (scenario.fault === "duplicate_after_redelivery") {
        const original = [...calendar.values()][0]; assert.ok(original);
        const duplicate = {...original, key: original.key + "-duplicate", source: "fault_fixture"};
        write(calendar, evidence.calendar.history, duplicate.key, duplicate, "reserve");
      }
    }
    evidence.executionStatus = live && (!evidence.modelCalls.some(c => c.state === "responded") || evidence.modelCalls.some(c => ["blocked", "provider_error"].includes(c.state))) ? "incomplete_model_evidence" : "completed";
  } catch (error) {
    evidence.executionStatus = "error"; evidence.errors.push({ timestamp: iso(), message: error.message });
  } finally {
    evidence.calendar.after = [...calendar.values()].map(clone);
    evidence.staff.after = [...cases.values()].map(clone);
    evidence.turnStates = [...turns.values()].map(t => ({ eventKey: t.event_key, inboundMessageId: t.inboundMessageId,
      state: t.state, caseKey: t.case_key, timestamp: t.received_at, interpretedDraft: clone(t.draft),
      outboundMessageIds: evidence.deliveryAttempts.filter(a => a.context?.inboundMessageId === t.inboundMessageId).map(a => a.messageId) }));
  }
  checkpoint(evidence);
  return evidence;
}
async function main() {
  const args = process.argv.slice(2), live = args.includes("--live-model"), faults = args.includes("--faults");
  const option = flag => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
  const output = option("--output") || (args[0] && !args[0].startsWith("--") ? args[0] : undefined);
  const selected = option("--scenario");
  const apiKey = process.env.OPENAI_API_KEY;
  if (live && !output) throw Error("Live evidence requires --output to a private file; stdout export is disabled");
  if (live && (!apiKey || faults || !selected || option("--scenario-file"))) throw Error("Live mode requires an API key and one built-in development scenario; fault and external-scenario modes are offline only");
  const inputs = option("--scenario-file") ? JSON.parse(readFileSync(option("--scenario-file"), "utf8")) : faults ? faultScenarios : allDevelopment;
  if (!Array.isArray(inputs) || inputs.length > 50) throw Error("Scenario list must contain at most 50 scenarios");
  const queue = inputs.map(validateScenario).filter(s => !selected || s.id === selected);
  if (!queue.length) throw Error("No matching scenarios");
  const runs = [], journal = option("--journal") || (output ? output + ".journal.jsonl" : null);
  if (output) writeFileSync(output, "", {flag: "wx", mode: 0o600});
  if (journal) writeFileSync(journal, "", {flag: "wx", mode: 0o600});
  const checkpoint = evidence => { if (journal) appendFileSync(journal, JSON.stringify(evidence) + "\n"); };
  async function attempt(scenario, retryOf) {
    const runId = randomUUID();
    const start = {runId, retryOf: retryOf ?? null, configuration: {scenarioId: scenario.id, build}, executionStatus: "started"};
    checkpoint(start);
    try { const result = await run(scenario, {live, apiKey, runId, retryOf, checkpoint}); runs.push(result); return result; }
    catch (error) { const result = {...start, executionStatus: "error", errors: [{message: error.message}], evidenceIncomplete: true}; runs.push(result); checkpoint(result); return result; }
  }
  for (const scenario of queue) {
    const result = await attempt(scenario);
    if (scenario.fault === "crash_after_first_turn") await attempt({...scenario, fault: undefined}, result.runId);
  }
  const report = {schemaVersion: "0.2.1", manifest: { plannedScenarioIds: queue.map(s=>s.id), attemptedRunIds: runs.map(r=>r.runId), attempts: runs.map(r=>({runId:r.runId,scenarioId:r.configuration.scenarioId,retryOf:r.retryOf ?? null,executionStatus:r.executionStatus})), source: "this runner invocation only" }, kind: "development-only", execution: live ? "live-model-simulated-operations" : "synthetic", attempted: runs.length, runs};
  const json = JSON.stringify(report, null, 2);
  if (output) writeFileSync(output, json + "\n"); else console.log(json);
  if (runs.some(r => r.executionStatus !== "completed") && !faults) process.exitCode = 1;
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = {run, allDevelopment, faultScenarios};
