"use strict";
const {interpretMissedCallOutcome}=require("./missed-call-outcome-interpretation");
const {decideMissedCallSms}=require("./missed-call-sms-policy");
// Pure decision boundary. Staff review is a separate output, not a notification.
// Only verified backend evidence may be supplied by the future runtime adapter.
function evaluateMissedCallOutcome(input){
 const result=interpretMissedCallOutcome(input);
 const e=result.evidence;
 const reasons=[...result.reasons];
 const urgentStaffReview=result.urgentStaffReview===true;
 let sms;
 if(e.clinicEnabled!==true)sms={decision:"skip",reason:"clinic_disabled"};
 else if(e.optedOut===true||e.contactPermitted===false)sms={decision:"skip",reason:"contact_not_permitted"};
 else if(urgentStaffReview)sms={decision:"hold",reason:"urgent_staff_review"};
 else if(reasons.includes("conflicting_or_multiple_intents"))sms={decision:"hold",reason:"conflicting_or_multiple_intents"};
 else if(e.trusted!==true)sms={decision:"hold",reason:"identity_unverified"};
 else if(e.outcome==="declined")sms={decision:"skip",reason:"patient_declined"};
 else if(e.outcome==="unknown"&&e.staffAnswered!==true)sms={decision:"hold",reason:"outcome_unknown"};
 else sms=decideMissedCallSms(e);
 return {sms,urgentStaffReview,reasons,evidence:e};
}
module.exports={evaluateMissedCallOutcome};
