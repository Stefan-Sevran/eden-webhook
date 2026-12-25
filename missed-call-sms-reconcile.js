"use strict";
const {nextDeliveryState}=require("./missed-call-sms-status");
// Read-only provider reconciliation. Never creates a Twilio message.
// Invoke only from trusted backend code with tenant-scoped identifiers.
function createSmsReconciler({db,accountSid,authToken,fetchImpl=fetch}){
 if(!/^AC[0-9a-f]{32}$/i.test(accountSid||"") || !authToken)throw Error("Invalid reconciliation credentials");
 return async function reconcile({id,accountId,locationId}={}){
 const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
 if(![id,accountId,locationId].every(v=>typeof v==="string"&&uuid.test(v)))return {status:"invalid_identity"};
 try{
 const result=await db.query("select state,message_sid from public.clinic_missed_call_sms where id=$1 and account_id=$2 and location_id=$3",[id,accountId,locationId]);
 const row=result.rows[0];
 if(!row)return {status:"not_found"};
 if(["delivered","failed","undelivered","rejected"].includes(row.state))return {status:"terminal",state:row.state};
 if(!row.message_sid)return {status:"manual_review",reason:"missing_message_sid",state:row.state};
 if(!/^SM[0-9a-f]{32}$/i.test(row.message_sid))return {status:"manual_review",reason:"invalid_message_sid"};
 const response=await fetchImpl("https://api.twilio.com/2010-04-01/Accounts/"+accountSid+"/Messages/"+row.message_sid+".json",{
 method:"GET",headers:{Authorization:"Basic "+Buffer.from(accountSid+":"+authToken).toString("base64")},signal:AbortSignal.timeout(8000)
 });
 if(!response.ok)return {status:"unresolved",reason:"provider_lookup_failed"};
 const message=await response.json();
 if(message.sid!==row.message_sid || message.account_sid!==accountSid)return {status:"unresolved",reason:"provider_identity_mismatch"};
 if(!["accepted","queued","sending","sent","delivered","undelivered","failed"].includes(message.status))return {status:"unresolved",reason:"unsupported_provider_status"};
 const next=nextDeliveryState(row.state,message.status);
 if(next===row.state)return {status:"unchanged",state:row.state};
 const update=await db.query("update public.clinic_missed_call_sms set state=$1,updated_at=now() where id=$2 and account_id=$3 and location_id=$4 and message_sid=$5 and state=$6 returning id",[next,id,accountId,locationId,row.message_sid,row.state]);
 return update.rows.length===1?{status:"updated",state:next}:{status:"unresolved",reason:"concurrent_update"};
 }catch{return {status:"unresolved",reason:"lookup_or_storage_unavailable"};}
 };
}
module.exports={createSmsReconciler};
