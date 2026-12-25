const test = require("node:test");
const assert = require("node:assert/strict");
const { decideMissedCallSms: decide } = require("../missed-call-sms-policy");
const base = { clinicEnabled:true, optedOut:false, contactPermitted:true, staffAnswered:false,
  bookingConfirmed:false, inquiryResolved:false, urgent:false, trusted:true, terminal:true,
  missedCall:true, fallbackPending:false, outcome:"abandoned" };
test("eligible terminal unresolved outcomes", () => {
  for (const outcome of ["abandoned","ai_unavailable","interrupted_unresolved","callback_requested"])
    assert.deepEqual(decide({...base,outcome}), {decision:"send",reason:outcome});
});
test("resolved evidence overrides unresolved label", () => {
  for (const key of ["staffAnswered","bookingConfirmed","inquiryResolved"])
    assert.equal(decide({...base,[key]:true}).decision,"skip");
});
test("declined, booked and resolved outcomes suppress SMS", () => {
  for (const outcome of ["declined","booked","resolved"])
    assert.equal(decide({...base,outcome}).decision,"skip");
});
test("clinic pause and contact restrictions override eligibility", () => {
  for (const patch of [{clinicEnabled:false},{optedOut:true},{contactPermitted:false}])
    assert.equal(decide({...base,...patch}).decision,"skip");
});
test("urgent and ongoing fallback require hold", () => {
  for (const patch of [{urgent:true},{fallbackPending:true},{terminal:false}])
    assert.equal(decide({...base,...patch}).decision,"hold");
});
test("untrusted, incomplete or ambiguous evidence fails closed", () => {
  for (const patch of [{trusted:false},{missedCall:false},{contactPermitted:undefined},{optedOut:undefined},{staffAnswered:undefined},{bookingConfirmed:undefined},{inquiryResolved:undefined},{urgent:undefined},{fallbackPending:undefined},{outcome:"unknown"}])
    assert.equal(decide({...base,...patch}).decision,"hold");
  assert.notEqual(decide().decision,"send");
});
