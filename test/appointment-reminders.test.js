const test = require("node:test");
const assert = require("node:assert/strict");
const { createAppointmentReminderSender } = require("../appointment-reminders");

test("appointment reminders use separate provider channels and accept only valid recipients", async () => {
  const calls = [];
  const sender = createAppointmentReminderSender({
    resendKey: "email-key", fromEmail: "clinic@example.test",
    smsAccountSid: "AC" + "1".repeat(32), smsAuthToken: "sms-key", smsServiceSid: "MG" + "2".repeat(32),
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return Response.json(url.includes("resend") ? { id: "email-id" } : { sid: "sms-id" });
    }
  });
  assert.deepEqual(sender.channels, ["email", "sms"]);
  const base = { clinicName: "Harborlight", date: "Tuesday at 5 PM", job: {
    event_key: "event-key", revision: "revision-key", kind: "email_reminder"
  } };
  assert.equal(await sender.send({ ...base, channel: "sms", contact: "09171234567" }), false);
  assert.equal(calls.length, 0);
  assert.equal(await sender.send({ ...base, channel: "email", contact: "alex@example.test" }), true);
  assert.equal(await sender.send({ ...base, channel: "sms", contact: "+639171234567" }), true);
  assert.ok(calls[0].options.headers["Idempotency-Key"]);
  assert.deepEqual(JSON.parse(calls[0].options.body).to, ["alex@example.test"]);
  assert.equal(calls[1].options.body.get("To"), "+639171234567");
  assert.match(calls[1].options.body.get("Body"), /STOP REMINDERS/);
});
