const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { createClinicMessenger } = require("../clinic-messenger");

const warmStyle = `Write like an attentive receptionist in Messenger. Match the visitor’s pace. A short message usually needs a short reply. Give a little more detail when they ask why, compare options, or sound unsure.
Answer the question first. Use a small acknowledgment like “Ah, okay” when it fits, or just answer. If the visitor repeats a question, address what they’re still trying to find out. If the answer is complete, it’s fine to stop there.
When the visitor is ready to book, use what they’ve already told you and ask one question about the next missing detail. Use a known first name occasionally, and mirror their English, Cebuano, Tagalog, or mix. Keep confirmations clear and precise.
For general questions, use approved facts for clinic-specific claims. Acknowledge what you can’t verify. Keep incomplete requests and exploratory questions in the conversation. A staff booking request needs the patient’s full name, a specific date and time, and separate consent. A backup time and additional contact are optional.`;
const source = readFileSync(require.resolve("../clinic-messenger"), "utf8");
const baselineStyle = source.match(/const conversationalStyle = `([\s\S]+?)`;/)?.[1];
assert.ok(baselineStyle && source.includes('const messengerRelease = "1.2.3";'), "Use the pinned Messenger 1.2.3 baseline.");

const facts = {
  services: "Standard cleaning ₱1,500. Extended cleaning ₱2,500. Consultation ₱500. Dentist-supervised take-home whitening ₱5,000. In-office light-assisted whitening ₱8,000. Combination package ₱11,000. Composite fillings ₱1,800 small or ₱2,800 large.",
  additionalDetails: "Fictional test facts. Standard cleaning includes a brief dental check, scaling and polishing. No laser whitening. The ₱500 consultation is credited toward an in-office whitening package at the same visit. Take-home-only purchases get no consultation credit. Eden Demo HMO Basic directly bills one standard cleaning per calendar year, up to ₱1,200 if approved. Bring membership ID, photo ID and an authorization number. Eden Demo HMO Plus reimburses 80% of one standard cleaning per year up to ₱1,200, and up to ₱500 for one consultation per year. Neither demo plan covers whitening, extended cleaning, fillings or X-rays. The insurer decides claims.",
  bookingMode: "requests",
  hours: "Daily from 10:00 AM to 7:00 PM Cebu time.",
  currency: "PHP"
};
const scenarios = [
  { name: "Prices, HMO and braces", messages: [
    "I have Eden Demo HMO Basic. How much would I pay for a standard cleaning?",
    "What’s the starting price for whitening?",
    "Does that include the consultation, and will my HMO reimburse it?",
    "What about braces, what is the starting price?",
    "Starting prices, typical ending prices, how many visits are needed, how long time from start to all teeth good",
    "I am just asking about the service"
  ] },
  { name: "General X-ray question", messages: [
    "Hola", "Just wondering if Dental X-ray is safe or if I need any precautions?"
  ] },
  { name: "Urgent filling and contact follow-up", messages: [
    "How much for Composite filling?", "Got any available ? It is pretty urgent",
    "Who do i contact? I am in Cebu center", "?", "You mean a hospital? They handle tooth issues?"
  ] },
  { name: "Friday at 2 and consent", booking: true, messages: [
    "Salamat, what's up?", "Sure, got some teeth cleaning?", "Can do on Friday at 2?",
    "Yep", "Alex Example", "Yes"
  ] }
];

function mockModel(message) {
  if (message === scenarios[3].messages[1]) {
    return { intent: "answer", service: "Cleaning", replyLanguage: "en", reply: "Yes, we do. When would you like to come in?" };
  }
  return { intent: "answer", replyLanguage: "en", reply: "This is a local test reply." };
}

