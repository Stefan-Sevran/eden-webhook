"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const { AGENT_ID } = require("../../voice-routing");
const { extractElevenLabsTwilioIdentity } = require("../../missed-call-elevenlabs-identity");

const ORIGIN = "https://api.elevenlabs.io";
const CONVERSATION_ID = /^conv_[a-zA-Z0-9_-]{8,115}$/;
const SNAPSHOT_ID = /^snapshot-[0-9a-f-]{36}\.json$/;
const MAX_BYTES = 16 * 1024 * 1024;
const SECTIONS = [
  "name", "conversation_config", "platform_settings", "workflow", "procedures",
  "phone_numbers", "whatsapp_accounts", "resources", "tags", "metadata",
  "access_info", "access_permissions", "trust_context", "default_hold_audio_url",
  "use_case_category", "branch_id", "main_branch_id", "version_id"
];
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const matches = (value, pattern) => typeof value === "string" && pattern.test(value);
const safeId = value => matches(value, /^[a-zA-Z0-9_-]{4,128}$/) ? value : null;

function requireId(value, pattern) {
  if (!matches(value, pattern)) throw new Error("Invalid resource ID");
  return value;
}

// Only two fixed GET routes; response bodies and provider error details are never logged.
async function getResource(kind, id, { key = process.env.ELEVENLABS_API_KEY,
  fetchImpl = globalThis.fetch, timeoutMs = 20000 } = {}) {
  if (kind !== "agents" && kind !== "conversations") throw new Error("Unsupported resource");
  requireId(id, kind === "agents" ? AGENT_ID : CONVERSATION_ID);
  if (typeof key !== "string" || !key.trim() || /[\r\n]/.test(key)) {
    throw new Error("ELEVENLABS_API_KEY must be loaded");
  }
  let response;
  try {
    response = await fetchImpl(ORIGIN + "/v1/convai/" + kind + "/" + id, {
      method: "GET", headers: { "xi-api-key": key, accept: "application/json" },
      redirect: "error", signal: AbortSignal.timeout(timeoutMs)
    });
  } catch {
    throw new Error("ElevenLabs request failed or timed out");
  }
  if (response.status !== 200) {
    try { await response.body?.cancel(); } catch {}
    throw new Error("ElevenLabs HTTP " + response.status);
  }
  const chunks = [];
  let bytes = 0;
  try {
    for await (const chunk of response.body) {
      bytes += chunk.byteLength;
      if (bytes > MAX_BYTES) throw new Error("size");
      chunks.push(Buffer.from(chunk));
    }
  } catch {
    throw new Error("ElevenLabs response incomplete or too large");
  }
  let data;
  try { data = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new Error("Invalid ElevenLabs JSON response"); }
  if (!isObject(data) || data[kind === "agents" ? "agent_id" : "conversation_id"] !== id) {
    throw new Error("ElevenLabs resource identity mismatch");
  }
  if (kind === "agents" && !isObject(data.conversation_config)) {
    throw new Error("Agent configuration missing");
  }
  return data;
}

function agentSummary(data) {
  return {
    agentId: data.agent_id, branchId: safeId(data.branch_id),
    versionId: safeId(data.version_id),
    sectionsPresent: SECTIONS.filter(key => Object.hasOwn(data, key)),
    otherSectionCount: Object.keys(data).filter(key => key !== "agent_id" && !SECTIONS.includes(key)).length
  };
}

function conversationSummary(data, expectedAgent) {
  requireId(expectedAgent, AGENT_ID);
  if (data.agent_id !== expectedAgent) throw new Error("Conversation agent mismatch");
  const identity = extractElevenLabsTwilioIdentity(data);
  return {
    source: "elevenlabs_conversation_get",
    agentId: expectedAgent, conversationId: data.conversation_id,
    status: ["initiated", "in-progress", "processing", "done", "failed"].includes(data.status) ? data.status : null,
    identityValid: Boolean(identity),
    callSid: identity?.callSid ?? null, streamSid: identity?.streamSid ?? null
  };
}

// A fixed directory outside the normal Eden checkout. Reject symlinks, git
// worktrees, other owners and group/world-accessible snapshot storage.
function privateDirectory(home = os.homedir()) {
  const realHome = fs.realpathSync(home);
  for (let p = realHome;; p = path.dirname(p)) {
    if (fs.existsSync(path.join(p, ".git"))) throw new Error("Snapshot home is inside a Git worktree");
    if (path.dirname(p) === p) break;
  }
  const dir = path.join(realHome, ".eden-elevenlabs-snapshots");
  try { fs.mkdirSync(dir, { mode: 0o700 }); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) ||
      (typeof process.getuid === "function" && stat.uid !== process.getuid()) ||
      fs.existsSync(path.join(dir, ".git"))) throw new Error("Snapshot directory is not private");
  return dir;
}

