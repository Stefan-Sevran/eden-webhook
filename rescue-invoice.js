"use strict";

// Pure preparation only: no network calls, payment creation or database writes.
function prepareRescueInvoice(report) {
  if (!report || report.kind !== "settlement" || !report.approved_at) {
    throw new Error("An approved settlement is required");
  }
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  for (const key of ["id", "account_id", "location_id"]) {
    if (typeof report[key] !== "string" || !uuid.test(report[key])) {
      throw new Error("Invalid settlement identity");
    }
  }
  const { currency, share_minor: amount } = report.snapshot || {};
  if (!["PHP", "THB", "USD"].includes(currency)) {
    throw new Error("Unsupported settlement currency");
  }
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new Error("A positive integer settlement balance is required");
  }
  if (report.checkout_url) throw new Error("Settlement already has a checkout link");
  return {
    amount,
    currency: currency.toLowerCase(),
    description: "Eden Clinic Network — Revenue Rescue settlement",
    metadata: {
      rescue_report_id: report.id,
      clinic_account_id: report.account_id,
      clinic_location_id: report.location_id
    }
  };
}

module.exports = { prepareRescueInvoice };
