"use strict";
// Read-only evidence boundary. Source adapters must be authoritative, tenant
// scoped, and return evidence for this exact call. Missing sources stay unknown.
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const tri=v=>typeof v==="boolean"?v:null;
function createMissedCallEvidenceReader({db,sources={}}){
 return async function read({accountId,locationId,callSid}={}){
 if(![accountId,locationId].every(v=>typeof v==="string"&&uuid.test(v))||typeof callSid!=="string"||!/^CA[0-9a-f]{32}$/i.test(callSid))return {status:"hold",reason:"invalid_identity"};
 let row;
 try{
 const r=await db.query("select account_id,location_id,root_call_sid,twilio_account_sid,ai_call_sid,conversation_id,caller,agent_id,ai_number from public.clinic_missed_call_lifecycle where account_id=$1 and location_id=$2 and root_call_sid=$3",[accountId,locationId,callSid]);
 if(r.rows.length!==1)return {status:"hold",reason:"call_not_found"};row=r.rows[0];
 }catch{return {status:"hold",reason:"lifecycle_unavailable"};}
 const identity=Object.freeze({accountId,locationId,callSid,caller:row.caller,conversationId:row.conversation_id,aiCallSid:row.ai_call_sid,twilioAccountSid:row.twilio_account_sid,agentId:row.agent_id,aiNumber:row.ai_number});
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
 return {status:"read",identity,unavailable:unavailable.sort(),input:{
 call:{correlatedAndAuthenticated:row.ai_call_sid&&row.conversation_id?tri(call.correlatedAndAuthenticated):null,terminal:tri(call.terminal),missed:tri(call.missed),fallbackPending:tri(call.fallbackPending),staffAnswered:tri(call.staffAnswered),aiUnavailable:tri(call.aiUnavailable),abandonedBeforeAssistance:tri(call.abandonedBeforeAssistance)},
 clinic:{enabled:tri(clinic.enabled)},contact:{optedOut:tri(contact.optedOut),permitted:tri(contact.permitted)},
 booking:{authoritative:tri(booking.authoritative),confirmed:tri(booking.confirmed)},
 conversation:{reviewed:tri(conversation.reviewed),resolved:tri(conversation.resolved),urgent:tri(conversation.urgent),outstandingIntent:tri(conversation.outstandingIntent),declined:tri(conversation.declined),callbackRequested:tri(conversation.callbackRequested)}
 }};
 };
}
module.exports={createMissedCallEvidenceReader};
