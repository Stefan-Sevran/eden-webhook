"use strict";
const { createDirectRegistration } = require("../../missed-call-elevenlabs-register");
const { createDirectIdentityStore } = require("../../missed-call-direct-identity");
const { extractElevenLabsTwilioIdentity } = require("../../missed-call-elevenlabs-identity");
const { directBindingCurrent } = require("../../missed-call-direct-binding");
const { createDirectTestServer } = require("./direct-test-server.cjs");
const { E164, AGENT_ID } = require("../../voice-routing");
const matches = (value, re) => typeof value === "string" && re.test(value);
const hold = reason => ({ status: "hold", reason });
const SID = /^CA[0-9a-f]{32}$/;
const AC = /^AC[0-9a-f]{32}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Never accept this scope or a provider credential from an HTTP payload.
function validateLabConfig(config) {
 if (!config || !matches(config.accountSid,AC) || !matches(config.ingressNumber,E164) ||
     !matches(config.callerNumber,E164) || config.ingressNumber===config.callerNumber ||
     !matches(config.agentId,AGENT_ID) ||
     !matches(config.publicUrl,/^https:\/\/(?:voice-lab\.clinicnet\.live|[a-z0-9-]+\.trycloudflare\.com)$/))
   throw Error("Invalid dedicated direct lab configuration");
}
function assertLabScope(config, scope) {
 validateLabConfig(config);
 if (!scope || !matches(scope.accountId,UUID) || !matches(scope.locationId,UUID) ||
     scope.twilioAccountSid!==config.accountSid || scope.ingressNumber!==config.ingressNumber ||
     scope.agentId!==config.agentId || scope.callerNumber!==config.callerNumber ||
     scope.publicUrl!==config.publicUrl) throw Error("Prepared lab scope mismatch");
}

// This adapter accepts only events authenticated by the HTTP boundary.
// A durable claim is required before the single, existing provider request.
// It cannot send SMS, enqueue work, or modify provider configuration.
function createDurableDirectEvents(config, { db, scope, fetchImpl = globalThis.fetch } = {}) {
 if (config?.enabled!==true || config?.durableEnabled!==true) throw Error("Explicit durable lab enable required");
 assertLabScope(config,scope);
 scope=Object.freeze({...scope});
 const store = createDirectIdentityStore({db,route:scope,enabled:true});
 const provider = createDirectRegistration({...config,fetchImpl,maxCalls:1});
 let attempt; // bounded one-call response cache; never persist provider TwiML
 function inbound(body) {
   return body && body.AccountSid===scope.twilioAccountSid && body.To===scope.ingressNumber &&
      body.From===scope.callerNumber && body.Direction==="inbound" &&
      (body.ParentCallSid===undefined || body.ParentCallSid==="") && matches(body.CallSid,SID);
 }
 async function process(body) {
   const callSid=body.CallSid;
   const claim=await store.claimAuthenticatedInbound(body);
   if (claim.status!=="claimed") return {...hold(claim.reason??"claim_not_confirmed"),callSid};
   let result;
   try { result=await provider.registerAuthenticatedInbound(body); }
   catch { result={status:"unknown",callSid}; }
   if (result.callSid!==callSid || !["registered","rejected","unknown"].includes(result.status))
     result={status:"unknown",callSid};
   const completed=await store.completeRegistration(body,claim.claimId,result);
   // Even provider success cannot produce streaming TwiML until its durable
   // state transition is confirmed. A lost completion acknowledgement holds.
   if (completed.status==="registered" && result.status==="registered")
     return {status:"registered",callSid,twiml:result.twiml};
   if (["unknown","rejected"].includes(completed.status))
     return {status:completed.status,callSid,reason:"registration_not_confirmed"};
   return {...hold(completed.reason??"registration_not_confirmed"),callSid};
 }
 async function registerAuthenticatedInbound(body) {
   if (!inbound(body)) return hold("call_identity_mismatch");
   // Concurrent duplicates share only the already-claimed in-flight request.
   // After restart, the unique DB claim blocks any repetition of the POST,
   // even if the former provider reply would have contained valid TwiML.
   if (attempt) {
     if (attempt.root!==body.CallSid) return hold("test_limit_reached");
     if (attempt.closed) return hold("post_call_observed");
     const result=await attempt.promise;
     return attempt.closed?hold("post_call_observed"):{...result,replay:true};
   }
   const snapshot=Object.freeze({...body});
   attempt={root:body.CallSid,promise:Promise.resolve().then(()=>process(snapshot)).catch(()=>hold("registration_not_confirmed"))};
   return {...await attempt.promise,replay:false};
 }
 async function compareAuthenticatedPostCall(data) {
   const e=extractElevenLabsTwilioIdentity(data);
   if (!e || e.agentId!==scope.agentId || e.calledNumber!==scope.ingressNumber || e.caller!==scope.callerNumber)
     return hold("conversation_identity_mismatch");
   // An early webhook within this process waits for the bounded provider
   // request and DB completion; no second registration or inferred success.
   if (attempt?.root===e.callSid) {
     await attempt.promise;
     // A signed, scoped post-call event means the cached response should no
     // longer be served. Retain only the durable binding, not session TwiML.
     attempt.closed=true;attempt.promise=Promise.resolve(hold("post_call_observed"));
   }
   const result=await store.observeAuthenticatedPostCall(data);
   if (result.status!=="matched_observation")
     return result.reason==="database_unavailable"?{...result,retryable:true}:result;
   // A matched direct record is not sufficient without the canonical
   // shared lifecycle binding. Recheck against the verified DB view.
   try {
     const r=await db.query("select direct_identity_id from public.clinic_missed_call_verified_direct_bindings where account_id=$1 and location_id=$2 and twilio_account_sid=$3 and root_call_sid=$4 and caller=$5 and ingress_number=$6 and agent_id=$7 and stream_sid=$8 and conversation_id=$9",
       [scope.accountId,scope.locationId,scope.twilioAccountSid,e.callSid,e.caller,e.calledNumber,e.agentId,e.streamSid,e.conversationId]);
     if (r.rows.length!==1) return hold("canonical_binding_unverified");
     if (!await directBindingCurrent(db,{accountId:scope.accountId,locationId:scope.locationId,callSid:e.callSid,
       conversationId:e.conversationId,directIdentityId:r.rows[0].direct_identity_id,twilioAccountSid:scope.twilioAccountSid,
       caller:e.caller,streamSid:e.streamSid,agentId:e.agentId,aiNumber:e.calledNumber,aiCallSid:null,connectionMode:"direct"}))
       return hold("canonical_binding_unverified");
     return result;
   } catch { return {...hold("database_unavailable"),retryable:true}; }
 }
 return {registerAuthenticatedInbound,compareAuthenticatedPostCall};
}
function createDurableDirectTestServer(config,{db,scope,fetchImpl=globalThis.fetch,emit}={}){
 const registrationAdapter=createDurableDirectEvents(config,{db,scope,fetchImpl});
 // Use the actual installed Twilio SDK. No caller-controlled validator.
 return createDirectTestServer(config,{fetchImpl,emit,registrationAdapter});
}
module.exports={validateLabConfig,assertLabScope,createDurableDirectEvents,createDurableDirectTestServer};
