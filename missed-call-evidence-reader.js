"use strict";
const {directBindingCurrent}=require("./missed-call-direct-binding");
// Read-only evidence boundary. Source adapters must be authoritative, tenant
// scoped, and return evidence for this exact call. Missing sources stay unknown.
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const tri=v=>typeof v==="boolean"?v:null;
function createMissedCallEvidenceReader({db,sources={},directIdentityEnabled=false}){
 if(typeof directIdentityEnabled!=="boolean")throw Error("Invalid direct evidence configuration");
 return async function read({accountId,locationId,callSid}={}){
 if(![accountId,locationId].every(v=>typeof v==="string"&&uuid.test(v))||typeof callSid!=="string"||!/^CA[0-9a-f]{32}$/i.test(callSid))return {status:"hold",reason:"invalid_identity"};
 let row;
 try{
 const sql=directIdentityEnabled
 ? "select l.account_id,l.location_id,l.root_call_sid,l.twilio_account_sid,l.ai_call_sid,l.conversation_id,l.caller,l.agent_id,l.ai_number,l.direct_identity_id,d.stream_sid,(d.lifecycle_id is not null) as direct_verified from public.clinic_missed_call_lifecycle l left join public.clinic_missed_call_verified_direct_bindings d on d.lifecycle_id=l.id where l.account_id=$1 and l.location_id=$2 and l.root_call_sid=$3"
 : "select account_id,location_id,root_call_sid,twilio_account_sid,ai_call_sid,conversation_id,caller,agent_id,ai_number from public.clinic_missed_call_lifecycle where account_id=$1 and location_id=$2 and root_call_sid=$3";
 const r=await db.query(sql,[accountId,locationId,callSid]);
 if(r.rows.length!==1)return {status:"hold",reason:"call_not_found"};row=r.rows[0];
 }catch{return {status:"hold",reason:"lifecycle_unavailable"};}
 const direct=directIdentityEnabled&&row.direct_identity_id!=null;
 if(direct&&row.direct_verified!==true)return {status:"hold",reason:"direct_identity_unverified"};
 const identity=Object.freeze({accountId,locationId,callSid,caller:row.caller,conversationId:row.conversation_id,aiCallSid:row.ai_call_sid,twilioAccountSid:row.twilio_account_sid,agentId:row.agent_id,aiNumber:row.ai_number,
 ...(direct?{connectionMode:"direct",directIdentityId:row.direct_identity_id,streamSid:row.stream_sid}:{})});
 const unavailable=[];
 async function load(name){
 try{
 if(typeof sources[name]!=="function")throw Error("missing source");
 const r=await sources[name](identity);
 if(!r||r.accountId!==accountId||r.locationId!==locationId||r.callSid!==callSid||r.verified!==true||!r.value||typeof r.value!=="object")throw Error("unverified source");
 return r.value;
 }catch{unavailable.push(name);return {};}
 }
 const [call,clinic,contact,booking,conversation]=await Promise.all(["call","clinic","contact","booking","conversation"].map(load));
 // Recheck after asynchronous source/provider queries. A contradictory
 // observation during evaluation must not return a trusted snapshot.
 if(direct){
   try{if(!await directBindingCurrent(db,identity))return {status:"hold",reason:"direct_identity_changed"};}
   catch{return {status:"hold",reason:"direct_identity_unavailable"};}
   // No authoritative direct-call terminal/fallback/staff evidence adapter
   // exists yet. Never interpret PSTN dial facts as direct-call facts.
   unavailable.push("direct_call_facts");
 }
 return {status:"read",identity,unavailable:unavailable.sort(),input:{
 call:{correlatedAndAuthenticated:(direct||(row.ai_call_sid&&row.conversation_id))?tri(call.correlatedAndAuthenticated):null,terminal:direct?null:tri(call.terminal),missed:direct?null:tri(call.missed),fallbackPending:direct?null:tri(call.fallbackPending),staffAnswered:direct?null:tri(call.staffAnswered),aiUnavailable:direct?null:tri(call.aiUnavailable),abandonedBeforeAssistance:direct?null:tri(call.abandonedBeforeAssistance)},
 clinic:{enabled:tri(clinic.enabled)},contact:{optedOut:tri(contact.optedOut),permitted:tri(contact.permitted)},
 booking:{authoritative:tri(booking.authoritative),confirmed:tri(booking.confirmed)},
 conversation:{reviewed:tri(conversation.reviewed),resolved:tri(conversation.resolved),urgent:tri(conversation.urgent),outstandingIntent:tri(conversation.outstandingIntent),declined:tri(conversation.declined),callbackRequested:tri(conversation.callbackRequested)}
 }};
 };
}
module.exports={createMissedCallEvidenceReader};
