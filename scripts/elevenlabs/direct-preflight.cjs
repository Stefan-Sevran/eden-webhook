"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const { E164, AGENT_ID } = require("../../voice-routing");
const { getResource, writeSnapshot, readSnapshot } = require("./inspect.cjs");

const ACCOUNT = /^AC[0-9a-f]{32}$/;
const PHONE_SID = /^PN[0-9a-f]{32}$/i;
const BACKUP = /^direct-[0-9a-f-]{36}\.json$/;
const FIELDS = ["voice_url", "voice_method", "voice_fallback_url", "voice_fallback_method",
  "status_callback", "status_callback_method", "voice_application_sid", "trunk_sid",
  "voice_receive_mode", "voice_caller_id_lookup"];
const MAX_BYTES = 1024 * 1024;
const matches = (v, re) => typeof v === "string" && re.test(v);
const record = v => v && typeof v === "object" && !Array.isArray(v);

function validateConfig(config) {
  if (!matches(config.accountSid, ACCOUNT) || !matches(config.ingressNumber, E164) ||
      !matches(config.agentId, AGENT_ID) || typeof config.authToken !== "string" || !config.authToken.trim() ||
      typeof config.apiKey !== "string" || !config.apiKey.trim() || /[\r\n]/.test(config.authToken + config.apiKey) ||
      (config.numberSid !== undefined && !matches(config.numberSid, PHONE_SID))) throw Error("Invalid preflight configuration");
}

async function twilioGet(config, suffix, fetchImpl) {
  // suffix is constructed only from a validated SID or encoded E.164 filter.
  let response;
  try {
    response = await fetchImpl("https://api.twilio.com/2010-04-01/Accounts/" + config.accountSid + "/IncomingPhoneNumbers" + suffix, {
      method: "GET", redirect: "error", signal: AbortSignal.timeout(15000),
      headers: { Authorization: "Basic " + Buffer.from(config.accountSid + ":" + config.authToken).toString("base64"),
        Accept: "application/json" }
    });
  } catch { throw Error("Twilio read failed or timed out"); }
  if (response.status !== 200) {
    try { await response.body?.cancel(); } catch {}
    throw Error("Twilio HTTP " + response.status);
  }
  try {
    let size = 0;
    const chunks = [];
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > MAX_BYTES) throw Error("size");
      chunks.push(Buffer.from(chunk));
    }
    const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!record(data)) throw Error("shape");
    return data;
  } catch { throw Error("Invalid or oversized Twilio response"); }
}
async function getNumber(config, fetchImpl, exactSid = config.numberSid) {
  if (!exactSid) {
    const result = await twilioGet(config, ".json?" + new URLSearchParams({ PhoneNumber: config.ingressNumber, PageSize: "20" }), fetchImpl);
    const list = result.incoming_phone_numbers;
    if (!Array.isArray(list) || list.length !== 1 || result.next_page_uri ||
        list[0]?.phone_number !== config.ingressNumber || list[0]?.account_sid !== config.accountSid ||
        !matches(list[0]?.sid, PHONE_SID)) throw Error("Exact test number lookup not unique");
    exactSid = list[0].sid;
  }
  if (!matches(exactSid, PHONE_SID)) throw Error("Invalid number SID");
  const number = await twilioGet(config, "/" + exactSid + ".json", fetchImpl);
  if (number.sid !== exactSid || number.account_sid !== config.accountSid || number.phone_number !== config.ingressNumber) {
    throw Error("Test number identity mismatch");
  }
  return number;
}

function routing(number) {
  const result = Object.fromEntries(FIELDS.map(key => [key, number[key] ?? null]));
  if (FIELDS.some(key => key !== "voice_caller_id_lookup" && result[key] !== null && typeof result[key] !== "string") ||
      typeof result.voice_caller_id_lookup !== "boolean" ||
      !["voice","fax"].includes(result.voice_receive_mode) || !["POST","GET"].includes(result.voice_method) ||
      !["POST","GET"].includes(result.voice_fallback_method) || !["POST","GET"].includes(result.status_callback_method)) {
    throw Error("Incomplete or invalid routing fields");
  }
  return result;
}

function studioBaseline(route, accountSid) {
  const studio = new RegExp("^https://webhooks\\.twilio\\.com/v1/Accounts/" + accountSid + "/Flows/FW[0-9a-f]{32}$", "i");
  return matches(route.voice_url, studio) && route.voice_fallback_url === route.voice_url && route.status_callback === route.voice_url &&
    route.voice_method === "POST" && route.voice_fallback_method === "POST" && route.status_callback_method === "POST" &&
    (route.voice_application_sid === null || route.voice_application_sid === "") &&
    (route.trunk_sid === null || route.trunk_sid === "") &&
    route.voice_receive_mode === "voice" && route.voice_caller_id_lookup === false;
}

function agentChecks(agent) {
  const input = agent.conversation_config?.asr?.user_input_audio_format;
  const output = agent.conversation_config?.tts?.agent_output_audio_format;
  const safe = value => matches(value, /^(?:pcm|ulaw|alaw|opus|mp3)_[0-9]{4,6}$/) ? value : null;
  const webhook = agent.platform_settings?.workspace_overrides?.webhooks;
  return {
    inputAudioFormat: safe(input), outputAudioFormat: safe(output),
    audioCompatible: input === "ulaw_8000" && output === "ulaw_8000",
    explicitPostCallWebhook: matches(webhook?.post_call_webhook_id, /^[^\s\x00-\x1f\x7f]{1,256}$/),
    transcriptEventConfigured: Array.isArray(webhook?.events) ? webhook.events.includes("transcript") : null,
    // An inherited workspace webhook or unset events needs dashboard review.
    dashboardWebhookReviewRequired: true
  };
}

