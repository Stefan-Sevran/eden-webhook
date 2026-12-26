"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createHmac, timingSafeEqual } = require("node:crypto");
const { once } = require("node:events");
const { createDirectTestServer, parseForm } = require("../scripts/elevenlabs/direct-test-server.cjs");

const config = { enabled: true, publicUrl: "https://test.example", accountSid: "AC" + "a".repeat(32),
  ingressNumber: "+12025550101", callerNumber: "+12025550102", agentId: "agent_testagent00001",
  apiKey: "fake_api_key", authToken: "fake_twilio_token", elevenSecret: "fake_eleven_secret" };
const root = "CA" + "b".repeat(32), stream = "MZ" + "c".repeat(32), conversation = "conv_testconversation01";
const form = { AccountSid: config.accountSid, CallSid: root, Direction: "inbound", From: config.callerNumber, To: config.ingressNumber };
const xml = '<Response><Connect><Stream url="wss://api.elevenlabs.io/stream"><Parameter name="session" value="sensitive_session"/></Stream></Connect></Response>';
const data = { agent_id: config.agentId, conversation_id: conversation, transcript: [{ message: "sensitive_transcript" }],
  metadata: { phone_call: { type: "twilio", direction: "inbound", agent_number: config.ingressNumber,
    external_number: config.callerNumber, call_sid: root, stream_sid: stream } } };

function signForm(params, url = config.publicUrl + "/direct-test-inbound", token = config.authToken) {
  return createHmac("sha1", token).update(url + Object.keys(params).sort().map(k => k + params[k]).join("")).digest("base64");
}
// Only for offline boundary tests. CLI uses the actual Twilio SDK.
function referenceValidator(token, provided, url, params) {
  const a = Buffer.from(signForm(params, url, token)), b = Buffer.from(provided);
  return a.length === b.length && timingSafeEqual(a, b);
}
function signEleven(raw, timestamp = Math.floor(Date.now() / 1000)) {
  return "t=" + timestamp + ",v0=" + createHmac("sha256", config.elevenSecret).update(String(timestamp) + ".").update(raw).digest("hex");
}

