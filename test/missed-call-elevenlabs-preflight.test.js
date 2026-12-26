"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { run, loadBackup } = require("../scripts/elevenlabs/direct-preflight.cjs");
const { readSnapshot } = require("../scripts/elevenlabs/inspect.cjs");

const accountSid = "AC" + "a".repeat(32), numberSid = "PN" + "b".repeat(32);
const agentId = "agent_testagent00001", ingressNumber = "+12025550101";
const config = { accountSid, ingressNumber, agentId, authToken: "test_private_token", apiKey: "test_private_key" };
const studio = "https://webhooks.twilio.com/v1/Accounts/" + accountSid + "/Flows/FW" + "c".repeat(32);
const number = { sid: numberSid, account_sid: accountSid, phone_number: ingressNumber, capabilities: { voice: true },
  voice_url: studio, voice_method: "POST", voice_fallback_url: studio, voice_fallback_method: "POST",
  status_callback: studio, status_callback_method: "POST", voice_application_sid: "", trunk_sid: null,
  voice_receive_mode: "voice", voice_caller_id_lookup: false };
const agent = { agent_id: agentId, name: "secret_agent_name", conversation_config: {
  asr: { user_input_audio_format: "ulaw_8000" }, tts: { agent_output_audio_format: "ulaw_8000" },
  agent: { prompt: "secret_prompt" } }, platform_settings: { workspace_overrides: { webhooks: {
    post_call_webhook_id: "wh_private_test", events: ["transcript"] } } }, version_id: "agtvrsn_test01" };
