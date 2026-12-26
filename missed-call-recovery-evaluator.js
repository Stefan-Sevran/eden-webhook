"use strict";
const {createDatabaseMissedCallEvidenceReader}=require("./missed-call-permission-sources");
const {createMissedCallBookingSource}=require("./missed-call-booking-source");
const {createEciVoiceEvidenceSource}=require("./missed-call-eci-voice-source");
const {evaluateMissedCallOutcome}=require("./missed-call-outcome-safety");
// Read-only decision preview. Never completes a durable job or submits an action.
function createUnifiedRecoveryEvaluator({db,enabledCountries=[],bookingProviders={},auditCoverage,interpreterVersion,directIdentityEnabled=false}={}){
 const read=createDatabaseMissedCallEvidenceReader({db,enabledCountries,directIdentityEnabled,
 booking:createMissedCallBookingSource({db,providers:bookingProviders,auditCoverage}),
 conversation:createEciVoiceEvidenceSource({db,interpreterVersion})});
 return async function evaluate(job){
 const retry=reason=>({status:"retry",reason,decision:null});
 if(!job||typeof job!=="object")return retry("invalid_job");
 let r;
 try{r=await read(job);}catch{return retry("evidence_unavailable");}
 if(r.status!=="read")return retry(r.reason);
 const outcome=evaluateMissedCallOutcome(r.input);
 const trusted=r.input.call.correlatedAndAuthenticated===true;
 const urgent=outcome.urgentStaffReview===true;
 const unavailable=r.unavailable||[];
 let sms=outcome.sms;
 if(urgent)sms={decision:"hold",reason:"urgent_staff_review"};
 else if(sms.decision==="send"&&(!trusted||unavailable.length))sms={decision:"hold",reason:"evidence_unavailable"};
 return {status:"preview",revision:job.revision??null,identity:{accountId:r.identity.accountId,locationId:r.identity.locationId,callSid:r.identity.callSid},
 decision:{sms,urgentStaffReview:urgent&&trusted,unverifiedUrgency:urgent&&!trusted,reasons:outcome.reasons,unavailable,evidence:outcome.evidence}};
 };
}
module.exports={createUnifiedRecoveryEvaluator};
