"use strict";
// Observation adapter: invoke only after webhook authentication and trusted
// route resolution. Dial results describe individual legs, not the root call.
function createMissedCallFactObserver({db,twilioAccountSid,enqueueRecovery=false}){
 const sid=/^CA[0-9a-f]{32}$/i;
 return async function observe(event,route){
 const b=event?.body;
 if(!b||!route||route.aiNumber===route.ingressNumber||b.AccountSid!==twilioAccountSid||typeof b.CallSid!=="string"||!sid.test(b.CallSid)||b.To!==route.ingressNumber||event.aiNumber!==route.aiNumber)return {status:"hold"};
 const status=b.DialCallStatus;
 const missed=["busy","no-answer","failed"].includes(status);
 const facts=[];
 if(event.path==="/voice/staff-result"&&missed)facts.push(["missed",true]);
 if(event.path==="/voice/ai-result"&&missed)facts.push(["aiUnavailable",true]);
 // A completed dial leg may be voicemail. Do not assert staffAnswered.
 // No root termination or fallback completion is inferred from dial results.
 if(!facts.length)return {status:"ignored"};
 if(typeof b.DialCallSid!=="string"||!sid.test(b.DialCallSid)||b.DialCallSid===b.CallSid)return {status:"hold"};
 try{
 if(enqueueRecovery){
 const result=await db.query("select public.ingest_verified_twilio_call_fact($1,$2,$3,$4,$5,$6,$7,$8,$9) as result",[route.accountId,route.locationId,b.CallSid,twilioAccountSid,route.ingressNumber,route.aiNumber,b.DialCallSid,event.path,status]);
 const state=result.rows[0]?.result;
 return state==="queued"||state==="duplicate"?{status:"recorded",recovery:state}:{status:"hold",reason:"ingestion_not_confirmed"};
 }
 const r=await db.query("select id from public.clinic_missed_call_lifecycle where account_id=$1 and location_id=$2 and root_call_sid=$3 and twilio_account_sid=$4 and ingress_number=$5 and ai_number=$6",[route.accountId,route.locationId,b.CallSid,twilioAccountSid,route.ingressNumber,route.aiNumber]);
 if(r.rows.length!==1)return {status:"hold",reason:"lifecycle_missing"};
 for(const [fact,value] of facts)await db.query("insert into public.clinic_missed_call_facts(lifecycle_id,fact,value,source,event_key) values($1,$2,$3,'twilio_verified',$4) on conflict do nothing",[r.rows[0].id,fact,value,event.path+":"+b.DialCallSid+":"+status]);
 return {status:"recorded"};
 }catch{return {status:"hold",reason:"storage_unavailable"};}
 };
}
module.exports={createMissedCallFactObserver};
