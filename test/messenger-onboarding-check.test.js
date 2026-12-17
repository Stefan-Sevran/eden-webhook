const assert = require("node:assert/strict");
const test = require("node:test");
const { createMessengerOnboardingCheck } = require("../messenger-onboarding-check");

const location = { locationId: "41652cdc-a685-44d5-85fc-d64466c570f4", timezone: "Asia/Manila", clinicName: "Test Clinic" };
const facts = { services: "Skin consultation: ₱800.\nGlow Reset facial: ₱2,100.",
  hours: "Daily, 9:00 AM to 6:00 PM", address: "12 Sample Street, Manila",
  bookingRules: "Appointments require approval.", bookingMode: "requests" };
const modelFetch = async (url, options) => {
  assert.equal(url, "https://api.openai.com/v1/chat/completions");
  const input = JSON.parse(JSON.parse(options.body).messages.at(-1).content);
  const booking = /book (.+) on (.+) at (.+)\./.exec(input.message);
  const value = input.message.includes("located") ? {
    intent: "answer", reply: "We're at 12 Sample Street, Manila."
  } : booking ? {
    intent: "booking", reply: "I can help with that.", service: booking[1],
    requestedDay: booking[2], requestedClock: booking[3]
  } : {
    intent: "answer", reply: "I can help with that.", service: input.message.includes("Glow") ? "Glow Reset facial" : "Skin consultation"
  };
  return Response.json({ choices: [{ message: { content: JSON.stringify(value) } }] });
};

test("runs the real Messenger handler with isolated booking and delivery adapters", async () => {
  const check = createMessengerOnboardingCheck({ openaiKey: "test", fetchImpl: modelFetch });
  const report = await check({ ...location, facts, isAutomatic: async service => service === "Skin consultation" });
  assert.equal(report.checks.length, 7);
  assert.ok(report.checks.every(item => item.passed), JSON.stringify(report.checks));
});

test("uses the patient’s signed time choice where self-rescheduling is enabled", async t => {
  const settings = { RENDER_SERVICE_NAME: "eden-webhook-staging",
    CLINIC_MESSENGER_AUTO_RESCHEDULE_LOCATION: location.locationId };
  for (const [key, value] of Object.entries(settings)) {
    const previous = process.env[key];
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
    process.env[key] = value;
  }
  const check = createMessengerOnboardingCheck({ openaiKey: "test", fetchImpl: modelFetch });
  const report = await check({ ...location, facts, isAutomatic: async () => true });
  assert.ok(report.checks.every(item => item.passed), JSON.stringify(report.checks));
  assert.match(report.checks.find(item => item.label.includes("Reschedule")).reply, /appointment has moved to/i);
});

test("a mismatched clinic address surfaces for owner review", async () => {
  const check = createMessengerOnboardingCheck({ openaiKey: "test", fetchImpl: modelFetch });
  const report = await check({ ...location, facts: { ...facts, address: "17 Another Lane, Manila" }, isAutomatic: async () => false });
  assert.equal(report.checks[0].passed, false);
});

test("a fictional clinic can accurately say it has no physical location", async () => {
  const check = createMessengerOnboardingCheck({ openaiKey: "test", fetchImpl: async (url, options) => {
    if (options.body.includes("Where is your clinic located?")) {
      return Response.json({ choices: [{ message: { content: JSON.stringify({
        intent: "answer", reply: "This demo clinic doesn't have a physical location."
      }) } }] });
    }
    return modelFetch(url, options);
  } });
  const report = await check({ ...location, facts: { ...facts,
    address: "Manila, Philippines. This is a fictional demo clinic with no physical location."
  }, isAutomatic: async () => false });
  assert.equal(report.checks[0].passed, true);
});

test("an unavailable model cannot produce a passing address check", async () => {
  const check = createMessengerOnboardingCheck({ openaiKey: "test", fetchImpl: async () => new Response(null, { status: 401 }) });
  const report = await check({ ...location, facts, isAutomatic: async () => false });
  assert.equal(report.checks[0].passed, false);
});
