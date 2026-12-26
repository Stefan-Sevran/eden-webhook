"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createDirectRegistration, isDirectStream } = require("../missed-call-elevenlabs-register");

const accountSid = "AC" + "a".repeat(32), callSid = "CA" + "b".repeat(32);
const agentId = "agent_testagent00001", ingressNumber = "+12025550101", callerNumber = "+12025550102";
const config = { enabled: true, accountSid, agentId, ingressNumber, callerNumber, apiKey: "fake_key" };
const body = { AccountSid: accountSid, CallSid: callSid, To: ingressNumber, From: callerNumber, Direction: "inbound" };
const xml = '<?xml version="1.0" encoding="UTF-8"?><Response><Connect><Stream url="wss://api.elevenlabs.io/v1/convai/twilio/inbound_call"><Parameter name="session" value="fake_sensitive_session"/></Stream></Connect></Response>';
const response = () => Response.json(xml);
const data = { agent_id: agentId, conversation_id: "conv_testconversation01",
  metadata: { phone_call: { type: "twilio", direction: "inbound", agent_number: ingressNumber,
    external_number: callerNumber, call_sid: callSid, stream_sid: "MZ" + "c".repeat(32) } } };

test("default off never requests even with a valid call", async () => {
  const adapter = createDirectRegistration({ ...config, enabled: false, fetchImpl: async () => assert.fail("network") });
  assert.deepEqual(await adapter.registerAuthenticatedInbound(body), { status: "disabled" });
  assert.deepEqual(await adapter.compareAuthenticatedPostCall(data), { status: "disabled" });
  for (const invalid of [{ enabled: "true" }, { ...config, apiKey: "" }, { ...config, maxCalls: 0 },
    { ...config, timeoutMs: 9000 }, { ...config, callerNumber: ingressNumber }]) {
    assert.throws(() => createDirectRegistration(invalid));
  }
});
test("account, caller, destination, direction, parent and malformed SID blocked", async () => {
  const adapter = createDirectRegistration({ ...config, fetchImpl: async () => assert.fail("network") });
  for (const altered of [{ AccountSid: "AC" + "d".repeat(32) }, { To: "+12025550103" },
    { From: "+12025550103" }, { Direction: "outbound-api" }, { ParentCallSid: callSid }, { CallSid: [callSid] }]) {
    assert.deepEqual(await adapter.registerAuthenticatedInbound({ ...body, ...altered }),
      { status: "hold", reason: "call_identity_mismatch" });
  }
});
test("POST fixed endpoint, documented fields only, no call SID override, valid JSON-string TwiML unchanged", async () => {
  const adapter = createDirectRegistration({ ...config, fetchImpl: async (url, options) => {
    assert.equal(url, "https://api.elevenlabs.io/v1/convai/twilio/register-call");
    assert.equal(options.method, "POST");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers["xi-api-key"], config.apiKey);
    assert.equal(options.headers["Content-Type"], "application/json");
    assert.ok(options.signal);
    assert.deepEqual(JSON.parse(options.body), { agent_id: agentId, from_number: callerNumber, to_number: ingressNumber, direction: "inbound" });
    return response();
  } });
  assert.deepEqual(await adapter.registerAuthenticatedInbound({ ...body, agent_id: "untrusted", dynamic_variables: { system__call_sid: "forged" } }),
    { status: "registered", callSid, twiml: xml, replay: false });
});
test("raw XML is accepted without rewriting", async () => {
  const adapter = createDirectRegistration({ ...config, fetchImpl: async () => new Response(xml, { headers: { "content-type": "application/xml; charset=utf-8" } }) });
  assert.equal((await adapter.registerAuthenticatedInbound(body)).twiml, xml);
});
test("parallel and replayed deliveries never register twice; maximum distinct calls enforced", async () => {
  let requests = 0;
  const adapter = createDirectRegistration({ ...config, maxCalls: 1, fetchImpl: async () => { requests++; return response(); } });
  const results = await Promise.all([adapter.registerAuthenticatedInbound(body), adapter.registerAuthenticatedInbound(body)]);
  assert.equal(requests, 1);
  assert.equal(results.filter(r => r.replay).length, 1);
  assert.ok(results.every(r => r.status === "registered"));
  assert.equal((await adapter.registerAuthenticatedInbound(body)).replay, true);
  assert.equal((await adapter.registerAuthenticatedInbound({ ...body, CallSid: "CA" + "d".repeat(32) })).reason, "test_limit_reached");
  assert.equal(requests, 1);
});
test("provider rejection and uncertain responses never return TwiML or retry", async () => {
  for (const [status, expected] of [[401, "rejected"], [422, "rejected"], [429, "unknown"], [503, "unknown"], [302, "unknown"]]) {
    let count = 0;
    const adapter = createDirectRegistration({ ...config, fetchImpl: async () => {
      count++; return new Response("provider private details", { status });
    } });
    const first = await adapter.registerAuthenticatedInbound(body);
    assert.deepEqual(first, { status: expected, reason: "provider_http", httpStatus: status, callSid, replay: false });
    assert.equal((await adapter.registerAuthenticatedInbound(body)).replay, true);
    assert.equal(count, 1);
  }
});
test("network errors and timeout remain uncertain across replay", async () => {
  for (const fetchImpl of [async () => { throw Error("private"); },
    async (_, { signal }) => new Promise((_, reject) => {
      const timer = setTimeout(() => reject(Error("unexpected")), 1000);
      signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
    })]) {
    const adapter = createDirectRegistration({ ...config, timeoutMs: 5, fetchImpl });
    const first = await adapter.registerAuthenticatedInbound(body);
    assert.deepEqual(first, { status: "unknown", reason: "request_or_response_failure", callSid, replay: false });
    assert.deepEqual(await adapter.registerAuthenticatedInbound(body), { ...first, replay: true });
  }
});
test("oversize, malformed JSON, unexpected type, nonstring and unsafe TwiML never pass", async () => {
  for (const make of [
    () => new Response("x".repeat(65537), { headers: { "content-type": "text/plain" } }),
    () => new Response("{", { headers: { "content-type": "application/json" } }),
    () => new Response(xml, { headers: { "content-type": "text/html" } }),
    () => Response.json({ twiml: xml }),
    () => Response.json("<Response><Dial>+12025550103</Dial></Response>")
  ]) {
    const adapter = createDirectRegistration({ ...config, fetchImpl: async () => make() });
    const result = await adapter.registerAuthenticatedInbound(body);
    assert.equal(result.status, "unknown");
    assert.equal(Object.hasOwn(result, "twiml"), false);
  }
});
test("direct-stream grammar rejects foreign destinations, active XML, redirects and duplicate attributes", () => {
  assert.equal(isDirectStream(xml), true);
  assert.equal(isDirectStream("<Response><Connect><Stream url='wss://api.elevenlabs.io/stream'/></Connect></Response>"), true);
  for (const changed of [
    xml.replace("api.elevenlabs.io", "elevenlabs.io.evil.test"),
    xml.replace("api.elevenlabs.io", "evilelevenlabs.io"),
    xml.replace("wss:", "ws:"),
    xml.replace("api.elevenlabs.io", "api.elevenlabs.io@evil.test"),
    xml.replace("api.elevenlabs.io", "api.elevenlabs.io:9999"),
    xml.replace("inbound_call", "inbound_call?secret=x"),
    xml.replace("<Connect>", '<Connect action="https://evil.test">'),
    xml.replace("<Stream ", '<Stream statusCallback="https://evil.test" '),
    xml.replace("<Stream ", '<Stream url="wss://evil.test/" '),
    xml.replace("<Parameter ", "<Dial "),
    xml.replace("</Connect>", "</Connect><Redirect>https://evil.test</Redirect>"),
    xml.replace("<Response>", "<!DOCTYPE Response><Response>"),
    xml.replace("</Stream>", '<Parameter name="session" value="other"/></Stream>')
  ]) assert.equal(isDirectStream(changed), false, changed);
});
test("post-call comparison requires exact root SID and scoped metadata from an accepted registration", async () => {
  const adapter = createDirectRegistration({ ...config, fetchImpl: async () => response() });
  assert.equal((await adapter.compareAuthenticatedPostCall(data)).reason, "no_matching_registration");
  await adapter.registerAuthenticatedInbound(body);
  for (const altered of [{ call_sid: "CA" + "d".repeat(32) }, { agent_number: "+12025550103" },
    { external_number: "+12025550103" }, { stream_sid: null }, { direction: "outbound" }]) {
    const result = await adapter.compareAuthenticatedPostCall({ ...data, metadata: { phone_call: { ...data.metadata.phone_call, ...altered } } });
    assert.equal(result.status, "hold");
  }
  assert.equal((await adapter.compareAuthenticatedPostCall({ ...data, agent_id: "agent_testagent00002" })).status, "hold");
  const matched = await adapter.compareAuthenticatedPostCall(data);
  assert.deepEqual(matched, { status: "matched_observation", callSid, streamSid: data.metadata.phone_call.stream_sid,
    conversationId: data.conversation_id, replay: false });
  assert.equal((await adapter.compareAuthenticatedPostCall(data)).replay, true);
  assert.equal((await adapter.compareAuthenticatedPostCall({ ...data, conversation_id: "conv_testconversation02" })).reason, "conflicting_observation");
  assert.equal((await adapter.compareAuthenticatedPostCall(data)).reason, "conflicting_observation");
});
test("conversation and stream cannot be reused by another registered root", async () => {
  const adapter = createDirectRegistration({ ...config, fetchImpl: async () => response() });
  const second = "CA" + "d".repeat(32);
  await adapter.registerAuthenticatedInbound(body);
  await adapter.registerAuthenticatedInbound({ ...body, CallSid: second });
  assert.equal((await adapter.compareAuthenticatedPostCall(data)).status, "matched_observation");
  assert.equal((await adapter.compareAuthenticatedPostCall({ ...data, metadata: { phone_call: { ...data.metadata.phone_call, call_sid: second } } })).reason, "conflicting_observation");
  assert.equal((await adapter.compareAuthenticatedPostCall(data)).reason, "conflicting_observation");
});
