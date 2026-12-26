"use strict";
const {inboundCallIdentity,aiLegIdentity,correlateVoiceConversation}=require("./missed-call-voice-identity");
// Backend adapter only. Callers MUST authenticate provider webhooks and
// resolve clinic configuration from trusted server-side routing first.
function createMissedCallLifecycle({db,twilioAccountSid}){
 async function inbound(body,route){
 const root=inboundCallIdentity(body,twilioAccountSid);
 if(!root||!route||route.aiNumber===route.ingressNumber||root.ingressNumber!==route.ingressNumber)return {status:"hold"};
 try{
 await db.query("insert into public.clinic_missed_call_lifecycle(account_id,location_id,twilio_account_sid,root_call_sid,caller,ingress_number,ai_number,agent_id) values($1,$2,$3,$4,$5,$6,$7,$8) on conflict(root_call_sid) do nothing",[route.accountId,route.locationId,root.accountSid,root.rootCallSid,root.caller,root.ingressNumber,route.aiNumber,route.agentId]);
 const r=await db.query("select id from public.clinic_missed_call_lifecycle where account_id=$1 and location_id=$2 and twilio_account_sid=$3 and root_call_sid=$4 and caller=$5 and ingress_number=$6 and ai_number=$7 and agent_id=$8",[route.accountId,route.locationId,root.accountSid,root.rootCallSid,root.caller,root.ingressNumber,route.aiNumber,route.agentId]);
 return r.rows.length===1?{status:"recorded",id:r.rows[0].id}:{status:"hold"};
 }catch{return {status:"hold"};}
 }
 async function aiResult(body,route){
 if(!route||route.aiNumber===route.ingressNumber)return {status:"hold"};
 try{
 const r=await db.query("select * from public.clinic_missed_call_lifecycle where account_id=$1 and location_id=$2 and root_call_sid=$3 and twilio_account_sid=$4",[route.accountId,route.locationId,body?.CallSid,twilioAccountSid]);
 const row=r.rows[0];if(!row)return {status:"hold"};
 const leg=aiLegIdentity(body,{accountSid:row.twilio_account_sid,rootCallSid:row.root_call_sid,caller:row.caller,ingressNumber:row.ingress_number});
 if(!leg||row.ai_number!==route.aiNumber||row.agent_id!==route.agentId)return {status:"hold"};
 const bound=await db.query("select public.bind_missed_call_ai_leg($1,$2,$3,$4) as id",[route.accountId,route.locationId,leg.rootCallSid,leg.aiCallSid]);
 return bound.rows[0]?.id?{status:"recorded",id:bound.rows[0].id}:{status:"hold"};
 }catch{return {status:"hold"};}
 }
 async function conversation(data,providerCallSid,route){
 if(!route||typeof providerCallSid!=="string"||!/^CA[0-9a-f]{32}$/i.test(providerCallSid))return {status:"hold"};
 try{
 const r=await db.query("select * from public.clinic_missed_call_lifecycle where account_id=$1 and location_id=$2 and ai_call_sid=$3 and twilio_account_sid=$4",[route.accountId,route.locationId,providerCallSid,twilioAccountSid]);
 const row=r.rows[0];if(!row||row.agent_id!==route.agentId||row.ai_number!==route.aiNumber)return {status:"hold"};
 const identity=correlateVoiceConversation({data,providerCallSid,binding:{rootCallSid:row.root_call_sid,aiCallSid:row.ai_call_sid,agentId:row.agent_id,aiNumber:row.ai_number,caller:row.caller,conversationId:row.conversation_id}});
 if(!identity)return {status:"hold"};
 const bound=await db.query("select public.bind_missed_call_conversation($1,$2,$3,$4,$5) as id",[route.accountId,route.locationId,identity.rootCallSid,identity.aiCallSid,identity.conversationId]);
 return bound.rows[0]?.id?{status:"recorded",id:bound.rows[0].id,rootCallSid:identity.rootCallSid}:{status:"hold"};
 }catch{return {status:"hold"};}
 }
 return {inbound,aiResult,conversation};
}
module.exports={createMissedCallLifecycle};
