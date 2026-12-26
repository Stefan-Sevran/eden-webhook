"use strict";
const http = require("node:http");
const { createDirectRegistration } = require("../../missed-call-elevenlabs-register");
const { extractElevenLabsTwilioIdentity } = require("../../missed-call-elevenlabs-identity");
const { hasValidElevenSignature } = require("../../eleven-signature");

const INBOUND = "/direct-test-inbound";
const POST_CALL = "/direct-test-post-call";
const FORM_LIMIT = 32 * 1024;
const POST_LIMIT = 2 * 1024 * 1024;
const SAFE_END = '<?xml version="1.0" encoding="UTF-8"?><Response><Say>This test call cannot connect right now.</Say><Hangup/></Response>';

function publicOrigin(value) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" ||
      url.search || url.hash || !url.hostname.includes(".")) throw Error("Invalid test HTTPS origin");
  return url.origin;
}

function uniqueHeader(req, name) {
  const values = req.headersDistinct[name];
  return values?.length === 1 ? values[0] : null;
}

function parseForm(raw) {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
  const form = {};
  if (!text) throw Error("Empty form");
  for (const pair of text.split("&")) {
    const index = pair.indexOf("=");
    if (index < 1) throw Error("Invalid form field");
    const decode = str => decodeURIComponent(str.replace(/\+/g, " "));
    const key = decode(pair.slice(0, index)), value = decode(pair.slice(index + 1));
    if (!/^[A-Za-z][A-Za-z0-9_]{0,127}$/.test(key) || key in form) throw Error("Duplicate or invalid form key");
    form[key] = value;
  }
  return form;
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0, chunks = [], failed = false;
    const fail = code => {
      if (failed) return;
      failed = true; chunks = [];
      reject(code);
    };
    req.on("data", chunk => {
      if (failed) return;
      size += chunk.length;
      if (size > limit) return fail(413);
      chunks.push(chunk);
    });
    req.on("end", () => { if (!failed) resolve(Buffer.concat(chunks)); });
    req.on("aborted", () => fail(400));
    req.on("error", () => fail(400));
  });
}

