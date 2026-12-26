"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { run } = require("../scripts/elevenlabs/direct-preflight.cjs");
const { execute } = require("../scripts/elevenlabs/direct-guided-test.cjs");

const config = { accountSid: "AC" + "a".repeat(32), ingressNumber: "+12025550101",
  callerNumber: "+12025550102", agentId: "agent_testagent00001", authToken: "test-token",
  apiKey: "test-key", publicUrl: "https://example-lab.trycloudflare.com" };
const sid = "PN" + "b".repeat(32);
const studio = "https://webhooks.twilio.com/v1/Accounts/" + config.accountSid + "/Flows/FW" + "c".repeat(32);
const number = { sid, account_sid: config.accountSid, phone_number: config.ingressNumber,
  capabilities: { voice: true }, voice_url: studio, voice_method: "POST", voice_fallback_url: studio,
  voice_fallback_method: "POST", status_callback: studio, status_callback_method: "POST",
  voice_application_sid: "", trunk_sid: null, voice_receive_mode: "voice", voice_caller_id_lookup: false,
  sms_url: "https://other.example/sms" };
const agent = { agent_id: config.agentId, name: "Eden Voice Lab", phone_numbers: [], whatsapp_accounts: [],
  conversation_config: { asr: { user_input_audio_format: "ulaw_8000" }, tts: { agent_output_audio_format: "ulaw_8000" } },
  platform_settings: { workspace_overrides: { webhooks: { post_call_webhook_id: "OpaqueWebhook123", events: ["transcript"] } } } };
async function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "eden-guided-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const state = { number: structuredClone(number), agent: structuredClone(agent), writes: [], failProbe: false, failActivation: false };
  const fetchImpl = async (url, options) => {
    assert.equal(options.redirect, "error");
    const u = new URL(url);
    if (u.origin === config.publicUrl) {
      assert.equal(options.headers?.Authorization, undefined);
      if (u.pathname === "/health") return new Response(state.failProbe ? "wrong" : "ready");
      assert.equal(options.method, "POST");
      return new Response(null, { status: 403 });
    }
    if (u.origin === "https://api.elevenlabs.io") {
      assert.equal(options.method, "GET");
      return Response.json(state.agent);
    }
    assert.equal(u.origin, "https://api.twilio.com");
    assert.equal(options.headers.Authorization, "Basic " + Buffer.from(config.accountSid + ":" + config.authToken).toString("base64"));
    if (u.pathname.endsWith("IncomingPhoneNumbers.json")) {
      assert.equal(options.method, "GET");
      return Response.json({ incoming_phone_numbers: [state.number], next_page_uri: null });
    }
    assert.equal(u.pathname, "/2010-04-01/Accounts/" + config.accountSid + "/IncomingPhoneNumbers/" + sid + ".json");
    if (options.method === "GET") return Response.json(state.number);
    assert.equal(options.method, "POST");
    const body = Object.fromEntries(options.body);
    assert.deepEqual(Object.keys(body).sort(), ["StatusCallback","VoiceFallbackUrl","VoiceUrl"]);
    state.writes.push(body);
    state.number = { ...state.number, voice_url: body.VoiceUrl, voice_fallback_url: body.VoiceFallbackUrl || null,
      status_callback: body.StatusCallback || null };
    if (state.failActivation && body.VoiceUrl !== studio) throw Error("response lost");
    return Response.json(state.number);
  };
  const pre = await run("prepare", config, { home, fetchImpl });
  assert.equal(pre.technicalPreflightPassed, true);
  assert.equal(pre.explicitPostCallWebhook, true);
  const options = { home, fetchImpl, emit: () => {}, confirm: async () => true, wait: async () => {} };
  return { home, state, backup: pre.backup, options };
}
test("plan is read-only and accepts opaque provider webhook IDs", async t => {
  const { state, backup, options } = await fixture(t);
  assert.deepEqual(await execute("plan", config, backup, options), { ready: true, liveTestAuthorized: false });
  assert.deepEqual(state.writes, []);
});
test("changed baseline, bad tunnel and attached agent stop before mutation", async t => {
  const { state, backup, options } = await fixture(t);
  state.number.voice_url = "https://other.example";
  await assert.rejects(execute("run", config, backup, options), /configuration/);
  state.number.voice_url = studio;
  state.failProbe = true;
  await assert.rejects(execute("run", config, backup, options), /health/);
  state.failProbe = false;
  state.agent.phone_numbers = [{ phone_number: config.ingressNumber }];
  await assert.rejects(execute("run", config, backup, options), /configuration/);
  assert.deepEqual(state.writes, []);
});
test("wrong scope or unapproved origin cannot write", async t => {
  const { state, backup, options } = await fixture(t);
  await assert.rejects(execute("run", { ...config, ingressNumber: "+12025550109" }, backup, options), /scope/);
  await assert.rejects(execute("run", { ...config, publicUrl: "https://bad.example" }, backup, options), /tunnel/);
  assert.equal(state.writes.length, 0);
});
test("cancelled confirmation and drift during confirmation never activate", async t => {
  const { state, backup, options } = await fixture(t);
  assert.deepEqual(await execute("run", config, backup, { ...options, confirm: async () => false }), { cancelled: true });
  await assert.rejects(execute("run", config, backup, { ...options, confirm: async () => {
    state.number.status_callback = "https://different.example"; return true;
  } }), /configuration/);
  assert.equal(state.writes.length, 0);
});
test("one guided activation and rollback restore only three fields, repeat is blocked", async t => {
  const { state, backup, options } = await fixture(t);
  const result = await execute("run", config, backup, { ...options, wait: async ms => {
    assert.equal(ms, 120000);
    assert.equal(state.number.voice_url, config.publicUrl + "/direct-test-inbound");
    assert.equal(state.number.status_callback, null);
    assert.equal(state.number.voice_fallback_url, null);
  } });
  assert.deepEqual(result, { restored: true, correlationVerified: false });
  assert.deepEqual(state.number, number);
  assert.equal(state.writes.length, 2);
  await assert.rejects(execute("run", config, backup, options), /EEXIST/);
  assert.equal(state.writes.length, 2);
});
test("lost activation response and interruption both restore in finally", async t => {
  const { state, backup, options } = await fixture(t);
  state.failActivation = true;
  await assert.rejects(execute("run", config, backup, options), /original routing verified/);
  assert.deepEqual(state.number, number);
  assert.equal(state.writes.length, 2);
  const second = (await run("prepare", config, options)).backup;
  state.failActivation = false;
  await assert.rejects(execute("run", config, second, { ...options, wait: async () => { throw Error("interrupt"); } }), /original routing verified/);
  assert.deepEqual(state.number, number);
});
test("emergency restoration does not require ElevenLabs access or reachable tunnel", async t => {
  const { state, backup, options } = await fixture(t);
  state.number.voice_url = config.publicUrl + "/direct-test-inbound";
  state.number.status_callback = null;
  state.failProbe = true;
  const result = await execute("restore", { ...config, apiKey: undefined }, backup, options);
  assert.deepEqual(result, { restored: true });
  assert.deepEqual(state.number, number);
  assert.equal(state.writes.length, 1);
  await execute("restore", config, backup, options);
  assert.equal(state.writes.length, 1);
});
test("manual drift is not overwritten during emergency restoration", async t => {
  const { state, backup, options } = await fixture(t);
  state.number.voice_url = "https://unrelated.example";
  await assert.rejects(execute("restore", config, backup, options), /Unexpected routing drift/);
  assert.equal(state.writes.length, 0);
});
