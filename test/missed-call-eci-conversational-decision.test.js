"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {planConversationalDecision:plan}=require("../eci/conversational-decision");
const {createEvidenceRefinedRequestReview,EVIDENCE_REFINEMENT_VERSION}=require("../eci/request-specific-evidence-review");
const {REQUEST_SPECIFIC_VERSION}=require("../eci/request-specific-review");
const {SAFETY_REVIEW_VERSION}=require("../eci/conversation-safety-review");
const {INTENT_LIFECYCLE_VERSION}=require("../eci/patient-intent-lifecycle");
const {CONTACT_PREFERENCE_VERSION}=require("../eci/contact-preference");
const policy=(bookingMode="auto_booking",selfRescheduling=true)=>({bookingMode,selfRescheduling});
const safety=(signal="not_indicated",evidence="checked",reason="no_signal_in_supplied_history",coverage="complete_history",reviewRequired=false)=>
 ({version:SAFETY_REVIEW_VERSION,signal,evidence,reason,coverage,reviewRequired});
const req=(requestId,kind,state="pending",revision=1)=>({requestId,kind,state,revision});
const pref=(preferenceId,mode,state="requested",revision=1)=>({preferenceId,mode,state,revision});
const context=(requestId=1,requestRevision=1,knowledge="not_checked",details="not_checked")=>({requestId,requestRevision,knowledge,details});
const ready=(requestId=1,revision=1)=>context(requestId,revision,"not_checked","ready_for_review");
function review(requests=[],preferences=[],links=[],{issues=[],s=safety(),callback}={}){
 const phone=preferences.filter(p=>p.mode==="telephone_callback").map(p=>p.state);
 const positive=phone.includes("requested"),uncertain=phone.includes("uncertain"),negative=phone.includes("declined")||phone.includes("withdrawn");
 callback??=positive&&(uncertain||negative)?"conflicting":positive?"requested":uncertain?"uncertain":
  negative?"declined_or_withdrawn":phone.includes("reported_satisfied")?"reported_satisfied":"not_requested";
 const bound=requests.map(r=>({requestId:r.requestId,requestRevision:r.revision,kind:r.kind,state:r.state,
  contactPreferences:links.filter(l=>l.status==="candidate"&&l.requestCandidates[0].requestId===r.requestId).map(l=>({
   preferenceId:l.preferenceId,preferenceRevision:l.preferenceRevision,mode:l.mode,state:l.state}))}));
 return {version:REQUEST_SPECIFIC_VERSION,evidenceRefinementVersion:EVIDENCE_REFINEMENT_VERSION,status:issues.length?"hold":"candidate_only",issues,
  requests:bound,links,unresolvedPreferenceIds:links.filter(l=>!["candidate","not_scoped"].includes(l.status)).map(l=>l.preferenceId),
  integrated:{status:issues.length?"hold":"observed",issues:[],safetyReview:s,
   lifecycle:{version:INTENT_LIFECYCLE_VERSION,status:"grounded",requests},
   contact:{version:CONTACT_PREFERENCE_VERSION,status:"grounded",preferences,summary:{telephoneCallback:callback}}}};
}
function link(p,r,status="candidate"){
 return {preferenceId:p.preferenceId,preferenceRevision:p.revision,mode:p.mode,state:p.state,status,
  requestCandidates:r?[{requestId:r.requestId,requestRevision:r.revision}]:[],evidence:status==="candidate"?"contained_patient_spans":"no_distinct_match"};
}
const steps=r=>r.requests.map(x=>x.next);
test("safety review always precedes policy and operational context, even with absent request evidence",()=>{
 for(const s of [safety("present","grounded","grounded_positive","partial_history",true),
  safety("present","unverified","positive_not_grounded","complete_history",true),
  safety("uncertain","unverified","meaning_uncertain","complete_history",true),
  safety("unassessed","unavailable","assessment_unavailable","unavailable",true)]){
  const r=plan({integrated:{safetyReview:s}},null,null);
  assert.equal(r.next,"human_safety_review");assert.equal(r.status,"hold");assert.equal(r.safety.reason,s.reason);
  assert.equal(r.executionAuthorized,false);assert.deepEqual(r.requests,[]);
 }
});
test("missing, mismatched or malformed safety cannot silently become nonurgent",()=>{
 for(const s of [null,safety("present","checked","no_signal_in_supplied_history"),safety("not_indicated","checked","no_signal_in_supplied_history","unavailable")]){
  assert.equal(plan(review([req(1,"booking")],[],[],{s}),policy(),[ready()]).next,"human_safety_review");
 }
 assert.equal(plan({},policy()).next,"human_safety_review");
 assert.equal(plan({integrated:{safetyReview:null}},policy()).next,"human_safety_review");
});
test("partial transcript without signal holds without automatically forwarding to staff",()=>{
 const r=plan(review([],[],[],{s:safety("not_indicated","checked","no_signal_in_supplied_history","partial_history")}),policy());
 assert.equal(r.next,"clarify_incomplete_conversation");assert.equal(r.safety.reviewRequired,false);assert.equal(r.executionAuthorized,false);
});
test("verified knowledge first; missing knowledge never invents an answer or automatically escalates",()=>{
 const r=review([req(1,"information")]);
 assert.deepEqual(steps(plan(r,policy())),["consult_clinic_knowledge"]);
 assert.deepEqual(steps(plan(r,policy(),[context(1,1,"verified_available")])),["answer_from_verified_knowledge"]);
 assert.deepEqual(steps(plan(r,policy(),[context(1,1,"unavailable")])),["clarify_or_offer_staff_help"]);
});
test("AI-now preference not scoped to a request does not initiate human handoff",()=>{
 const p=pref(1,"ai_now"),r=review([req(1,"information")],[p],[link(p,null,"not_scoped")]);
 assert.deepEqual(steps(plan(r,policy(),[context(1,1,"verified_available")])),["answer_from_verified_knowledge"]);
});
test("independent answered inquiry and booking remain separate; contact not invented",()=>{
 const r=review([req(1,"information","answered"),req(2,"booking")]);
 assert.deepEqual(steps(plan(r,policy("staff_confirmed"),[ready(2)])),["no_action","prepare_staff_booking_candidate"]);
 assert.equal(plan(r,policy("staff_confirmed"),[ready(2)]).requests[1].contactMode,null);
});
test("booking modes, readiness and cancellation policy explicit; never executes even ready candidates",()=>{
 for(const [mode,next] of [["answer_only","explain_booking_policy"],["staff_confirmed","prepare_staff_booking_candidate"],["auto_booking","prepare_booking_preview"]]){
  const out=plan(review([req(1,"booking")]),policy(mode),[ready()]);
  assert.deepEqual(steps(out),[next]);assert.equal(out.executionAuthorized,false);
 }
 assert.deepEqual(steps(plan(review([req(1,"booking")]),policy())),["collect_missing_details"]);
 assert.deepEqual(steps(plan(review([req(1,"cancellation")]),policy(),[ready()])),["prepare_staff_cancellation_candidate"]);
 assert.deepEqual(steps(plan(review([req(1,"cancellation")]),policy("answer_only"),[ready()])),["explain_booking_policy"]);
});
test("self reschedule is explicit and only automatic in the selected mode; stale context held",()=>{
 const r=review([req(1,"reschedule","pending",2)]);
 assert.deepEqual(steps(plan(r,policy(),[ready(1,2)])),["prepare_reschedule_preview"]);
 assert.deepEqual(steps(plan(r,policy("auto_booking",false),[ready(1,2)])),["prepare_staff_reschedule_candidate"]);
 assert.deepEqual(steps(plan(r,policy("staff_confirmed"),[ready(1,2)])),["prepare_staff_reschedule_candidate"]);
 assert.equal(plan(r,policy(),[ready(1,1)]).next,"verify_request_context");
 assert.deepEqual(steps(plan(r,policy())),["collect_missing_details"]);
});
test("unverified completion or pending confirmation must not generate duplicate bookings",()=>{
 const r=review([req(1,"booking","awaiting_verification"),req(2,"reschedule","awaiting_confirmation")]);
 assert.deepEqual(steps(plan(r,policy(),[ready(1),ready(2)])),["verify_existing_outcome","check_pending_confirmation"]);
});
test("explicit withdrawals and terminal conversations never cause routine handoff, even with unresolved old preference",()=>{
 const p=pref(1,"whatsapp_reply","withdrawn"),r=review([req(1,"follow_up","withdrawn")],[p],[link(p,null,"unlinked")],{issues:["request_specific_scope_unresolved"]});
 const out=plan(r,policy());assert.equal(out.status,"hold");assert.equal(out.next,"no_action");assert.deepEqual(steps(out),["no_action"]);
 assert.equal(plan(review([req(1,"information","answered")]),policy()).status,"no_action");
 assert.equal(plan(review(),policy()).status,"no_action");
});
test("two distinct follow-ups get only their current-revision explicit modes",()=>{
 const a=req(1,"follow_up"),b=req(2,"follow_up","pending",2),p=pref(1,"telephone_callback"),q=pref(2,"whatsapp_reply","requested",2);
 const out=plan(review([a,b],[p,q],[link(p,a),link(q,b)],{callback:"requested"}),policy());
 assert.deepEqual(out.requests.map(x=>[x.requestId,x.requestRevision,x.next,x.contactMode]),[
  [1,1,"prepare_callback_candidate","telephone_callback"],[2,2,"prepare_follow_up_reply","whatsapp_reply"]]);
 assert.equal(out.executionAuthorized,false);
});
test("immediate human request, later unspecified follow-up and rejected callback distinguished",()=>{
 const a=req(1,"staff_help"),b=req(2,"follow_up"),c=req(3,"follow_up");
 const p=pref(1,"human_now"),q=pref(2,"unspecified_follow_up"),z=pref(3,"telephone_callback","declined");
 const out=plan(review([a,b,c],[p,q,z],[link(p,a),link(q,b),link(z,c)]),policy());
 assert.deepEqual(steps(out),["prepare_staff_help_candidate","clarify_contact_preference","clarify_contact_preference"]);
});
test("multiple active distinct modes for one request are clarified; known information reply respects selected mode",()=>{
 const a=req(1,"information"),p=pref(1,"sms_reply"),q=pref(2,"messenger_reply");
 assert.deepEqual(steps(plan(review([a],[p,q],[link(p,a),link(q,a)]),policy(),[context(1,1,"verified_available")])),["clarify_contact_preference"]);
 const out=plan(review([a],[q],[link(q,a)]),policy(),[context(1,1,"verified_available")]);
 assert.deepEqual(steps(out),["prepare_information_reply"]);assert.equal(out.requests[0].contactMode,"messenger_reply");
});
test("candidate-only status cannot launder unresolved links, stale revisions or fabricated projected preferences",()=>{
 const a=req(1,"follow_up","pending",2),p=pref(1,"telephone_callback");
 const r=review([a],[p],[link(p,a)]);
 for(const alter of [
  x=>x.links[0].requestCandidates[0].requestRevision=1,
  x=>x.requests[0].contactPreferences[0].mode="sms_reply",
  x=>x.links[0].evidence="inconclusive_spans",
  x=>{x.links[0].status="uncertain";x.unresolvedPreferenceIds=[1];x.requests[0].contactPreferences=[];},
  x=>x.integrated.contact.summary.telephoneCallback="conflicting",
  x=>x.integrated.issues=["safety_assessment_unresolved"]
 ]){
  const v=structuredClone(r);alter(v);
  assert.equal(plan(v,policy()).next,"clarify_conversation");
 }
});
test("upstream holds block positive actions, but keep closed requests quiet",()=>{
 const a=req(1,"information","answered"),b=req(2,"booking"),r=review([a,b],[],[],{issues:["request_specific_scope_unresolved"]});
 const out=plan(r,policy(),[ready(2)]);
 assert.equal(out.status,"hold");assert.deepEqual(steps(out),["no_action","hold_for_clarification"]);
});
test("missing or invalid explicit clinic policy and duplicated, foreign or malformed context fail closed",()=>{
 const r=review([req(1,"booking")]);
 for(const p of [undefined,{},policy("invalid"),{...policy(),automatic:true}])assert.equal(plan(r,p).next,"verify_clinic_policy");
 for(const facts of [[ready(),ready()],[ready(2)],null,[{...ready(),text:"private"}]])assert.equal(plan(r,policy(),facts).next,"verify_request_context");
});
test("planner consumes actual refined review, keeps original review immutable, and omits transcript or raw values",async()=>{
 const text="Please call me tomorrow about the estimate.",a={turn:1,quote:text},input={channel:"voice",complete:true,turns:[{role:"user",message:text}]};
 const absent={state:"absent"},sup={state:"supported",patientEvidence:[a],contextEvidence:[]};
 const raw=events=>({review:{state:"meaningful",patientEvidence:[a],events}});
 const classify=createEvidenceRefinedRequestReview({
  classifyUrgency:async()=>({urgencySignal:{value:"not_indicated",evidence:[]}}),
  classifyBaselineIntent:async()=>({review:{state:"meaningful",patientEvidence:[a],claims:{resolved:absent,outstandingIntent:sup,declined:absent,callbackRequested:sup}}}),
  classifyLifecycle:async()=>raw([{requestId:1,kind:"follow_up",action:"open",atTurn:1,evidence:[a]}]),
  classifyContact:async()=>raw([{preferenceId:1,mode:"telephone_callback",action:"request",atTurn:1,evidence:[a]}])
 });
 const r=await classify(input),before=structuredClone(r),out=plan(r,policy());
 assert.equal(r.status,"candidate_only");assert.deepEqual(steps(out),["prepare_callback_candidate"]);
 assert.deepEqual(r,before);assert.ok(!JSON.stringify(out).includes(text));assert.equal(out.executionAuthorized,false);
});

test("negative request-specific information preference does not become permission to send or answer in that mode",()=>{
 const a=req(1,"information"),b=req(2,"information"),p=pref(1,"current_chat_reply","declined");
 const r=review([a,b],[p],[link(p,a)]);
 const out=plan(r,policy(),[context(1,1,"verified_available"),context(2,1,"verified_available")]);
 assert.deepEqual(steps(out),["clarify_contact_preference","answer_from_verified_knowledge"]);
 assert.equal(out.requests[0].contactMode,null);
});
