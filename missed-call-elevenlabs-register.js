"use strict";
const { E164, AGENT_ID } = require("./voice-routing");
const { extractElevenLabsTwilioIdentity } = require("./missed-call-elevenlabs-identity");

const ENDPOINT = "https://api.elevenlabs.io/v1/convai/twilio/register-call";
const SID = /^CA[0-9a-f]{32}$/;
const ACCOUNT = /^AC[0-9a-f]{32}$/;
const MAX_BYTES = 64 * 1024;
const matches = (value, pattern) => typeof value === "string" && pattern.test(value);

// Deliberately narrow TwiML subset for a direct media stream. No DTDs,
// redirects, dial verbs, callbacks, foreign endpoints or extra operations.
// Actual provider output still needs to be verified in a live test.
function attributes(source, allowed) {
  const result = Object.create(null);
  const pattern = /\s+([A-Za-z][A-Za-z0-9]*)\s*=\s*("([^"<>&]*)"|'([^'<>&]*)')/y;
  let offset = 0;
  while (offset < source.length) {
    if (!source.slice(offset).trim()) break;
    pattern.lastIndex = offset;
    const item = pattern.exec(source);
    if (!item || !allowed.includes(item[1]) || Object.hasOwn(result, item[1])) return null;
    result[item[1]] = item[3] ?? item[4];
    offset = pattern.lastIndex;
  }
  return result;
}