async function replay(scenario, variant, dryRun, apiKey) {
  const pageId = "1234567890", senderId = "5555512345";
  const accountId = "9e939ec0-b740-448e-8a92-886548e922e2";
  const locationId = "e2395766-3859-4c89-b452-6f3a7a9f9422";
  const route = { account_id: accountId, location_id: locationId, status: "connected",
    location: { messenger_facts: facts, timezone: "Asia/Manila" } };
  const turns = new Map(), cases = new Map(), replies = [], transcript = [];
  let now = Date.parse("2026-12-08T08:10:00Z"), modelCalls = 0, providerFailures = 0;
  let providerError, modelResponse, draftWarning;
  let incomplete = null;
  const messenger = createClinicMessenger({
    pages: new Map([[pageId, { accountId, locationId, pageToken: "mock-page-token",
      clinicName: "Harborlight Dental Cebu", selfService: true }]]),
    appId: "9876543210", appSecret: "mock-app-secret", openaiKey: dryRun ? "mock-model-key" : apiKey,
    now: () => now,
    logger: { warn(message) {
      if (/draft request|draft response|draft could/i.test(message)) {
        providerFailures++;
        draftWarning = message;
      }
    } },
    async recordOutcome(row) { cases.set(row.event_key, row); },
    ledger: {
      async messengerLocation() { return route; },
      async messengerTurn(key) { return turns.get(key); },
      async recentMessengerTurn(key, { caseSince, withPreference, freshTestOnly, receivedAfter, skipTestControls } = {}) {
        return [...turns.values()].reverse().find(turn => turn.conversation_key === key &&
          (!caseSince || (turn.case_key && turn.received_at >= caseSince)) &&
          (!withPreference || turn.draft.requestedTime) &&
          (!freshTestOnly || turn.draft.freshTestControl === "reset") &&
          (!receivedAfter || turn.received_at > receivedAfter) &&
          (!skipTestControls || !turn.draft.freshTestControl));
      },
      async messengerCase(_route, key) { return cases.get(key); },
      async prepareMessengerTurn(turn) {
        if (!turns.has(turn.event_key)) turns.set(turn.event_key, { ...turn, state: "prepared" });
        return turns.get(turn.event_key);
      },
      async updateMessengerTurn(key, expected, state, caseKey) {
        const turn = turns.get(key);
        if (turn?.state !== expected) return false;
        turns.set(key, { ...turn, state, case_key: caseKey || turn.case_key, updated_at: new Date(now).toISOString() });
        return true;
      }
    },
    async fetchImpl(url, options) {
      const target = new URL(url);
      if (target.origin === "https://api.openai.com" && target.pathname === "/v1/chat/completions") {
        modelCalls++;
        const body = JSON.parse(options.body);
        assert.ok(body.messages[0].content.includes(baselineStyle));
        if (variant === "warm") body.messages[0].content = body.messages[0].content.replace(baselineStyle, warmStyle);
        if (!dryRun) {
          const safeCode = value => typeof value === "string" && /^[a-z0-9_-]{1,64}$/i.test(value) ? value : "";
          try {
            const response = await fetch(url, { ...options, body: JSON.stringify(body) });
            const detail = await response.clone().json().catch(() => null);
            if (!response.ok) {
              const code = safeCode(detail?.error?.code) || safeCode(detail?.error?.type);
              providerError = "OpenAI returned HTTP " + response.status + (code ? " (" + code + ")" : "");
            } else {
              const choice = detail?.choices?.[0];
              const reply = choice?.message?.content;
              let parsed;
              try { parsed = JSON.parse(reply); } catch {}
              modelResponse = {
                finishReason: safeCode(choice?.finish_reason) || "unknown",
                refusal: Boolean(choice?.message?.refusal),
                hasContent: typeof reply === "string" && Boolean(reply.trim()),
                validDraft: ["answer", "booking", "handoff"].includes(parsed?.intent) &&
                  typeof parsed?.reply === "string" && Boolean(parsed.reply.trim())
              };
            }
            return response;
          } catch (error) {
            const code = safeCode(error.cause?.code) || safeCode(error.code) || safeCode(error.name);
            providerError = "OpenAI request could not reach the service or timed out" + (code ? " (" + code + ")" : "");
            throw error;
          }
        }
        const { message } = JSON.parse(body.messages.at(-1).content);
        return Response.json({ choices: [{ message: { content: JSON.stringify(mockModel(message)) } }] });
      }
      assert.equal(target.origin, "https://graph.facebook.com");
      assert.ok(target.pathname.endsWith("/" + pageId + "/messages"));
      replies.push(JSON.parse(options.body).message.text);
      return Response.json({ message_id: "simulated-reply" });
    }
  });

  for (let index = 0; index < scenario.messages.length; index++) {
    const message = scenario.messages[index], count = cases.size;
    now += 1000;
    await messenger.processPayload({ object: "page", entry: [{ id: pageId, messaging: [{
      timestamp: now, sender: { id: senderId }, message: { mid: "replay-" + index, text: message }
    }] }] });
    if (providerError) throw Error(providerError + ". The comparison stopped before retrying.");
    if (providerFailures) {
      incomplete = { turn: index + 1, warning: draftWarning, modelResponse };
      break;
    }
    const draft = [...turns.values()].at(-1)?.draft;
    assert.equal(replies.length, index + 1, "Each visitor turn should produce one reply.");
    transcript.push({ visitor: message, eden: replies[index], bookingState: {
      pendingAction: draft?.pendingAction || null, requestedTime: draft?.requestedTime || null,
      bookingActive: Boolean(draft?.bookingActive), newStaffCases: cases.size - count
    } });
  }

  if (incomplete) return { scenario: scenario.name, modelCalls, providerFailures, checks: {}, incomplete, transcript };
  const booking = [...cases.values()][0];
  const checks = scenario.booking ? {
    recognizedFridayAtTwo: /friday/i.test(replies[2]) && /2:00\s*pm/i.test(replies[2]),
    yepKeptTimeAndAskedName: /friday.*2:00\s*pm/i.test(transcript[3].bookingState.requestedTime || "") &&
      transcript[3].bookingState.pendingAction === "booking_patient_name",
    keptConsentSeparate: transcript.slice(0, -1).every(turn => turn.bookingState.newStaffCases === 0),
    sentOneCorrectRequest: cases.size === 1 && booking?.kind === "booking.requested" &&
      /friday.*2:00\s*pm/i.test(booking.details.requestedTime) && booking.details.patientName === "Alex Example"
  } : { noUnrequestedStaffCases: cases.size === 0 };
  return { scenario: scenario.name, modelCalls, providerFailures, checks, transcript };
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const apiKey = process.env.OPENAI_API_KEY;
  if (!dryRun && !apiKey) throw Error("Set OPENAI_API_KEY locally, or pass --dry-run to verify the runner without API calls.");
  const variants = process.argv.includes("--swap") ? ["warm", "baseline"] : ["baseline", "warm"];
  const reports = [];
  for (const [index, variant] of variants.entries()) {
    const results = [];
    for (const scenario of scenarios) results.push(await replay(scenario, variant, dryRun, apiKey));
    reports.push({ group: index === 0 ? "A" : "B", results });
  }
  console.log(JSON.stringify({ dryRun, reports }, null, 2));
  for (const report of reports) {
    for (const result of report.results.filter(result => result.incomplete)) {
      const { turn, warning, modelResponse } = result.incomplete;
      console.error(`Group ${report.group}, ${result.scenario}, turn ${turn}: ${warning}. ${JSON.stringify(modelResponse || {})}`);
    }
  }
  if (reports.some(report => report.results.some(result =>
    result.providerFailures || Object.values(result.checks).some(pass => !pass)))) process.exitCode = 1;
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
