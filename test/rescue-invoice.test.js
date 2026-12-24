"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { prepareRescueInvoice } = require("../rescue-invoice");
const report = {
  id: "00000000-0000-4000-8000-000000000001",
  account_id: "00000000-0000-4000-8000-000000000002",
  location_id: "00000000-0000-4000-8000-000000000003",
  kind: "settlement", approved_at: "2026-12-24T00:00:00Z",
  snapshot: { currency: "PHP", share_minor: 900000, collected_minor: 6000000, entries: [{ patient: "private" }] }
};
test("uses approved share exactly and excludes patient data", () => {
  const result = prepareRescueInvoice(report);
  assert.equal(result.amount, 900000);
  assert.equal(result.currency, "php");
  assert.equal(result.metadata.rescue_report_id, report.id);
  assert.doesNotMatch(JSON.stringify(result), /patient|private|6000000/);
});
test("supports current settlement currencies", () => {
  for (const currency of ["PHP", "THB", "USD"]) {
    assert.equal(prepareRescueInvoice({...report, snapshot: {currency, share_minor: 1500}}).currency, currency.toLowerCase());
  }
});
test("rejects unapproved and results reports", () => {
  assert.throws(() => prepareRescueInvoice({...report, approved_at: null}));
  assert.throws(() => prepareRescueInvoice({...report, kind: "results"}));
});
test("rejects invalid amounts and currencies", () => {
  for (const amount of [0, -1, 1.5, "1500", NaN, Infinity]) {
    assert.throws(() => prepareRescueInvoice({...report, snapshot: {currency: "PHP", share_minor: amount}}));
  }
  assert.throws(() => prepareRescueInvoice({...report, snapshot: {currency: "JPY", share_minor: 1500}}));
});
test("rejects existing checkout and invalid identity", () => {
  assert.throws(() => prepareRescueInvoice({...report, checkout_url: "https://example.com"}));
  assert.throws(() => prepareRescueInvoice({...report, account_id: "invalid"}));
});
