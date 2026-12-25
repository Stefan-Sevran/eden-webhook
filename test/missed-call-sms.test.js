const test = require("node:test");
const assert = require("node:assert/strict");
const { createMissedCallSms } = require("../missed-call-sms");
const sid = "SM" + "a".repeat(32);
const input = { country: "TH", to: "+66812345678", approvedClinicName: "Smile Dental Clinic", eligible: true, clinicEnabled: true };
function setup(overrides = {}) {
  const calls = [];
  const sender = createMissedCallSms({
    accountSid: "AC" + "b".repeat(32), authToken: "fake-test-token", enabledCountries: ["TH"],
    fetchImpl: async (url, options) => { calls.push({ url, options }); return { ok: true, json: async () => ({ sid, status: "queued" }) }; },
    ...overrides
  });
  return { sender, calls };
}
test("Thai sender and exact template; accepted is not delivered", async () => {
  const { sender, calls } = setup();
  assert.deepEqual(await sender.send(input), { status: "accepted", messageSid: sid, providerStatus: "queued" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.body.get("From"), "Eden");
  assert.equal(calls[0].options.body.get("Body"), "Eden: Smile Dental Clinic missed your call. Please call again to book your appointment.");
});
test("Philippine sender only when explicitly enabled", async () => {
  const ph = { ...input, country: "PH", to: "+639123456789" };
  const disabled = setup();
  assert.equal((await disabled.sender.send(ph)).status, "skipped");
  assert.equal(disabled.calls.length, 0);
  const enabled = setup({ enabledCountries: ["PH"] });
  assert.equal((await enabled.sender.send(ph)).status, "accepted");
  assert.equal(enabled.calls[0].options.body.get("From"), "EDEN");
  assert.equal(enabled.calls[0].options.body.get("Body"), "EDEN: We missed your call to Smile Dental Clinic. If you still need help, please contact the clinic directly.");
});
test("default off, invalid destination, country mismatch, paused clinic and ineligible event", async () => {
  const off = setup({ enabledCountries: [] });
  assert.equal((await off.sender.send(input)).status, "skipped");
  assert.equal(off.calls.length, 0);
  const { sender, calls } = setup();
  for (const patch of [{to:"0812345678"}, {to:"+639123456789"}, {country:"US"}, {country:"constructor"}, {clinicEnabled:false}, {eligible:false}, {approvedClinicName:""}]) {
    assert.equal((await sender.send({...input,...patch})).status, "skipped");
  }
  assert.equal(calls.length, 0);
});
test("missing credentials prevents sending", async () => {
  const { sender, calls } = setup({authToken: ""});
  assert.equal((await sender.send(input)).status, "skipped");
  assert.equal(calls.length, 0);
});
test("timeout is unknown and never retried by transport", async () => {
  let attempts = 0;
  const { sender } = setup({fetchImpl: async () => { attempts++; throw Error("timeout"); }});
  assert.equal((await sender.send(input)).status, "unknown");
  assert.equal(attempts, 1);
});
test("provider rejection and ambiguous server failure are distinct", async () => {
  for (const [code, expected] of [[400,"rejected"],[429,"rejected"],[500,"unknown"],[408,"unknown"]]) {
    const { sender } = setup({fetchImpl: async () => ({ok:false,status:code})});
    assert.equal((await sender.send(input)).status, expected);
  }
});
test("malformed success response is unknown", async () => {
  const { sender } = setup({fetchImpl: async () => ({ok:true,json:async()=>({})})});
  assert.equal((await sender.send(input)).status, "unknown");
});
