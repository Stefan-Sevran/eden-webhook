"use strict";
// The shared evidence reader constructs this identity from the server-only
// verified binding view. Never accept this object from client/webhook claims.
const matches=(v,re)=>typeof v==="string"&&re.test(v);
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function directBindingParams(i){
 if(i?.connectionMode!=="direct"||i.aiCallSid!==null||!matches(i.directIdentityId,uuid)||
    !matches(i.streamSid,/^MZ[0-9a-f]{32}$/)||!matches(i.conversationId,/^conv_[a-zA-Z0-9_-]{8,115}$/))
   return null;
 return [i.accountId,i.locationId,i.callSid,i.conversationId,i.directIdentityId,i.twilioAccountSid,
   i.caller,i.streamSid,i.agentId,i.aiNumber];
}
const directBindingWhere="d.account_id=$1 and d.location_id=$2 and d.root_call_sid=$3 and d.conversation_id=$4 and d.direct_identity_id=$5 and d.twilio_account_sid=$6 and d.caller=$7 and d.stream_sid=$8 and d.agent_id=$9 and d.ingress_number=$10";
async function directBindingCurrent(db,i){
 const params=directBindingParams(i);if(!params)return false;
 const r=await db.query("select d.lifecycle_id from public.clinic_missed_call_verified_direct_bindings d where "+directBindingWhere,params);
 return r.rows.length===1;
}
module.exports={directBindingParams,directBindingWhere,directBindingCurrent};
