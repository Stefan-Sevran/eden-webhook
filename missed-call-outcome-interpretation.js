"use strict";
// Normalizes already verified backend evidence. Does not authenticate events,
// interpret raw transcripts, establish consent, or verify booking records itself.
const tri=v=>typeof v==="boolean"?v:null;
function interpretMissedCallOutcome(input){
 const x=input&&typeof input==="object"?input:{};
 const call=x.call||{},clinic=x.clinic||{},contact=x.contact||{},booking=x.booking||{},conversation=x.conversation||{};
 const evidence={
 clinicEnabled:tri(clinic.enabled),optedOut:tri(contact.optedOut),contactPermitted:tri(contact.permitted),
 trusted:tri(call.correlatedAndAuthenticated),terminal:tri(call.terminal),missedCall:tri(call.missed),
 fallbackPending:tri(call.fallbackPending),staffAnswered:tri(call.staffAnswered),
 bookingConfirmed:booking.authoritative===true?tri(booking.confirmed):null,
 inquiryResolved:conversation.reviewed===true?tri(conversation.resolved):null,
 urgent:conversation.urgent===true?true:conversation.reviewed===true?tri(conversation.urgent):null,
 outcome:"unknown"
 };
 const reasons=[];
 if(evidence.trusted!==true)reasons.push("identity_unverified");
 if(evidence.urgent===true)reasons.push("urgent_staff_review");
 const reviewed=conversation.reviewed===true;
 const pending=reviewed?tri(conversation.outstandingIntent):null;
 const declined=reviewed?tri(conversation.declined):null;
 const callback=reviewed?tri(conversation.callbackRequested):null;
 if((evidence.inquiryResolved===true&&pending===true)||(declined===true&&(pending===true||callback===true))||
 (callback===true&&pending===false)||(evidence.bookingConfirmed===true&&pending===true)){
 reasons.push("conflicting_or_multiple_intents");
 }
 if(reasons.length)return {evidence:{...evidence,trusted:null},reasons,urgentStaffReview:evidence.urgent===true};
 if(evidence.bookingConfirmed===true&&pending===false)evidence.outcome="booked";
 else if(declined===true&&pending===false&&callback===false)evidence.outcome="declined";
 else if(evidence.inquiryResolved===true&&pending===false)evidence.outcome="resolved";
 else if(evidence.bookingConfirmed===false&&evidence.inquiryResolved===false&&declined===false){
 if(callback===true&&pending===true)evidence.outcome="callback_requested";
 else if(call.aiUnavailable===true&&evidence.terminal===true&&evidence.fallbackPending===false)evidence.outcome="ai_unavailable";
 else if(call.abandonedBeforeAssistance===true&&evidence.terminal===true&&evidence.fallbackPending===false)evidence.outcome="abandoned";
 else if(pending===true&&evidence.terminal===true)evidence.outcome="interrupted_unresolved";
 }
 return {evidence,reasons,urgentStaffReview:evidence.urgent===true};
}
module.exports={interpretMissedCallOutcome};