function validateSnapshot(snapshot) {
  if (!isObject(snapshot) || snapshot.schemaVersion !== 1 ||
      typeof snapshot.capturedAt !== "string" || !Number.isFinite(Date.parse(snapshot.capturedAt)) ||
      !isObject(snapshot.agent) || !matches(snapshot.agent.agent_id, AGENT_ID) ||
      !isObject(snapshot.agent.conversation_config)) throw new Error("Invalid snapshot");
  return snapshot;
}

function writeSnapshot(data, home) {
  const dir = privateDirectory(home);
  const snapshot = validateSnapshot({ schemaVersion: 1, capturedAt: new Date().toISOString(), agent: data });
  const json = JSON.stringify(snapshot);
  if (Buffer.byteLength(json) > MAX_BYTES) throw new Error("Snapshot too large");
  const name = "snapshot-" + randomUUID() + ".json";
  const file = path.join(dir, name);
  const fd = fs.openSync(file, "wx", 0o600);
  try { fs.writeFileSync(fd, json + "\n"); fs.fsyncSync(fd); }
  catch (error) { try { fs.unlinkSync(file); } catch {} throw error; }
  finally { fs.closeSync(fd); }
  return { snapshot: name, directory: dir, ...agentSummary(data) };
}

function readSnapshot(name, home) {
  if (!matches(name, SNAPSHOT_ID)) throw new Error("Use a snapshot filename, not a path");
  const file = path.join(privateDirectory(home), name);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) || stat.size > MAX_BYTES + 1 ||
        (typeof process.getuid === "function" && stat.uid !== process.getuid())) {
      throw new Error("Snapshot file is not private or is too large");
    }
    // Bound the read even if another process appends to the file.
    const buf = Buffer.alloc(stat.size + 1);
    let count = 0;
    while (count < buf.length) {
      const n = fs.readSync(fd, buf, count, buf.length - count, null);
      if (!n) break;
      count += n;
    }
    if (count !== stat.size) throw new Error("Snapshot changed during read");
    let parsed;
    try { parsed = JSON.parse(buf.subarray(0, count).toString("utf8")); }
    catch { throw new Error("Invalid snapshot JSON"); }
    return validateSnapshot(parsed);
  } finally { fs.closeSync(fd); }
}

function compareSnapshots(before, after) {
  const a = validateSnapshot(before).agent, b = validateSnapshot(after).agent;
  if (a.agent_id !== b.agent_id) throw new Error("Cannot compare different agents");
  const changed = key => Object.hasOwn(a, key) !== Object.hasOwn(b, key) || !isDeepStrictEqual(a[key], b[key]);
  const knownChanges = SECTIONS.filter(changed);
  const otherChanges = [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .filter(key => key !== "agent_id" && !SECTIONS.includes(key) && changed(key)).length;
  return {
    agentId: a.agent_id,
    beforeVersionId: safeId(a.version_id), afterVersionId: safeId(b.version_id),
    beforeBranchId: safeId(a.branch_id), afterBranchId: safeId(b.branch_id),
    changedSections: knownChanges, otherChangedSectionCount: otherChanges,
    identical: knownChanges.length === 0 && otherChanges === 0
  };
}

const USAGE = "Usage: inspect.cjs agent AGENT_ID | snapshot AGENT_ID | compare BEFORE_FILENAME AFTER_FILENAME | conversation CONVERSATION_ID EXPECTED_AGENT_ID";
async function run(args, options = {}) {
  const [command, first, second] = args;
  if (command === "agent" && args.length === 2) return agentSummary(await getResource("agents", first, options));
  if (command === "snapshot" && args.length === 2) return writeSnapshot(await getResource("agents", first, options), options.home);
  if (command === "compare" && args.length === 3) return compareSnapshots(readSnapshot(first, options.home), readSnapshot(second, options.home));
  if (command === "conversation" && args.length === 3) {
    requireId(second, AGENT_ID);
    return conversationSummary(await getResource("conversations", first, options), second);
  }
  throw new Error(USAGE);
}

if (require.main === module) {
  run(process.argv.slice(2)).then(result => console.log(JSON.stringify(result, null, 2))).catch(error => {
    // Unexpected filesystem/runtime errors can contain paths or raw input.
    console.error(error.code ? "Local toolkit operation failed (" + error.code + ")" : error.message);
    process.exitCode = 1;
  });
}
module.exports = { run, getResource, agentSummary, conversationSummary, writeSnapshot, readSnapshot, compareSnapshots };