function directory(home = os.homedir()) {
  const location = fs.realpathSync(home);
  for (let p = location;; p = path.dirname(p)) {
    if (fs.existsSync(path.join(p, ".git"))) throw Error("Backup home is inside a Git worktree");
    if (path.dirname(p) === p) break;
  }
  const dir = path.join(location, ".eden-direct-test-backups");
  try { fs.mkdirSync(dir, { mode: 0o700 }); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) ||
      (typeof process.getuid === "function" && stat.uid !== process.getuid()) ||
      fs.existsSync(path.join(dir, ".git"))) throw Error("Backup directory is not private");
  return dir;
}

function saveBackup(data, home) {
  const dir = directory(home), name = "direct-" + randomUUID() + ".json";
  const file = path.join(dir, name);
  const fd = fs.openSync(file, "wx", 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(data) + "\n"); fs.fsyncSync(fd); }
  catch (error) { try { fs.unlinkSync(file); } catch {} throw error; }
  finally { fs.closeSync(fd); }
  return name;
}
function loadBackup(name, home) {
  if (!matches(name, BACKUP)) throw Error("Use a direct backup filename only");
  const fd = fs.openSync(path.join(directory(home), name), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) || stat.size > MAX_BYTES ||
        (typeof process.getuid === "function" && stat.uid !== process.getuid())) throw Error("Backup file is not private");
    const buffer = Buffer.alloc(stat.size + 1);
    let count = 0;
    while (count < buffer.length) {
      const n = fs.readSync(fd, buffer, count, buffer.length - count, null);
      if (!n) break;
      count += n;
    }
    if (count !== stat.size) throw Error("Backup changed while reading");
    let data;
    try { data = JSON.parse(buffer.subarray(0, count).toString("utf8")); } catch { throw Error("Invalid backup JSON"); }
    if (!record(data) || data.schemaVersion !== 1 || !matches(data.accountSid, ACCOUNT) ||
        !matches(data.numberSid, PHONE_SID) || !matches(data.ingressNumber, E164) || !matches(data.agentId, AGENT_ID) ||
        !record(data.routing) || !FIELDS.every(key => Object.hasOwn(data.routing, key))) throw Error("Invalid backup");
    routing(data.routing);
    return data;
  } finally { fs.closeSync(fd); }
}
async function run(command, config, { fetchImpl = globalThis.fetch, home, backupName } = {}) {
  if (!["prepare", "verify"].includes(command)) throw Error("Use prepare or verify BACKUP_FILENAME");
  validateConfig(config);
  const existing = command === "verify" ? loadBackup(backupName, home) : null;
  if (existing && (existing.accountSid !== config.accountSid || existing.ingressNumber !== config.ingressNumber ||
      existing.agentId !== config.agentId || (config.numberSid && existing.numberSid !== config.numberSid))) throw Error("Backup scope mismatch");
  const originalAgent = existing ? readSnapshot(existing.agentSnapshot, home).agent : null;
  if (originalAgent && originalAgent.agent_id !== config.agentId) throw Error("Agent snapshot scope mismatch");
  const number = await getNumber(config, fetchImpl, existing?.numberSid);
  const route = routing(number);
  const agent = await getResource("agents", config.agentId, { key: config.apiKey, fetchImpl });
  const checks = agentChecks(agent);
  if (existing) {
    const changedRoutingFields = FIELDS.filter(key => !isDeepStrictEqual(existing.routing[key], route[key]));
    const changedAgentSections = ["conversation_config", "platform_settings", "workflow", "procedures", "phone_numbers", "name"]
      .filter(key => !isDeepStrictEqual(originalAgent[key], agent[key]));
    return { mode: "verify", changedRoutingFields, changedAgentSections,
      capturedConfigurationMatches: changedRoutingFields.length === 0 && changedAgentSections.length === 0,
      ...checks, liveTestAuthorized: false };
  }
  const snapshot = writeSnapshot(agent, home);
  const backup = saveBackup({ schemaVersion: 1, capturedAt: new Date().toISOString(), accountSid: config.accountSid,
    numberSid: number.sid, ingressNumber: config.ingressNumber, agentId: config.agentId, routing: route,
    agentSnapshot: snapshot.snapshot }, home);
  const studioRoutingMatchesExpected = studioBaseline(route, config.accountSid);
  const voiceCapable = number.capabilities?.voice === true;
  return { mode: "prepare", backup, agentSnapshot: snapshot.snapshot,
    numberIdentityVerified: true, voiceCapable, studioRoutingMatchesExpected, ...checks,
    technicalPreflightPassed: studioRoutingMatchesExpected && voiceCapable && checks.audioCompatible,
    registrationPermissionVerified: false, liveTestAuthorized: false };
}

if (require.main === module) {
  const [command, backupName] = process.argv.slice(2);
  const config = { accountSid: process.env.TWILIO_ACCOUNT_SID, authToken: process.env.TWILIO_AUTH_TOKEN,
    ingressNumber: process.env.EDEN_DIRECT_INGRESS, agentId: process.env.EDEN_DIRECT_AGENT_ID,
    apiKey: process.env.ELEVENLABS_API_KEY, numberSid: process.env.TWILIO_TEST_NUMBER_SID || undefined };
  run(command, config, { backupName }).then(result => {
    console.log(JSON.stringify(result, null, 2));
    if (result.mode === "prepare" ? !result.technicalPreflightPassed : !result.capturedConfigurationMatches) process.exitCode = 1;
  }).catch(() => {
    // Do not print provider bodies, paths, credentials or URLs.
    console.error("Preflight held: check local credentials, exact scope, provider access and private backup storage");
    process.exitCode = 1;
  });
}
module.exports = { run, getNumber, routing, studioBaseline, agentChecks, loadBackup };