async function setup(t, options = {}) {
  let requests = 0;
  const events = [];
  const server = createDirectTestServer(config, {
    validateTwilioRequest: referenceValidator, emit: event => events.push(event),
    fetchImpl: async () => { requests++; return Response.json(xml); }, ...options
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port;
  return { events, requests: () => requests,
    send: (route, init) => fetch(base + route, init),
    inbound: (params = form, { signature = signForm(params), body = new URLSearchParams(params).toString(), headers = {} } = {}) =>
      fetch(base + "/direct-test-inbound", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded",
        "X-Twilio-Signature": signature, ...headers }, body }),
    postCall: (payload = data, { raw = JSON.stringify({ type: "post_call_transcription", data: payload }), signature = signEleven(raw) } = {}) =>
      fetch(base + "/direct-test-post-call", { method: "POST", headers: { "Content-Type": "application/json", "ElevenLabs-Signature": signature }, body: raw })
  };
}
test("startup needs explicit opt-in and valid origin plus distinct credentials", () => {
  for (const altered of [{ enabled: false }, { publicUrl: "http://test.example" }, { publicUrl: "https://test.example/path" },
    { elevenSecret: config.authToken }, { apiKey: "" }]) {
    assert.throws(() => createDirectTestServer({ ...config, ...altered }, { validateTwilioRequest: referenceValidator }));
  }
});
test("form parsing preserves plus and whitespace; rejects duplicates, prototype keys and malformed encoding", () => {
  assert.deepEqual(parseForm(Buffer.from("From=%2B12025550101&Foo=a+b%20")), { From: "+12025550101", Foo: "a b " });
  for (const bad of ["To=a&To=b", "To=a&%54o=b", "constructor=x", "__proto__=x", "To=%FF", "From=%", "NoEquals"]) {
    assert.throws(() => parseForm(Buffer.from(bad)));
  }
});
test("only fixed routes and methods; health supplies no configuration", async t => {
  const s = await setup(t);
  const health = await s.send("/health");
  assert.equal(health.status, 200); assert.equal(await health.text(), "ready");
  assert.equal(health.headers.get("cache-control"), "no-store");
  assert.equal((await s.send("/direct-test-inbound")).status, 404);
  assert.equal((await s.send("/direct-test-inbound?x=1", { method: "POST" })).status, 404);
  assert.equal((await s.send("/unknown", { method: "POST" })).status, 404);
  assert.equal(s.requests(), 0);
});
test("unsigned, tampered, wrong origin, wrong content type and duplicate fields never register", async t => {
  const s = await setup(t);
  assert.equal((await s.inbound(form, { signature: "" })).status, 403);
  assert.equal((await s.inbound({ ...form, From: "+12025550103" }, { signature: signForm(form) })).status, 403);
  assert.equal((await s.inbound(form, { signature: signForm(form, "https://evil.example/direct-test-inbound"),
    headers: { "X-Forwarded-Host": "evil.example" } })).status, 403);
  assert.equal((await s.inbound(form, { headers: { "Content-Type": "application/json" } })).status, 415);
  assert.equal((await s.inbound(form, { body: new URLSearchParams(form).toString() + "&To=duplicate" })).status, 400);
  assert.equal(s.requests(), 0); assert.deepEqual(s.events, []);
});
test("valid signatures for wrong account, destination and caller never register", async t => {
  const s = await setup(t);
  assert.equal((await s.inbound({ ...form, AccountSid: "AC" + "d".repeat(32) })).status, 403);
  assert.equal((await s.inbound({ ...form, To: "+12025550103" })).status, 403);
  const denied = await s.inbound({ ...form, From: "+12025550103" });
  assert.equal(denied.status, 200); assert.match(await denied.text(), /<Hangup\/>/);
  assert.equal(s.requests(), 0); assert.deepEqual(s.events, []);
});
test("signed test caller receives exact TwiML, replay preserved and second root terminated", async t => {
  const s = await setup(t);
  const responses = await Promise.all([s.inbound(), s.inbound()]);
  for (const response of responses) {
    assert.equal(response.status, 200); assert.equal(await response.text(), xml);
    assert.match(response.headers.get("content-type"), /^application\/xml/);
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
  assert.equal(s.requests(), 1);
  const denied = await s.inbound({ ...form, CallSid: "CA" + "d".repeat(32) });
  assert.match(await denied.text(), /<Hangup\/>/);
  assert.equal(s.requests(), 1);
  assert.ok(s.events.some(e => e.rootCallSid === root && e.replay === true));
  assert.ok(!JSON.stringify(s.events).includes("sensitive_session"));
});
test("ambiguous provider response produces safe termination and does not retry", async t => {
  let calls = 0;
  const s = await setup(t, { fetchImpl: async () => { calls++; throw Error("sensitive_error"); } });
  for (const response of [await s.inbound(), await s.inbound()]) {
    assert.equal(response.status, 200); assert.match(await response.text(), /<Hangup\/>/);
  }
  assert.equal(calls, 1); assert.equal(s.events[0].status, "unknown");
  assert.ok(!JSON.stringify(s.events).includes("sensitive_error"));
});
test("post-call signature, expiry, and raw-body tampering rejected; unrelated agent/caller ignored", async t => {
  const s = await setup(t);
  await s.inbound();
  const raw = JSON.stringify({ type: "post_call_transcription", data });
  assert.equal((await s.postCall(data, { signature: "" })).status, 403);
  assert.equal((await s.postCall(data, { signature: signEleven(raw, Math.floor(Date.now() / 1000) - 7200) })).status, 403);
  assert.equal((await s.postCall(data, { raw: raw + " ", signature: signEleven(raw) })).status, 403);
  assert.equal((await s.postCall({ ...data, agent_id: "agent_testagent00002" })).status, 200);
  assert.equal((await s.postCall({ ...data, metadata: { phone_call: { ...data.metadata.phone_call, external_number: "+12025550103" } } })).status, 200);
  assert.equal(s.events.length, 1);
});
test("signed exact root matches, different root held and only scoped metadata logged", async t => {
  const s = await setup(t);
  await s.inbound();
  const wrong = { ...data, metadata: { phone_call: { ...data.metadata.phone_call, call_sid: "CA" + "d".repeat(32) } } };
  assert.equal((await s.postCall(wrong)).status, 200);
  assert.equal(s.events[1].status, "hold");
  assert.equal(s.events[1].reason, "no_matching_registration");
  assert.equal((await s.postCall(data)).status, 200);
  assert.deepEqual(s.events[2], { event: "direct_post_call", signatureVerified: true, status: "matched_observation",
    destinationMatches: true, identityValid: true, observedCallSid: root, streamSid: stream, conversationId: conversation, replay: false });
  assert.equal((await s.postCall(data)).status, 200);
  assert.equal(s.events[3].replay, true);
  const serialized = JSON.stringify(s.events);
  for (const secret of [config.callerNumber, config.ingressNumber, config.apiKey, config.authToken,
    config.elevenSecret, "sensitive_session", "sensitive_transcript"]) assert.ok(!serialized.includes(secret));
});
test("scoped but mismatched destination logs only diagnostic flags, not IDs", async t => {
  const s = await setup(t);
  await s.inbound();
  const wrong = { ...data, metadata: { phone_call: { ...data.metadata.phone_call, agent_number: "+12025550103" } } };
  await s.postCall(wrong);
  assert.equal(s.events[1].destinationMatches, false);
  assert.equal(s.events[1].status, "hold");
  assert.equal(Object.hasOwn(s.events[1], "observedCallSid"), false);
  assert.equal(Object.hasOwn(s.events[1], "conversationId"), false);
});
test("oversized request bodies are rejected without registration", async t => {
  const s = await setup(t);
  assert.equal((await s.inbound(form, { body: "x".repeat(32769) })).status, 413);
  const raw = "x".repeat(2 * 1024 * 1024 + 1);
  assert.equal((await s.postCall(data, { raw })).status, 413);
  assert.equal(s.requests(), 0);
});
let sdk;
try { sdk = require("twilio"); } catch (error) { if (error.code !== "MODULE_NOT_FOUND") throw error; }
test("actual installed Twilio SDK accepts a signed scoped call and rejects tampering", { skip: !sdk && "Twilio SDK not installed in isolated test workspace" }, async t => {
  const s = await setup(t, { validateTwilioRequest: sdk.validateRequest });
  assert.equal((await s.inbound({ ...form, From: "+12025550103" }, { signature: signForm(form) })).status, 403);
  const accepted = await s.inbound();
  assert.equal(accepted.status, 200); assert.equal(await accepted.text(), xml);
  assert.equal(s.requests(), 1);
});