function local(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "eden-direct-preflight-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}
function mock({ currentNumber = number, currentAgent = agent, list = [number], next = null, requests = [] } = {}) {
  return async (url, options) => {
    requests.push(url);
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "error");
    assert.ok(options.signal);
    const u = new URL(url);
    if (u.origin === "https://api.twilio.com") {
      assert.equal(options.headers.Authorization, "Basic " + Buffer.from(accountSid + ":" + config.authToken).toString("base64"));
      const base = "/2010-04-01/Accounts/" + accountSid + "/IncomingPhoneNumbers";
      if (u.pathname === base + ".json") {
        assert.equal(u.searchParams.get("PhoneNumber"), ingressNumber);
        return Response.json({ incoming_phone_numbers: list, next_page_uri: next });
      }
      assert.equal(u.pathname, base + "/" + numberSid + ".json");
      return Response.json(currentNumber);
    }
    assert.equal(url, "https://api.elevenlabs.io/v1/convai/agents/" + agentId);
    assert.equal(options.headers["xi-api-key"], config.apiKey);
    return Response.json(currentAgent);
  };
}
test("prepare discovers exact number using GET only and creates private baseline plus agent snapshot", async t => {
  const home = local(t), requests = [];
  const result = await run("prepare", config, { home, fetchImpl: mock({ requests }) });
  assert.equal(requests.length, 3);
  assert.equal(result.technicalPreflightPassed, true);
  assert.equal(result.liveTestAuthorized, false);
  assert.equal(result.registrationPermissionVerified, false);
  assert.equal(result.explicitPostCallWebhook, true);
  assert.equal(result.dashboardWebhookReviewRequired, true);
  const file = path.join(home, ".eden-direct-test-backups", result.backup);
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const backup = loadBackup(result.backup, home);
  assert.equal(backup.routing.voice_url, studio);
  assert.equal(backup.routing.voice_fallback_url, studio);
  assert.equal(backup.numberSid, numberSid);
  assert.deepEqual(readSnapshot(backup.agentSnapshot, home).agent, agent);
  const serialized = JSON.stringify(result);
  for (const value of [config.authToken, config.apiKey, ingressNumber, studio, "secret_prompt", "secret_agent_name", "wh_private_test"]) {
    assert.ok(!serialized.includes(value));
    assert.ok(!fs.readFileSync(file, "utf8").includes(config.authToken));
  }
});
test("supplied PN SID bypasses list but exact account and number still required", async t => {
  const home = local(t), requests = [];
  await run("prepare", { ...config, numberSid }, { home, fetchImpl: mock({ requests }) });
  assert.equal(requests.length, 2);
  await assert.rejects(run("prepare", { ...config, numberSid }, { home,
    fetchImpl: mock({ currentNumber: { ...number, phone_number: "+12025550109" } }) }), /identity mismatch/);
});
test("ambiguous list, wrong account or page continuation never create backup", async t => {
  const home = local(t);
  for (const opts of [{ list: [] }, { list: [number, number] }, { list: [{ ...number, account_sid: "AC" + "d".repeat(32) }] },
    { next: "/next" }, { currentNumber: { ...number, sid: "PN" + "d".repeat(32) } }]) {
    await assert.rejects(run("prepare", config, { home, fetchImpl: mock(opts) }));
  }
  assert.deepEqual(fs.readdirSync(home), []);
});
test("bad routing, stale tunnel, missing voice capability and incompatible audio block readiness", async t => {
  const home = local(t);
  for (const opts of [{ currentNumber: { ...number, voice_url: "https://old.trycloudflare.com/forward" } },
    { currentNumber: { ...number, voice_application_sid: "AP" + "d".repeat(32) } },
    { currentNumber: { ...number, trunk_sid: "TK" + "d".repeat(32) } },
    { currentNumber: { ...number, status_callback: "" } },
    { currentNumber: { ...number, capabilities: { voice: false } } },
    { currentAgent: { ...agent, conversation_config: { asr: { user_input_audio_format: "pcm_16000" } } } }]) {
    const result = await run("prepare", config, { home, fetchImpl: mock(opts) });
    assert.equal(result.technicalPreflightPassed, false);
    assert.equal(result.liveTestAuthorized, false);
  }
});
test("verification reads original scope and reports only changed field names, not values", async t => {
  const home = local(t), { backup } = await run("prepare", config, { home, fetchImpl: mock() });
  const same = await run("verify", config, { home, backupName: backup, fetchImpl: mock({
    currentAgent: { ...agent, version_id: "agtvrsn_other" }
  }) });
  assert.equal(same.capturedConfigurationMatches, true);
  const changed = await run("verify", config, { home, backupName: backup, fetchImpl: mock({
    currentNumber: { ...number, voice_url: "https://new.example/inbound", status_callback: "" },
    currentAgent: { ...agent, platform_settings: { workspace_overrides: { webhooks: { post_call_webhook_id: "wh_new" } } } }
  }) });
  assert.deepEqual(changed.changedRoutingFields, ["voice_url", "status_callback"]);
  assert.deepEqual(changed.changedAgentSections, ["platform_settings"]);
  assert.equal(changed.capturedConfigurationMatches, false);
  assert.ok(!JSON.stringify(changed).includes("https://new.example"));
});
test("backup mismatch and invalid input blocked without a provider request", async t => {
  const home = local(t), { backup } = await run("prepare", config, { home, fetchImpl: mock() });
  const fetchImpl = async () => assert.fail("unexpected network");
  await assert.rejects(run("verify", { ...config, ingressNumber: "+12025550109" }, { home, backupName: backup, fetchImpl }), /scope mismatch/);
  await assert.rejects(run("verify", config, { home, backupName: "../secret", fetchImpl }), /filename/);
  await assert.rejects(run("prepare", { ...config, authToken: "" }, { home, fetchImpl }), /Invalid preflight/);
  await assert.rejects(run("restore", config, { home, fetchImpl }), /Use prepare or verify/);
});
test("public, linked and symlinked backup files refused", async t => {
  const home = local(t), { backup } = await run("prepare", config, { home, fetchImpl: mock() });
  const dir = path.join(home, ".eden-direct-test-backups"), file = path.join(dir, backup);
  fs.chmodSync(file, 0o644);
  assert.throws(() => loadBackup(backup, home), /not private/);
  fs.chmodSync(file, 0o600);
  const symlink = "direct-" + "f".repeat(36) + ".json";
  fs.symlinkSync(file, path.join(dir, symlink));
  assert.throws(() => loadBackup(symlink, home));
  fs.linkSync(file, path.join(dir, "copy.json"));
  assert.throws(() => loadBackup(backup, home), /not private/);
});
test("invalid HTTP responses fail closed before backup", async t => {
  const home = local(t);
  for (const status of [401, 403, 500]) await assert.rejects(run("prepare", config, {
    home, fetchImpl: async () => new Response("private provider details", { status })
  }), new RegExp("Twilio HTTP " + status));
  await assert.rejects(run("prepare", config, { home, fetchImpl: async () => new Response("x".repeat(1048577)) }), /oversized/);
  assert.deepEqual(fs.readdirSync(home), []);
});
