"use strict";
const { E164, AGENT_ID } = require("./voice-routing");
const { extractElevenLabsTwilioIdentity } = require("./missed-call-elevenlabs-identity");
const { isDirectStream } = require("./missed-call-elevenlabs-register");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ROOT = /^CA[0-9a-f]{32}$/;
const AC = /^AC[0-9a-f]{32}$/;
const matches = (v,re) => typeof v === "string" && re.test(v);
const hold = reason => ({status:"hold",reason});

// Isolated evidence adapter, not an HTTP handler, sender or provider client.
// The route is trusted server configuration, never taken from webhook claims.
// All methods require authenticated provider data or a trusted prior result.
function createDirectIdentityStore({db, route, enabled = false} = {}) {
 if (typeof enabled !== "boolean") throw Error("Invalid direct identity flag");
 if (enabled && (!db || typeof db.query !== "function" || !route ||
   !matches(route.accountId,UUID) || !matches(route.locationId,UUID) ||
   !matches(route.twilioAccountSid,AC) || !matches(route.ingressNumber,E164) ||
   !matches(route.agentId,AGENT_ID))) throw Error("Invalid direct identity configuration");
 const scope = enabled ? Object.freeze({...route}) : null;
 const scopeArgs = root => [scope.accountId,scope.locationId,scope.twilioAccountSid,root];
 const where = "account_id=$1 and location_id=$2 and twilio_account_sid=$3 and root_call_sid=$4";
 const identityArgs = (root,caller) => [...scopeArgs(root),caller,scope.ingressNumber,scope.agentId];
 const identityWhere = where+" and caller=$5 and ingress_number=$6 and agent_id=$7";
 function inbound(body) {
   return body && body.AccountSid===scope.twilioAccountSid && body.To===scope.ingressNumber &&
     matches(body.From,E164) && body.From!==scope.ingressNumber && body.Direction==="inbound" &&
     (body.ParentCallSid===undefined || body.ParentCallSid==="") && matches(body.CallSid,ROOT);
 }
 async function claimAuthenticatedInbound(body) {
   if (!enabled) return hold("disabled");
   if (!inbound(body)) return hold("call_identity_mismatch");
   try {
     const result = await db.query(`insert into public.clinic_missed_call_direct_identity
       (account_id,location_id,twilio_account_sid,root_call_sid,caller,ingress_number,agent_id)
       values ($1,$2,$3,$4,$5,$6,$7) on conflict(root_call_sid) do nothing returning id`,
       identityArgs(body.CallSid,body.From));
     // Only the first atomic claim may authorize a future registration attempt.
     return result.rows.length===1 ? {status:"claimed",claimId:result.rows[0].id} : hold("already_claimed_or_mismatch");
   } catch { return hold("database_unavailable"); }
 }
 async function completeRegistration(body,claimId,result) {
   if (!enabled) return hold("disabled");
   if (!inbound(body) || !matches(claimId,UUID) || result?.callSid!==body.CallSid ||
       !["registered","rejected","unknown"].includes(result?.status)) return hold("registration_identity_mismatch");
   // Never store TwiML; provider success also requires the narrow stream validation.
   const state = result.status==="registered" && !isDirectStream(result.twiml) ? "unknown" : result.status;
   try {
     const updated = await db.query(`update public.clinic_missed_call_direct_identity
       set registration_state=$9,updated_at=now()
       where ${identityWhere} and id=$8 and registration_state='claimed' returning id`,
       [...identityArgs(body.CallSid,body.From),claimId,state]);
     return updated.rows.length===1 ? {status:state} : hold("registration_not_claimed");
   } catch { return hold("database_unavailable"); }
 }
 async function observeAuthenticatedPostCall(data) {
   if (!enabled) return hold("disabled");
   const evidence = extractElevenLabsTwilioIdentity(data);
   if (!evidence || evidence.agentId!==scope.agentId || evidence.calledNumber!==scope.ingressNumber)
      return hold("conversation_identity_mismatch");
   try {
     const {rows} = await db.query(`select public.observe_missed_call_direct_identity(
       $1,$2,$3,$4,$5,$6,$7,$8,$9) as outcome`,
       [...identityArgs(evidence.callSid,evidence.caller),evidence.streamSid,evidence.conversationId]);
     const outcome=rows[0]?.outcome;
     return ["matched","replay"].includes(outcome)
       ? {status:"matched_observation",callSid:evidence.callSid,streamSid:evidence.streamSid,
          conversationId:evidence.conversationId,replay:outcome==="replay"}
       : hold(outcome==="conflict"?"conflicting_observation":"no_matching_registration");
   } catch { return hold("database_unavailable"); }
 }
 async function readCorrelation(root) {
   if (!enabled) return hold("disabled");
   if (!matches(root,ROOT)) return hold("call_identity_mismatch");
   try {
     const {rows}=await db.query(`select registration_state,stream_sid,conversation_id,conflicted
       from public.clinic_missed_call_direct_identity where ${where} and ingress_number=$5 and agent_id=$6`,
       [...scopeArgs(root),scope.ingressNumber,scope.agentId]);
     const row=rows[0];
     if (!row || row.registration_state!=="registered" || !row.stream_sid || !row.conversation_id || row.conflicted!==false)
       return hold(row?.conflicted===true?"conflicting_observation":"no_matching_registration");
     return {status:"matched_observation",callSid:root,streamSid:row.stream_sid,conversationId:row.conversation_id};
   } catch { return hold("database_unavailable"); }
 }
 return {claimAuthenticatedInbound,completeRegistration,observeAuthenticatedPostCall,readCorrelation};
}
module.exports={createDirectIdentityStore};