function isDirectStream(xml) {
  if (typeof xml !== "string" || Buffer.byteLength(xml) > MAX_BYTES || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(xml)) return false;
  const body = xml.trim().replace(/^<\?xml\s+version=(?:"1\.0"|'1\.0')(?:\s+encoding=(?:"UTF-8"|'UTF-8'|"utf-8"|'utf-8'))?\s*\?>\s*/, "");
  const envelope = /^<Response>\s*<Connect>\s*<Stream\b([^<>]*?)(?:\/\s*>|>([\s\S]*?)<\/Stream\s*>)\s*<\/Connect\s*>\s*<\/Response\s*>$/.exec(body);
  if (!envelope) return false;
  const stream = attributes(envelope[1], ["url", "name", "track"]);
  if (!stream || !stream.url || (stream.track !== undefined && stream.track !== "inbound_track")) return false;
  // Only a provider-operated secure WebSocket. No userinfo, nondefault port,
  // query string or fragment. Disallow URL-parser normalization of whitespace.
  if (!/^wss:\/\/[a-zA-Z0-9.-]+(?:\/[^\s\\?#]*)?$/.test(stream.url)) return false;
  let url;
  try { url = new URL(stream.url); } catch { return false; }
  if (url.protocol !== "wss:" || url.username || url.password || url.port || url.search || url.hash ||
      !(url.hostname === "elevenlabs.io" || url.hostname.endsWith(".elevenlabs.io"))) return false;
  let rest = envelope[2] ?? "";
  const names = new Set();
  while (rest.trim()) {
    const parameter = /^\s*<Parameter\b([^<>]*?)\/\s*>/.exec(rest);
    if (!parameter) return false;
    const fields = attributes(parameter[1], ["name", "value"]);
    if (!fields || !fields.name || typeof fields.value !== "string" || names.has(fields.name)) return false;
    names.add(fields.name);
    rest = rest.slice(parameter[0].length);
  }
  return true;
}

async function readBounded(response) {
  const chunks = [];
  let count = 0;
  for await (const chunk of response.body) {
    count += chunk.byteLength;
    if (count > MAX_BYTES) throw Error("response limit");
    chunks.push(Buffer.from(chunk));
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
}

// A local, isolated test adapter. The caller MUST authenticate the Twilio
// request before passing the body here; this module is not a webhook handler.
// No real API requests occur unless explicitly enabled with a scoped route.
function createDirectRegistration({
  enabled = false, accountSid, ingressNumber, callerNumber, agentId,
  apiKey, fetchImpl = globalThis.fetch, timeoutMs = 5000, maxCalls = 10
} = {}) {
  if (typeof enabled !== "boolean") throw Error("Invalid direct registration flag");
  if (enabled && (!matches(accountSid, ACCOUNT) || !matches(ingressNumber, E164) ||
      !matches(callerNumber, E164) || callerNumber === ingressNumber || !matches(agentId, AGENT_ID) ||
      typeof apiKey !== "string" || !apiKey.trim() || /[\r\n]/.test(apiKey) ||
      typeof fetchImpl !== "function" || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 8000 ||
      !Number.isInteger(maxCalls) || maxCalls < 1 || maxCalls > 100)) {
    throw Error("Invalid direct registration test configuration");
  }
  // No eviction or retry: preserve uncertain outcomes for this test process.
  const attempts = new Map();
  const observations = new Map(), conversations = new Map(), streams = new Map();
  const conflicted = new Set();

  async function request(callSid) {
    try {
      const response = await fetchImpl(ENDPOINT, {
        method: "POST", redirect: "error",
        headers: { "xi-api-key": apiKey, "Content-Type": "application/json", Accept: "application/json, application/xml, text/xml" },
        body: JSON.stringify({ agent_id: agentId, from_number: callerNumber, to_number: ingressNumber, direction: "inbound" }),
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (response.status !== 200) {
        try { await response.body?.cancel(); } catch {}
        return { status: [400, 401, 403, 404, 422].includes(response.status) ? "rejected" : "unknown",
          reason: "provider_http", httpStatus: response.status, callSid };
      }
      const type = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
      if (!["application/json", "application/xml", "text/xml", "text/plain"].includes(type)) {
        try { await response.body?.cancel(); } catch {}
        return { status: "unknown", reason: "unexpected_content_type", callSid };
      }
      let xml = await readBounded(response);
      if (type === "application/json") xml = JSON.parse(xml);
      if (!isDirectStream(xml)) return { status: "unknown", reason: "unexpected_twiml", callSid };
      // TwiML may contain sensitive session parameters. Never log or persist it.
      return { status: "registered", callSid, twiml: xml };
    } catch {
      return { status: "unknown", reason: "request_or_response_failure", callSid };
    }
  }

  async function registerAuthenticatedInbound(body) {
    if (!enabled) return { status: "disabled" };
    if (!body || body.AccountSid !== accountSid || body.To !== ingressNumber ||
        body.From !== callerNumber || body.Direction !== "inbound" ||
        (body.ParentCallSid !== undefined && body.ParentCallSid !== "") || !matches(body.CallSid, SID)) {
      return { status: "hold", reason: "call_identity_mismatch" };
    }
    const callSid = body.CallSid;
    if (attempts.has(callSid)) return { ...(await attempts.get(callSid)), replay: true };
    if (attempts.size >= maxCalls) return { status: "hold", reason: "test_limit_reached" };
    // Install the promise before yielding to any subsequent delivery.
    const pending = Promise.resolve().then(() => request(callSid));
    attempts.set(callSid, pending);
    return { ...(await pending), replay: false };
  }

  // Accept only independently authenticated post-call data. The comparison
  // does not authenticate a webhook and never creates production evidence.
  async function compareAuthenticatedPostCall(data) {
    if (!enabled) return { status: "disabled" };
    const identity = extractElevenLabsTwilioIdentity(data);
    if (!identity || identity.agentId !== agentId || identity.calledNumber !== ingressNumber ||
        identity.caller !== callerNumber) return { status: "hold", reason: "conversation_identity_mismatch" };
    const attempt = attempts.get(identity.callSid);
    if (!attempt || (await attempt).status !== "registered") return { status: "hold", reason: "no_matching_registration" };
    const { callSid, streamSid, conversationId } = identity;
    const prior = observations.get(callSid);
    const conversationOwner = conversations.get(conversationId), streamOwner = streams.get(streamSid);
    if ((prior && (prior.streamSid !== streamSid || prior.conversationId !== conversationId)) ||
        (conversationOwner && conversationOwner !== callSid) || (streamOwner && streamOwner !== callSid)) {
      conflicted.add(callSid);
      if (conversationOwner) conflicted.add(conversationOwner);
      if (streamOwner) conflicted.add(streamOwner);
    }
    if (conflicted.has(callSid)) return { status: "hold", reason: "conflicting_observation" };
    observations.set(callSid, { streamSid, conversationId });
    conversations.set(conversationId, callSid);
    streams.set(streamSid, callSid);
    return { status: "matched_observation", callSid, streamSid, conversationId, replay: Boolean(prior) };
  }
  return { registerAuthenticatedInbound, compareAuthenticatedPostCall };
}
module.exports = { createDirectRegistration, isDirectStream };
