"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { run, getResource, writeSnapshot, readSnapshot, compareSnapshots } = require("../scripts/elevenlabs/inspect.cjs");

const agentId = "agent_testagent00001";
const otherAgent = "agent_testagent00002";
const conversationId = "conv_testconversation01";
const secret = "SYNTHETIC_PRIVATE_VALUE";
const agent = { agent_id: agentId, version_id: "agtvrsn_test01", branch_id: "agtbranch_test01",
  name: secret, conversation_config: { agent: { prompt: secret } }, platform_settings: { token: secret } };
const conversation = {
  conversation_id: conversationId, agent_id: agentId, status: "done",
  transcript: [{ message: secret }], metadata: { phone_call: { type: "twilio", direction: "inbound",
    call_sid: "CA" + "a".repeat(32), stream_sid: "MZ" + "b".repeat(32),
    agent_number: "+12025550101", external_number: "+12025550102" } }
};
const mock = data => ({ key: "fake_test_key", fetchImpl: async () => Response.json(data) });
function local(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "eden-toolkit-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}
const envelope = data => ({ schemaVersion: 1, capturedAt: "2025-01-01T00:00:00.000Z", agent: data });

test("agent GET uses fixed origin and refuses redirection; summary excludes values", async () => {
  const output = await run(["agent", agentId], {
    key: "fake_test_key", fetchImpl: async (url, options) => {
      assert.equal(url, "https://api.elevenlabs.io/v1/convai/agents/" + agentId);
      assert.equal(options.method, "GET");
      assert.equal(options.redirect, "error");
      assert.equal(options.headers["xi-api-key"], "fake_test_key");
      assert.ok(options.signal);
      return Response.json(agent);
    }
  });
  assert.equal(output.agentId, agentId);
  assert.ok(output.sectionsPresent.includes("conversation_config"));
  assert.ok(!JSON.stringify(output).includes(secret));
  assert.ok(!JSON.stringify(output).includes("fake_test_key"));
});
test("invalid resource, injection, missing key and unsupported commands never request", async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return Response.json(agent); };
  await assert.rejects(getResource("agents", "../../secret", { key: "x", fetchImpl }), /Invalid resource/);
  await assert.rejects(getResource("unknown", agentId, { key: "x", fetchImpl }), /Unsupported/);
  await assert.rejects(getResource("agents", agentId, { key: "", fetchImpl }), /API_KEY/);
  await assert.rejects(run(["patch", agentId], { key: "x", fetchImpl }), /Usage/);
  assert.equal(calls, 0);
});
test("HTTP errors, network errors and malformed responses fail without provider text", async () => {
  const opt = { key: "fake" };
  await assert.rejects(getResource("agents", agentId, { ...opt, fetchImpl: async () => new Response(secret, { status: 401 }) }), /^Error: ElevenLabs HTTP 401$/);
  await assert.rejects(getResource("agents", agentId, { ...opt, fetchImpl: async () => { throw Error(secret); } }), /request failed or timed out/);
  await assert.rejects(getResource("agents", agentId, { ...opt, fetchImpl: async () => new Response(secret) }), /Invalid ElevenLabs JSON/);
  await assert.rejects(getResource("agents", agentId, mock({ ...agent, agent_id: otherAgent })), /identity mismatch/);
  await assert.rejects(getResource("agents", agentId, mock({ agent_id: agentId })), /configuration missing/);
});
test("oversized response fails closed", async () => {
  await assert.rejects(getResource("agents", agentId, { key: "fake", fetchImpl: async () =>
    new Response(new Uint8Array(16 * 1024 * 1024 + 1)) }), /too large/);
});
test("conversation GET requires matching agent and exports no patient fields", async () => {
  const output = await run(["conversation", conversationId, agentId], mock(conversation));
  assert.equal(output.identityValid, true);
  assert.equal(output.callSid, conversation.metadata.phone_call.call_sid);
  assert.equal(output.streamSid, conversation.metadata.phone_call.stream_sid);
  assert.ok(!JSON.stringify(output).includes(secret));
  assert.ok(!JSON.stringify(output).includes("+1202555"));
  await assert.rejects(run(["conversation", conversationId, otherAgent], mock(conversation)), /agent mismatch/);
  await assert.rejects(run(["conversation", conversationId, agentId], mock({ ...conversation, conversation_id: "conv_another00001" })), /identity mismatch/);
});
test("missing or contradictory inbound identity cannot supply a call SID", async () => {
  for (const info of [
    { ...conversation, metadata: {} },
    { ...conversation, conversation_initiation_client_data: { dynamic_variables: { system__caller_id: "+12025550103" } } }
  ]) {
    const result = await run(["conversation", conversationId, agentId], mock(info));
    assert.equal(result.identityValid, false);
    assert.equal(result.callSid, null);
    assert.equal(result.streamSid, null);
  }
});
test("snapshot is private, complete, unique and not printed", async t => {
  const home = local(t);
  const a = await run(["snapshot", agentId], { ...mock(agent), home });
  const b = await run(["snapshot", agentId], { ...mock(agent), home });
  assert.notEqual(a.snapshot, b.snapshot);
  assert.equal(fs.statSync(a.directory).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(a.directory, a.snapshot)).mode & 0o777, 0o600);
  assert.deepEqual(readSnapshot(a.snapshot, home).agent, agent);
  assert.ok(!JSON.stringify(a).includes(secret));
  assert.equal((await run(["compare", a.snapshot, b.snapshot], { home })).identical, true);
});
test("comparison detects changed and removed sections with no raw values", () => {
  const result = compareSnapshots(envelope(agent), envelope({
    agent_id: agentId, version_id: "agtvrsn_test02", branch_id: agent.branch_id,
    conversation_config: { agent: { prompt: "different" } }, name: agent.name, [secret]: "private"
  }));
  assert.deepEqual(result.changedSections, ["conversation_config", "platform_settings", "version_id"]);
  assert.equal(result.otherChangedSectionCount, 1);
  assert.equal(result.identical, false);
  assert.ok(!JSON.stringify(result).includes(secret));
  assert.throws(() => compareSnapshots(envelope(agent), envelope({ ...agent, agent_id: otherAgent })), /different agents/);
});
test("comparison ignores JSON object key order but not array order", () => {
  const before = envelope({ ...agent, conversation_config: { a: 1, b: [1, 2] } });
  const after = envelope({ ...agent, conversation_config: { b: [1, 2], a: 1 } });
  assert.equal(compareSnapshots(before, after).identical, true);
  after.agent.conversation_config.b.reverse();
  assert.deepEqual(compareSnapshots(before, after).changedSections, ["conversation_config"]);
});
test("snapshot path traversal, symlink, public permissions and hard links rejected", t => {
  const home = local(t);
  const file = writeSnapshot(agent, home);
  const original = path.join(file.directory, file.snapshot);
  assert.throws(() => readSnapshot("../secret", home), /filename/);
  const link = "snapshot-" + "f".repeat(36) + ".json";
  fs.symlinkSync(original, path.join(file.directory, link));
  assert.throws(() => readSnapshot(link, home));
  fs.chmodSync(original, 0o644);
  assert.throws(() => readSnapshot(file.snapshot, home), /not private/);
  fs.chmodSync(original, 0o600);
  fs.linkSync(original, path.join(file.directory, "copy.json"));
  assert.throws(() => readSnapshot(file.snapshot, home), /not private/);
});
test("public, symlinked and Git snapshot directories rejected", t => {
  const home = local(t);
  const dir = path.join(home, ".eden-elevenlabs-snapshots");
  fs.mkdirSync(dir, { mode: 0o755 });
  // mkdir is subject to the caller's umask; explicitly make this fixture public.
  fs.chmodSync(dir, 0o755);
  assert.throws(() => writeSnapshot(agent, home), /not private/);
  fs.rmdirSync(dir);
  fs.symlinkSync(home, dir);
  assert.throws(() => writeSnapshot(agent, home), /not private/);
  fs.unlinkSync(dir);
  fs.mkdirSync(path.join(home, ".git"));
  assert.throws(() => writeSnapshot(agent, home), /Git worktree/);
});
