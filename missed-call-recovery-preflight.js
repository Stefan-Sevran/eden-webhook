"use strict";
// Read-only preflight. The eventual submission claim must fence the revision
// transactionally; this check alone cannot eliminate the external-send race.
function createRecoveryPreflight({db,evaluate,permissionSources}={}){
 if(!db||typeof evaluate!=="function"||typeof permissionSources?.clinic!=="function"||typeof permissionSources?.contact!=="function")throw Error("Preflight dependencies required");
 return async function preflight(job){
 const hold=reason=>({status:"hold",reason});
 if(!job||!job.accountId||!job.locationId||!job.callSid||!/^\d+$/.test(String(job.revision))||BigInt(job.revision)<1n)return hold("invalid_job");
 const args=[job.accountId,job.locationId,job.callSid,String(job.revision)];
 async function current(){
 const r=await db.query("select l.caller,l.twilio_account_sid,l.ai_call_sid,l.conversation_id,d.decision from public.clinic_missed_call_lifecycle l join public.clinic_recovery_jobs j on j.lifecycle_id=l.id join public.clinic_recovery_decisions d on d.lifecycle_id=l.id and d.revision=j.revision where l.account_id=$1 and l.location_id=$2 and l.root_call_sid=$3 and j.revision=$4 and j.state='done' and not exists(select 1 from public.clinic_recovery_urgent_reviews u where u.lifecycle_id=l.id and u.state='pending')",args);
 return r.rows.length===1?r.rows[0]:null;
 }
 try{
 const first=await current();
 if(!first||first.decision?.sms?.decision!=="send"||first.decision.urgentStaffReview!==false||first.decision.unverifiedUrgency!==false)return hold("no_current_eligible_decision");
 const fresh=await evaluate(job);
 if(fresh?.status!=="preview"||String(fresh.revision)!==String(job.revision)||fresh.identity?.accountId!==job.accountId||fresh.identity?.locationId!==job.locationId||fresh.identity?.callSid!==job.callSid||fresh.decision?.sms?.decision!=="send"||fresh.decision.urgentStaffReview!==false||fresh.decision.unverifiedUrgency!==false||fresh.decision.unavailable?.length!==0)return hold("fresh_evidence_not_eligible");
 const identity={accountId:job.accountId,locationId:job.locationId,callSid:job.callSid,caller:first.caller,twilioAccountSid:first.twilio_account_sid,aiCallSid:first.ai_call_sid,conversationId:first.conversation_id};
 const [clinic,contact]=await Promise.all([permissionSources.clinic(identity),permissionSources.contact(identity)]);
 const matches=x=>x?.verified===true&&x.accountId===job.accountId&&x.locationId===job.locationId&&x.callSid===job.callSid;
 if(!matches(clinic)||!matches(contact)||clinic.value?.enabled!==true||contact.value?.permitted!==true||contact.value?.optedOut!==false)return hold("permission_or_configuration_changed");
 const country=clinic.value.country,name=clinic.value.approvedClinicName;
 const phone=country==="TH"?/^\+66[689]\d{8}$/:country==="PH"?/^\+639\d{9}$/:null;
 if(!phone||!phone.test(first.caller)||typeof name!=="string"||!/^[A-Za-z0-9 .&'()-]{1,60}$/.test(name.trim()))return hold("invalid_transport_details");
 const last=await current();
 if(!last||last.caller!==first.caller||last.twilio_account_sid!==first.twilio_account_sid||last.ai_call_sid!==first.ai_call_sid||last.conversation_id!==first.conversation_id||last.decision?.sms?.decision!=="send"||last.decision.urgentStaffReview!==false||last.decision.unverifiedUrgency!==false)return hold("decision_superseded");
 return {status:"eligible_preview",revision:String(job.revision),country,to:first.caller,approvedClinicName:name.trim()};
 }catch{return hold("preflight_unavailable");}
 };
}
module.exports={createRecoveryPreflight};
