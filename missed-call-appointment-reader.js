"use strict";
const {directBindingParams,directBindingWhere}=require("./missed-call-direct-binding");
// Read-only retrieval. Provider adapters must independently read current
// appointment state and verify tenant, call and conversation provenance.
function createMissedCallAppointmentReader({db,providers={}}){
 return async function read(i){
 const unknown=()=>({complete:false,appointments:[]});
 const direct=directBindingParams(i);
 if(!i?.conversationId||(!i.aiCallSid&&!direct))return unknown();
 let links;
 try{
 const r=direct?await db.query("select b.booking_source,b.booking_reference from public.clinic_missed_call_verified_direct_bindings d left join public.clinic_missed_call_booking_links b on b.lifecycle_id=d.lifecycle_id where "+directBindingWhere,direct)
 :await db.query("select b.booking_source,b.booking_reference from public.clinic_missed_call_lifecycle l left join public.clinic_missed_call_booking_links b on b.lifecycle_id=l.id where l.account_id=$1 and l.location_id=$2 and l.root_call_sid=$3 and l.conversation_id=$4 and l.ai_call_sid=$5 and l.twilio_account_sid=$6 and l.caller=$7",[i.accountId,i.locationId,i.callSid,i.conversationId,i.aiCallSid,i.twilioAccountSid,i.caller]);
 links=r.rows.filter(x=>x.booking_reference!==null);
 if(!links.length)return unknown();
 }catch{return unknown();}
 const appointments=[];
 for(const link of links){
 const source=link.booking_source,reference=link.booking_reference;
 let status="unknown";
 try{
 const provider=Object.hasOwn(providers,source)?providers[source]:null;
 if(typeof provider==="function"){
 const result=await provider(Object.freeze({...i,bookingReference:reference}));
 if(result?.verified===true&&result.accountId===i.accountId&&result.locationId===i.locationId&&result.callSid===i.callSid&&result.conversationId===i.conversationId&&result.bookingReference===reference&&result.bookingSource===source&&["confirmed","pending","cancelled","not_found"].includes(result.status))status=result.status;
 }
 }catch{/* provider unavailable is unknown */}
 appointments.push({source,reference,status});
 }
 // Complete means all linked references were checked, not that every
 // appointment arising from the call has been discovered.
 return {complete:appointments.every(a=>a.status!=="unknown"),appointments};
 };
}
module.exports={createMissedCallAppointmentReader};
