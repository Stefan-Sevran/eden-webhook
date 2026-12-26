"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { isDeepStrictEqual: same } = require("node:util");
const { createInterface } = require("node:readline/promises");
const { E164 } = require("../../voice-routing");
const { run: preflight, getNumber, routing, studioBaseline, loadBackup } = require("./direct-preflight.cjs");
const { readSnapshot } = require("./inspect.cjs");

const MUTABLE = { voice_url: "VoiceUrl", voice_fallback_url: "VoiceFallbackUrl", status_callback: "StatusCallback" };
const MAX_WINDOW_MS = 120000;
const matches = (v, re) => typeof v === "string" && re.test(v);

function originFor(value) {
  // This helper is for the temporary Cloudflare lab, not an arbitrary URL.
  if (!matches(value, /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/)) throw Error("Dedicated HTTPS quick tunnel required");
  return value;
}
function scopedBackup(config, name, home) {
  const b = loadBackup(name, home);
  if (b.accountSid !== config.accountSid || b.ingressNumber !== config.ingressNumber ||
      b.agentId !== config.agentId || (config.numberSid && b.numberSid !== config.numberSid) ||
      !matches(config.authToken, /^[^\r\n]+$/) || !studioBaseline(b.routing, b.accountSid))
    throw Error("Backup scope or Studio baseline mismatch");
  return b;
}
function targetFor(b, origin) {
  return { ...b.routing, voice_url: origin + "/direct-test-inbound", voice_fallback_url: "", status_callback: "" };
}
function normalize(route) {
  // Twilio may represent an unset callback as null or empty string.
  return { ...route, voice_fallback_url: route.voice_fallback_url ?? "", status_callback: route.status_callback ?? "" };
}
const equalRoute = (a, b) => same(normalize(a), normalize(b));
function safeToRestore(actual, original, target) {
  const a = normalize(actual), o = normalize(original), t = normalize(target);
  return Object.keys(o).every(k => same(a[k], o[k]) || (Object.hasOwn(MUTABLE, k) && same(a[k], t[k])));
}
async function setRoute(config, backup, desired, fetchImpl) {
  // Never write unrelated fields: application SID, trunk, SMS, CNAM and receive mode remain untouched.
  const body = new URLSearchParams(Object.entries(MUTABLE).map(([k, p]) => [p, desired[k] ?? ""]));
  let resp;
  try {
    resp = await fetchImpl("https://api.twilio.com/2010-04-01/Accounts/" + backup.accountSid +
      "/IncomingPhoneNumbers/" + backup.numberSid + ".json", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
      headers: { Authorization: "Basic " + Buffer.from(config.accountSid + ":" + config.authToken).toString("base64"),
        "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" }, body
    });
  } catch { throw Error("Twilio update outcome uncertain"); }
  try { await resp.body?.cancel(); } catch {}
  if (resp.status !== 200) throw Error("Twilio update not confirmed");
  // Never trust the mutation response as proof; refetch the exact number.
}
async function actualRoute(config, backup, fetchImpl) {
  const number = await getNumber(config, fetchImpl, backup.numberSid);
  return { route: routing(number), voiceCapable: number.capabilities?.voice === true };
}
async function probe(origin, fetchImpl) {
  const request = async (suffix, options, status, expectedText) => {
    const resp = await fetchImpl(origin + suffix, { ...options, redirect: "error", signal: AbortSignal.timeout(10000) });
    if (resp.status !== status) { try { await resp.body?.cancel(); } catch {} throw Error("Tunnel or authentication check failed"); }
    if (expectedText !== undefined) {
      // Read only a bounded, static health response.
      let result = "";
      for await (const chunk of resp.body) {
        result += Buffer.from(chunk).toString("utf8");
        if (result.length > 32) throw Error("Unexpected health response");
      }
      if (result !== expectedText) throw Error("Unexpected health response");
    } else { try { await resp.body?.cancel(); } catch {} }
  };
  await request("/health", { method: "GET" }, 200, "ready");
  await request("/direct-test-inbound", { method: "POST", headers: {"Content-Type":"application/x-www-form-urlencoded"}, body: "test=unsigned" }, 403);
  await request("/direct-test-post-call", { method: "POST", headers: {"Content-Type":"application/json"}, body: "{}" }, 403);
}
function emitReadiness(opts, message) { opts.emit?.(message); }
async function readiness(config, backup, backupName, origin, opts) {
  const { fetchImpl, home } = opts;
  emitReadiness(opts, "Checking captured provider configuration...");
  const result = await preflight("verify", config, { fetchImpl, home, backupName });
  if (!result.capturedConfigurationMatches || !result.audioCompatible) throw Error("Captured configuration or audio does not match");
  emitReadiness(opts, "Checking dedicated lab agent and webhook override...");
  const agent = readSnapshot(backup.agentSnapshot, home).agent;
  const webhook = agent.platform_settings?.workspace_overrides?.webhooks;
  if (agent.name !== "Eden Voice Lab" || !Array.isArray(agent.phone_numbers) || agent.phone_numbers.length !== 0 ||
      (agent.whatsapp_accounts != null && (!Array.isArray(agent.whatsapp_accounts) || agent.whatsapp_accounts.length !== 0)) ||
      !matches(webhook?.post_call_webhook_id, /^[^\s\x00-\x1f\x7f]{1,256}$/) ||
      !same(webhook.events, ["transcript"])) throw Error("Dedicated unattached lab agent or transcript webhook not verified");
  if (!matches(config.callerNumber, E164) || config.callerNumber === config.ingressNumber) throw Error("Exact test caller required");
  const { route, voiceCapable } = await actualRoute(config, backup, fetchImpl);
  if (!voiceCapable || !equalRoute(route, backup.routing)) throw Error("Original route or voice capability changed");
  emitReadiness(opts, "Checking dedicated tunnel...");
  await probe(origin, fetchImpl);
}
function claim(backupName, home = os.homedir()) {
  // loadBackup already validated the owner-only directory and filename.
  const file = path.join(fs.realpathSync(home), ".eden-direct-test-backups", backupName + ".attempt");
  const fd = fs.openSync(file, "wx", 0o600);
  try { fs.writeFileSync(fd, new Date().toISOString() + "\n"); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
}
async function restore(config, backup, target, fetchImpl, emit) {
  const first = await actualRoute(config, backup, fetchImpl);
  if (equalRoute(first.route, backup.routing)) {
    emit("Original voice configuration already verified.");
    return;
  }
  if (!safeToRestore(first.route, backup.routing, target)) throw Error("Unexpected routing drift; manual restoration required");
  await setRoute(config, backup, backup.routing, fetchImpl);
  const verified = await actualRoute(config, backup, fetchImpl);
  if (!equalRoute(verified.route, backup.routing)) throw Error("Original route not verified after restoration");
  emit("Original voice configuration restored and verified.");
}

async function execute(command, config, backupName, { fetchImpl = globalThis.fetch, home,
  confirm = async () => false, wait = async () => {}, emit = console.log, signal } = {}) {
  if (!["plan", "run", "restore"].includes(command)) throw Error("Use plan, run or restore BACKUP_FILENAME");
  const origin = originFor(config.publicUrl), b = scopedBackup(config, backupName, home), target = targetFor(b, origin);
  if (command === "restore") {
    // No agent API read or working tunnel required for emergency restoration.
    if (!await confirm("RESTORE " + b.ingressNumber)) return { cancelled: true };
    await restore(config, b, target, fetchImpl, emit);
    return { restored: true };
  }
  await readiness(config, b, backupName, origin, { fetchImpl, home, emit });
  emit("PASS — Original configuration, lab agent, tunnel and unsigned rejection verified.");
  if (command === "plan") {
    emit("No settings changed. Manual webhook and registration-permission review still required.");
    return { ready: true, liveTestAuthorized: false };
  }
  emit("Confirm the isolated webhook, API key registration permission and the one authorized caller.");
  if (!await confirm("ACTIVATE " + b.ingressNumber) || signal?.aborted) return { cancelled: true };
  // Recheck after the human confirmation, immediately before the write.
  await readiness(config, b, backupName, origin, { fetchImpl, home, emit });
  if (signal?.aborted) return { cancelled: true };
  claim(backupName, home);
  // The attempt marker prevents using this backup for a second activation.
  let activationError;
  try {
    await setRoute(config, b, target, fetchImpl);
    const deployed = await actualRoute(config, b, fetchImpl);
    if (!equalRoute(deployed.route, target)) throw Error("Temporary route not verified");
    if (!signal?.aborted) {
      emit("PASS — TEMPORARY ROUTING VERIFIED");
      emit("CALL NOW: " + b.ingressNumber + " (use your confirmed international dialing prefix).");
      emit("Make ONE call. Hang up, then press ENTER. Automatic restoration in 120 seconds.");
      await wait(MAX_WINDOW_MS);
    }
  } catch (err) {
    activationError = err;
  } finally {
    emit("Restoring original voice routing...");
    await restore(config, b, target, fetchImpl, emit);
  }
  if (activationError) throw Error("Activation or test window held; original routing verified");
  return { restored: true, correlationVerified: false };
}

if (require.main === module) {
  const [command, name, extra] = process.argv.slice(2);
  if (!name || extra || (command !== "plan" && !process.stdin.isTTY)) {
    console.error("Use an interactive terminal: node scripts/elevenlabs/direct-guided-test.cjs plan|run|restore BACKUP_FILENAME");
    process.exitCode = 1;
  } else {
    const config = {
      accountSid: process.env.TWILIO_ACCOUNT_SID, authToken: process.env.TWILIO_AUTH_TOKEN,
      ingressNumber: process.env.EDEN_DIRECT_INGRESS, agentId: process.env.EDEN_DIRECT_AGENT_ID,
      apiKey: process.env.ELEVENLABS_API_KEY, numberSid: process.env.TWILIO_TEST_NUMBER_SID || undefined,
      callerNumber: process.env.EDEN_DIRECT_CALLER, publicUrl: process.env.EDEN_DIRECT_PUBLIC_URL
    };
    const controller = new AbortController();
    const stop = () => controller.abort();
    for (const sig of ["SIGINT","SIGTERM","SIGHUP"]) process.on(sig, stop);
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
    rl.on("SIGINT", stop);
    rl.on("close", stop);
    const question = async (message, timeout) => {
      const signals = [controller.signal];
      if (timeout) signals.push(AbortSignal.timeout(timeout));
      try { return await rl.question(message, { signal: AbortSignal.any(signals) }); }
      catch { return null; }
    };
    execute(command, config, name, {
      signal: controller.signal,
      confirm: async phrase => (await question("Type exactly " + phrase + " to continue: ")) === phrase,
      wait: async ms => { await question("Press ENTER after hanging up: ", ms); }
    }).then(result => console.log(JSON.stringify(result))).catch(() => {
      // Provider error details and raw URLs, keys, payloads and paths are not logged.
      console.error("Guided test held. Do not call or reactivate. If original routing was not verified, run restore with the same backup and tunnel origin, or restore manually in Twilio.");
      process.exitCode = 1;
    }).finally(() => {
      rl.close();
      for (const sig of ["SIGINT","SIGTERM","SIGHUP"]) process.off(sig, stop);
    });
  }
}
module.exports = { execute, safeToRestore };
