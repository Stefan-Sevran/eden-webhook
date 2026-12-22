const {appointmentEmail} = require("./transactional-email");
const { outcomeKey } = require("./outcome-ledger");

const reminderContacts = {
  email: /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i,
  sms: /^\+[1-9]\d{7,14}$/
};

function validReminderContact(channel, contact) {
  return typeof contact === "string" && contact.length <= 254 && Boolean(reminderContacts[channel]?.test(contact));
}

function createAppointmentReminderSender({ resendKey, fromEmail, smsAccountSid, smsAuthToken, smsServiceSid, fetchImpl = fetch }) {
  const channels = [
    ...(resendKey && fromEmail ? ["email"] : []),
    ...(/^AC[0-9a-f]{32}$/i.test(smsAccountSid ?? "") && smsAuthToken &&
      /^MG[0-9a-f]{32}$/i.test(smsServiceSid ?? "") ? ["sms"] : [])
  ];
  async function send({ channel, contact, clinicName, date, job }) {
    if (!channels.includes(channel) || !validReminderContact(channel, contact)) return false;
    const text = clinicName + " appointment reminder. Your visit is on " + date +
      ". To turn off email or SMS reminders, send STOP REMINDERS to the clinic on Messenger.";
    const response = channel === "email" ? await fetchImpl("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: "Bearer " + resendKey, "Content-Type": "application/json",
        "Idempotency-Key": outcomeKey("appointment_reminder", job.event_key, job.revision, job.kind) },
      body: JSON.stringify({ from: fromEmail, to: [contact], subject: "Appointment reminder from " + clinicName, text, html:appointmentEmail({clinicName,date}) }),
      signal: AbortSignal.timeout(8000)
    }) : await fetchImpl("https://api.twilio.com/2010-04-01/Accounts/" + smsAccountSid + "/Messages.json", {
      method: "POST",
      headers: {
        Authorization: "Basic " + Buffer.from(smsAccountSid + ":" + smsAuthToken).toString("base64"),
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: new URLSearchParams({ To: contact, MessagingServiceSid: smsServiceSid, Body: text }),
      signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) return false;
    const result = await response.json();
    return channel === "email" ? Boolean(result.id) : Boolean(result.sid);
  }
  return { channels, send };
}

module.exports = { createAppointmentReminderSender, validReminderContact };

