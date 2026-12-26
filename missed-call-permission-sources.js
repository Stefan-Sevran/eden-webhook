"use strict";
const {createMissedCallEvidenceReader}=require("./missed-call-evidence-reader");
const {createCallFactSource}=require("./missed-call-fact-aggregation");
function createSmsPermissionSources({db,enabledCountries=[]}){
 const markets=new Set(enabledCountries);
 const envelope=(i,value)=>({accountId:i.accountId,locationId:i.locationId,callSid:i.callSid,verified:true,value});
 async function clinic(i){
 const r=await db.query("select s.country,s.approved_clinic_name,s.template_version,(s.enabled and s.approved_until > now() and length(btrim(s.approval_reference)) > 0) as approved from public.clinic_missed_call_lifecycle l join public.clinic_missed_call_sms_settings s on s.account_id=l.account_id and s.location_id=l.location_id where l.account_id=$1 and l.location_id=$2 and l.root_call_sid=$3 and l.twilio_account_sid=$4 and l.caller=$5",[i.accountId,i.locationId,i.callSid,i.twilioAccountSid,i.caller]);
 const s=r.rows[0];
 const phone=s?.country==="TH"?/^\+66[689]\d{8}$/:s?.country==="PH"?/^\+639\d{9}$/:null;
 const enabled=r.rows.length===1&&s.approved===true&&markets.has(s.country)&&s.template_version===s.country+"-v1"&&!!phone&&phone.test(i.caller);
 return envelope(i,{enabled,country:enabled?s.country:null,approvedClinicName:enabled?s.approved_clinic_name:null});
 }
 async function contact(i){
 const r=await db.query("select exists(select 1 from public.clinic_recovery_sms_suppressions s where s.account_id=l.account_id and s.phone=l.caller) as suppressed, p.permitted, (p.valid_until > now() and p.recorded_at <= now()) as valid from public.clinic_missed_call_lifecycle l left join public.clinic_recovery_sms_permissions p on p.account_id=l.account_id and p.location_id=l.location_id and p.phone=l.caller where l.account_id=$1 and l.location_id=$2 and l.root_call_sid=$3 and l.twilio_account_sid=$4 and l.caller=$5",[i.accountId,i.locationId,i.callSid,i.twilioAccountSid,i.caller]);
 if(r.rows.length!==1)throw Error("Contact identity unavailable");
 const p=r.rows[0];
 return envelope(i,{optedOut:p.suppressed===true?true:p.suppressed===false?false:null,permitted:p.suppressed===true||p.permitted===false?false:p.permitted===true&&p.valid===true?true:null});
 }
 return {clinic,contact};
}
// Composition only; no scheduler, webhook or SMS submission.
function createDatabaseMissedCallEvidenceReader({db,enabledCountries=[],booking,conversation,directIdentityEnabled=false}){
 return createMissedCallEvidenceReader({db,directIdentityEnabled,sources:{call:createCallFactSource({db}),...createSmsPermissionSources({db,enabledCountries}),booking,conversation}});
}
module.exports={createSmsPermissionSources,createDatabaseMissedCallEvidenceReader};
