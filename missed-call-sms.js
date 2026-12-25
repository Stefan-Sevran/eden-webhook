"use strict";

const markets = Object.freeze({
  TH: { phone: /^\+66[689]\d{8}$/, sender: "Eden", body: name => "Eden: " + name + " missed your call. Please call again to book your appointment." },
  PH: { phone: /^\+639\d{9}$/, sender: "EDEN", body: name => "EDEN: We missed your call to " + name + ". If you still need help, please contact the clinic directly." }
});

// Only trusted, preapproved clinic configuration may supply the clinic name.
// This transport is intentionally not wired to any webhook or scheduler.
function createMissedCallSms({ accountSid, authToken, enabledCountries = [], fetchImpl = fetch } = {}) {
  const enabled = new Set(enabledCountries);
  async function send({ country, to, approvedClinicName, eligible = false, clinicEnabled = false, statusCallback } = {}) {
    const market = Object.hasOwn(markets, country) ? markets[country] : null;
    if (!market || !enabled.has(country) || clinicEnabled !== true || eligible !== true)
      return { status: "skipped", reason: "disabled_or_ineligible" };
    if (!market.phone.test(to || "")) return { status: "skipped", reason: "invalid_destination" };
    if (typeof approvedClinicName !== "string" || !/^[A-Za-z0-9 .&'()-]{1,60}$/.test(approvedClinicName.trim()))
      return { status: "skipped", reason: "invalid_clinic_name" };
    if (!/^AC[0-9a-f]{32}$/i.test(accountSid || "") || !authToken)
      return { status: "skipped", reason: "missing_credentials" };
    const body = market.body(approvedClinicName.trim());
    try {
      const response = await fetchImpl("https://api.twilio.com/2010-04-01/Accounts/" + accountSid + "/Messages.json", {
        method: "POST",
        headers: { Authorization: "Basic " + Buffer.from(accountSid + ":" + authToken).toString("base64"),
          "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ From: market.sender, To: to, Body: body, ...(statusCallback ? { StatusCallback: statusCallback } : {}) }),
        signal: AbortSignal.timeout(8000)
      });
      if (!response.ok) return { status: response.status >= 500 || response.status === 408 ? "unknown" : "rejected", httpStatus: response.status };
      const result = await response.json();
      if (!/^SM[0-9a-f]{32}$/i.test(result.sid || "")) return { status: "unknown" };
      return { status: "accepted", messageSid: result.sid, providerStatus: result.status || "unknown" };
    } catch {
      // A timeout or malformed response may follow a successful provider write.
      // Never retry automatically here.
      return { status: "unknown" };
    }
  }
  return { send };
}

module.exports = { createMissedCallSms };