// The CLI uses Twilio's installed SDK. The validator and transport may be
// injected by offline tests only; webhook inputs never control either.
function createDirectTestServer(config = {}, {
  validateTwilioRequest = require("twilio").validateRequest,
  fetchImpl = globalThis.fetch, emit = event => console.log(JSON.stringify(event)), registrationAdapter
} = {}) {
  if (config.enabled !== true) throw Error("Explicit direct test enable required");
  const origin = publicOrigin(config.publicUrl);
  const { authToken, elevenSecret, agentId, callerNumber, ingressNumber } = config;
  if (typeof authToken !== "string" || !authToken.trim() || typeof elevenSecret !== "string" ||
      !elevenSecret.trim() || authToken === elevenSecret || typeof validateTwilioRequest !== "function") {
    throw Error("Missing separate webhook credentials");
  }
  const localAdapter = createDirectRegistration({ ...config, fetchImpl, maxCalls: 1 });
  // Internal dependency injection, never selected by HTTP data. The durable
  // lab factory supplies its database-backed adapter; the legacy CLI does not.
  if (registrationAdapter !== undefined && (!registrationAdapter ||
      typeof registrationAdapter.registerAuthenticatedInbound !== "function" ||
      typeof registrationAdapter.compareAuthenticatedPostCall !== "function")) throw Error("Invalid registration adapter");
  const adapter = registrationAdapter ?? localAdapter;
  const log = event => { try { emit(event); } catch {} };

  return http.createServer({ requestTimeout: 10000, headersTimeout: 5000, connectionsCheckingInterval: 1000,
    maxHeaderSize: 8192 }, async (req, res) => {
    const reply = (status, body = "", type = "text/plain; charset=utf-8") => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
        Connection: "close" });
      res.end(body);
    };
    if (req.method === "GET" && req.url === "/health") return reply(200, "ready");
    if (req.method !== "POST" || ![INBOUND, POST_CALL].includes(req.url)) return reply(404);
    const inbound = req.url === INBOUND;
    const type = uniqueHeader(req, "content-type")?.split(";")[0].trim().toLowerCase();
    if (type !== (inbound ? "application/x-www-form-urlencoded" : "application/json") ||
        req.headers["content-encoding"] !== undefined) return reply(415);
    const signature = uniqueHeader(req, inbound ? "x-twilio-signature" : "elevenlabs-signature");
    if (!signature || !(inbound ? /^[A-Za-z0-9+/]{27}=$/ : /^t=\d+,\s*v0=[a-f0-9]{64}$/i).test(signature)) {
      return reply(403);
    }
    let raw;
    try { raw = await readBody(req, inbound ? FORM_LIMIT : POST_LIMIT); }
    catch (status) { return reply(status === 413 ? 413 : 400); }

    try {
      if (inbound) {
        let form;
        try { form = parseForm(raw); } catch { return reply(400); }
        // Ignore all forwarded-host headers. The configured public origin
        // and exact fixed path are the only URL used for signature verification.
        if (!validateTwilioRequest(authToken, signature, origin + INBOUND, form)) return reply(403);
        // Do not register or return any provider TwiML to out-of-scope calls.
        if (form.AccountSid !== config.accountSid || form.To !== ingressNumber) return reply(403);
        const result = await adapter.registerAuthenticatedInbound(form);
        if (result.status === "hold" && result.reason === "call_identity_mismatch") {
          return reply(200, SAFE_END, "application/xml; charset=utf-8");
        }
        log({ event: "direct_registration", signatureVerified: true, status: result.status,
          ...(result.callSid ? { rootCallSid: result.callSid } : {}),
          ...(result.reason ? { reason: result.reason } : {}),
          ...(result.httpStatus ? { httpStatus: result.httpStatus } : {}),
          ...(typeof result.replay === "boolean" ? { replay: result.replay } : {}) });
        return reply(200, result.status === "registered" ? result.twiml : SAFE_END, "application/xml; charset=utf-8");
      }
      if (!hasValidElevenSignature(raw, signature, elevenSecret)) return reply(403);
      let event;
      try { event = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)); }
      catch { return reply(400); }
      if (event?.type !== "post_call_transcription") return reply(200);
      const data = event.data, phone = data?.metadata?.phone_call;
      // An agent webhook can receive other callers' calls. Ignore them; never
      // log their transcripts, numbers, conversation IDs or raw event.
      if (data?.agent_id !== agentId || phone?.external_number !== callerNumber) return reply(200);
      const identity = extractElevenLabsTwilioIdentity(data);
      const result = await adapter.compareAuthenticatedPostCall(data);
      const destinationMatches = phone?.agent_number === ingressNumber;
      log({ event: "direct_post_call", signatureVerified: true, status: result.status,
        destinationMatches, identityValid: Boolean(identity),
        ...(result.reason ? { reason: result.reason } : {}),
        ...(identity && destinationMatches ? { observedCallSid: identity.callSid, streamSid: identity.streamSid,
          conversationId: identity.conversationId } : {}),
        ...(typeof result.replay === "boolean" ? { replay: result.replay } : {}) });
      return reply(result.status === "hold" && result.retryable === true ? 503 : 200);
    } catch {
      // No raw errors or provider responses: they can contain credentials or patient data.
      return reply(500);
    }
  });
}

if (require.main === module) {
  try {
    const port = Number(process.env.PORT || 8789);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error("Invalid test port");
    const server = createDirectTestServer({
      enabled: process.env.EDEN_DIRECT_TEST_ENABLED === "true",
      publicUrl: process.env.EDEN_DIRECT_PUBLIC_URL,
      accountSid: process.env.TWILIO_ACCOUNT_SID, authToken: process.env.TWILIO_AUTH_TOKEN,
      agentId: process.env.EDEN_DIRECT_AGENT_ID, callerNumber: process.env.EDEN_DIRECT_CALLER,
      ingressNumber: process.env.EDEN_DIRECT_INGRESS, apiKey: process.env.ELEVENLABS_API_KEY,
      elevenSecret: process.env.EDEN_DIRECT_WEBHOOK_SECRET
    });
    server.on("error", () => { console.error("Unable to start direct test server"); process.exitCode = 1; });
    server.listen(port, "127.0.0.1", () => console.log("Direct test server ready on loopback; one distinct test call allowed"));
  } catch {
    console.error("Direct test server refused to start; check configuration and installed dependencies");
    process.exitCode = 1;
  }
}

module.exports = { createDirectTestServer, parseForm };
