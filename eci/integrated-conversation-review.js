"use strict";
const {normalizeConversation}=require("./conversation-outcome-interpreter");
const {createConversationSafetyReview}=require("./conversation-safety-review");
const {createPatientIntentLifecycle}=require("./patient-intent-lifecycle");
const {createContactPreferenceInterpreter}=require("./contact-preference");

const INTEGRATED_VERSION="eci-integrated-review-v1";
const ACTIVE=new Set(["pending","awaiting_confirmation","awaiting_verification","uncertain"]);

// Candidate associations only. Same-turn evidence may describe multiple
// requests; never treat a turn overlap as an authenticated request binding.
function anchors(events,conversation){
  let start=0;
  for(let i=0;i<events.length;i++)if(["open","request","accept_offer","correct","reopen","renew"].includes(events[i].action))start=i;
  const revisionTurn=events[start].atTurn;
  return new Set(events.slice(start).flatMap(e=>e.evidenceTurns)
    .filter(t=>t>=revisionTurn&&conversation.turns[t-1]?.role==="patient"));
}
function candidateLinks(lifecycle,contact,conversation){
  if(!conversation||lifecycle.status!=="grounded"||contact.status!=="grounded")return [];
  return contact.preferences.filter(p=>p.state==="requested"&&!["ai_now","other_contact"].includes(p.mode)).map(p=>{
    const required=p.mode==="human_now"?"staff_help":["telephone_callback","unspecified_follow_up"].includes(p.mode)?"follow_up":null;
    const refs=anchors(p.events,conversation);
    const candidates=lifecycle.requests.filter(r=>ACTIVE.has(r.state)&&(!required||r.kind===required)&&
      [...anchors(r.events,conversation)].some(t=>refs.has(t))).map(r=>r.requestId);
    return {preferenceId:p.preferenceId,mode:p.mode,requestCandidates:candidates,
      status:candidates.length===1?"candidate":candidates.length>1?"ambiguous":"unlinked"};
  });
}
function createIntegratedConversationReview({classifyUrgency,classifyBaselineIntent,classifyLifecycle,classifyContact,timeoutMs=6000}={}){
  const safety=createConversationSafetyReview({classifyUrgency,classifyIntent:classifyBaselineIntent,timeoutMs});
  const lifecycle=createPatientIntentLifecycle({classify:classifyLifecycle,timeoutMs});
  const contact=createContactPreferenceInterpreter({classify:classifyContact,timeoutMs});
  return async input=>{
    const conversation=normalizeConversation(input);
    const s=await safety(input),l=await lifecycle(input),c=await contact(input);
    const links=candidateLinks(l,c,conversation);
    const issues=[];
    if(["unassessed","uncertain"].includes(s.safetyReview.signal)||s.safetyReview.evidence==="unverified")
      issues.push("safety_assessment_unresolved");
    if(l.status!=="grounded")issues.push("lifecycle_held");
    if(c.status!=="grounded")issues.push("contact_held");
    if(links.some(link=>link.status!=="candidate"))issues.push("contact_binding_unresolved");
    if(c.summary?.telephoneCallback==="conflicting")issues.push("conflicting_callback_preferences");
    if(c.summary?.uncertainModes.length)issues.push("contact_preference_uncertain");
    if(l.counts?.uncertain)issues.push("request_state_uncertain");
    // Baseline comparisons are diagnostics, not grounds to overwrite it.
    const baselineDisagreements=[];
    if(s.baseline.status==="validated"&&c.status==="grounded"){
      const callback=c.summary.telephoneCallback;
      if(["requested","not_requested","declined_or_withdrawn","reported_satisfied"].includes(callback)&&
        s.baseline.outcome.callbackRequested!==(callback==="requested"))baselineDisagreements.push("callbackRequested");
    }
    return {version:INTEGRATED_VERSION,status:issues.length?"hold":"observed",issues,
      baseline:s.baseline,safetyReview:s.safetyReview,lifecycle:l,contact:c,links,baselineDisagreements};
  };
}
module.exports={INTEGRATED_VERSION,createIntegratedConversationReview};
