"use strict";

// Development-only pure planner. Input must be an internal request-specific
// review plus trusted, request-revision-scoped clinic context. No provider,
// patient response, notification, booking or authorization is executed here.
const {isDeepStrictEqual:same}=require("node:util");
const {REQUEST_SPECIFIC_VERSION}=require("./request-specific-review");
const {EVIDENCE_REFINEMENT_VERSION}=require("./request-specific-evidence-review");
const {SAFETY_REVIEW_VERSION}=require("./conversation-safety-review");
const {INTENT_LIFECYCLE_VERSION}=require("./patient-intent-lifecycle");
const {CONTACT_PREFERENCE_VERSION}=require("./contact-preference");
const VERSION="eci-conversational-decision-v1";
const modes=["telephone_callback","messenger_reply","sms_reply","whatsapp_reply","webchat_reply","current_chat_reply","human_now","ai_now","unspecified_follow_up","other_contact"];
const messaging=new Set(modes.slice(1,6));
const kinds=["information","booking","reschedule","cancellation","staff_help","follow_up","other"];
const states=["pending","awaiting_confirmation","awaiting_verification","uncertain","answered","withdrawn"];
const prefStates=["requested","declined","withdrawn","uncertain","reported_satisfied"];
const id=v=>Number.isSafeInteger(v)&&v>=1&&v<=48;
const revision=id;
const obj=v=>v!==null&&typeof v==="object"&&!Array.isArray(v)&&[Object.prototype,null].includes(Object.getPrototypeOf(v));
const exact=(v,keys)=>obj(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const bounded=v=>Array.isArray(v)&&v.length<=48;
const key=(i,r)=>i+":"+r;
const validPolicy=p=>exact(p,["bookingMode","selfRescheduling"])&&["answer_only","staff_confirmed","auto_booking"].includes(p.bookingMode)&&typeof p.selfRescheduling==="boolean";
function safetyOf(s){
 const unavailable={signal:"unassessed",evidence:"unavailable",coverage:"unavailable",reviewRequired:true,reason:"assessment_unavailable"};
 if(!obj(s)||s.version!==SAFETY_REVIEW_VERSION||!["complete_history","partial_history","unavailable"].includes(s.coverage))return unavailable;
 const expected={
  grounded_positive:["present","grounded",true],
  positive_not_grounded:["present","unverified",true],
  meaning_uncertain:["uncertain","unverified",true],
  no_signal_in_supplied_history:["not_indicated","checked",false],
  assessment_unavailable:["unassessed","unavailable",true]
 };
 const rule=Object.hasOwn(expected,s.reason)?expected[s.reason]:null;
 if(!rule||!same(rule,[s.signal,s.evidence,s.reviewRequired])||(s.coverage==="unavailable"&&!s.reviewRequired))return unavailable;
 return {signal:s.signal,evidence:s.evidence,coverage:s.coverage,reviewRequired:s.reviewRequired,reason:s.reason};
}
function validateGrounded(r){
 if(!obj(r)||r.version!==REQUEST_SPECIFIC_VERSION||r.evidenceRefinementVersion!==EVIDENCE_REFINEMENT_VERSION||
  !["candidate_only","hold"].includes(r.status)||!Array.isArray(r.issues)||
  (r.status==="candidate_only")!==(r.issues.length===0))return null;
 const l=r.integrated?.lifecycle,c=r.integrated?.contact;
 if(l?.version!==INTENT_LIFECYCLE_VERSION||c?.version!==CONTACT_PREFERENCE_VERSION||
  l.status!=="grounded"||c.status!=="grounded"||!bounded(l.requests)||!bounded(c.preferences)||!bounded(r.links)||!bounded(r.requests))return null;
 const rs=new Map(),ps=new Map();
 for(const v of l.requests){
  if(!obj(v)||!id(v.requestId)||rs.has(v.requestId)||!revision(v.revision)||!kinds.includes(v.kind)||!states.includes(v.state)||
   (v.state==="answered"&&v.kind!=="information"))return null;
  rs.set(v.requestId,v);
 }
 for(const v of c.preferences){
  if(!obj(v)||!id(v.preferenceId)||ps.has(v.preferenceId)||!revision(v.revision)||!modes.includes(v.mode)||!prefStates.includes(v.state))return null;
  ps.set(v.preferenceId,v);
 }
 const phone=[...ps.values()].filter(p=>p.mode==="telephone_callback").map(p=>p.state);
 const positive=phone.includes("requested"),uncertain=phone.includes("uncertain"),negative=phone.includes("declined")||phone.includes("withdrawn");
 const callback=positive&&(uncertain||negative)?"conflicting":positive?"requested":uncertain?"uncertain":
  negative?"declined_or_withdrawn":phone.includes("reported_satisfied")?"reported_satisfied":"not_requested";
 if(c.summary?.telephoneCallback!==callback)return null;
 const seen=new Set(),byRequest=new Map();
 for(const link of r.links){
  const pref=ps.get(link?.preferenceId);
  if(!pref||seen.has(pref.preferenceId)||link.preferenceRevision!==pref.revision||link.mode!==pref.mode||link.state!==pref.state||
   !["candidate","ambiguous","uncertain","unlinked","not_scoped"].includes(link.status)||!bounded(link.requestCandidates))return null;
  seen.add(pref.preferenceId);
  const unscoped=["ai_now","other_contact"].includes(pref.mode);
  if(unscoped!==(link.status==="not_scoped"))return null;
  const n=link.requestCandidates.length;
  if((link.status==="candidate"||link.status==="uncertain")&&n!==1||
   link.status==="ambiguous"&&n<2||["unlinked","not_scoped"].includes(link.status)&&n!==0||
   link.status==="candidate"&&link.evidence!=="contained_patient_spans")return null;
  const targets=new Set();
  for(const ref of link.requestCandidates){
   const target=rs.get(ref?.requestId);
   if(!target||targets.has(target.requestId)||target.revision!==ref.requestRevision||["answered","withdrawn"].includes(target.state)||
    (pref.mode==="human_now"&&target.kind!=="staff_help")||
    (["telephone_callback","unspecified_follow_up"].includes(pref.mode)&&target.kind!=="follow_up"))return null;
   targets.add(target.requestId);
   if(link.status==="candidate"){
    const list=byRequest.get(target.requestId)??[];
    list.push({preferenceId:pref.preferenceId,preferenceRevision:pref.revision,mode:pref.mode,state:pref.state});
    byRequest.set(target.requestId,list);
   }
  }
 }
 if(seen.size!==ps.size)return null;
 const expected=[...rs.values()].map(v=>({requestId:v.requestId,requestRevision:v.revision,kind:v.kind,state:v.state,contactPreferences:byRequest.get(v.requestId)??[]}));
 if(!same(expected,r.requests))return null;
 const unresolved=r.links.filter(x=>!["candidate","not_scoped"].includes(x.status)).map(x=>x.preferenceId);
 if(!same(unresolved,r.unresolvedPreferenceIds))return null;
 // Do not allow a forged candidate_only status to hide an actual hold.
 if(r.status==="candidate_only"&&(unresolved.length||expected.some(x=>x.state==="uncertain")||
  [...ps.values()].some(x=>x.state==="uncertain")||c.summary?.telephoneCallback==="conflicting"||
  !["observed","hold"].includes(r.integrated.status)||
  !Array.isArray(r.integrated.issues)||r.integrated.issues.some(x=>x!=="contact_binding_unresolved")))return null;
 return expected;
}
function contextMap(context,requests){
 if(!bounded(context))return null;
 const result=new Map(),known=new Map(requests.map(r=>[key(r.requestId,r.requestRevision),r]));
 for(const c of context){
  if(!exact(c,["requestId","requestRevision","knowledge","details"])||!id(c.requestId)||!revision(c.requestRevision)||
   !["not_checked","verified_available","unavailable"].includes(c.knowledge)||!["not_checked","missing","ready_for_review"].includes(c.details))return null;
  const k=key(c.requestId,c.requestRevision);
  if(result.has(k)||!known.has(k))return null; // Reject stale/unknown context; never migrate consent or facts.
  result.set(k,c);
 }
 return result;
}
const terminal=r=>["answered","withdrawn"].includes(r.state);
function decision(r,policy,context,blocked){
 const result=(next,reason,contactMode=null)=>({requestId:r.requestId,requestRevision:r.requestRevision,kind:r.kind,state:r.state,next,reason,contactMode});
 if(r.state==="withdrawn")return result("no_action","request_withdrawn");
 if(r.state==="answered")return result("no_action","information_already_answered");
 if(blocked)return result("hold_for_clarification","request_review_held");
 if(r.state==="awaiting_verification")return result("verify_existing_outcome","completion_not_verified");
 if(r.state==="awaiting_confirmation")return result("check_pending_confirmation","confirmation_not_verified");
 const prefs=r.contactPreferences;
 const active=prefs.filter(p=>p.state==="requested"),negative=prefs.filter(p=>["declined","withdrawn"].includes(p.state));
 if(active.length>1||active.some(p=>negative.some(n=>n.mode===p.mode)))return result("clarify_contact_preference","multiple_or_conflicting_modes");
 const mode=active[0]?.mode??null;
 const knowledge=context?.knowledge??"not_checked",details=context?.details??"not_checked";
 if(r.kind==="information"){
  // A negative scoped contact preference is not a grant to use that channel.
  // Do not turn that negative into a global preference for another request.
  if(!mode&&negative.length)return result("clarify_contact_preference","negative_preference_without_alternative");
  if(knowledge==="not_checked")return result("consult_clinic_knowledge","information_not_checked");
  if(knowledge==="unavailable")return result("clarify_or_offer_staff_help","verified_answer_unavailable");
  if(mode&&messaging.has(mode))return result("prepare_information_reply","verified_knowledge_available",mode);
  if(mode)return result("clarify_contact_preference","unsupported_information_contact");
  return result("answer_from_verified_knowledge","verified_knowledge_available");
 }
 if(r.kind==="follow_up"){
  if(!mode||mode==="unspecified_follow_up")return result("clarify_contact_preference","no_specific_requested_mode");
  if(mode==="telephone_callback")return result("prepare_callback_candidate","explicit_scoped_callback",mode);
  if(messaging.has(mode))return result("prepare_follow_up_reply","explicit_scoped_reply",mode);
  return result("clarify_contact_preference","unsupported_follow_up_mode");
 }
 if(r.kind==="staff_help"){
  if(mode==="human_now")return result("prepare_staff_help_candidate","explicit_immediate_staff_request",mode);
  return result("clarify_contact_preference","immediate_contact_not_confirmed");
 }
 if(["booking","reschedule","cancellation"].includes(r.kind)){
  if(policy.bookingMode==="answer_only")return result("explain_booking_policy","clinic_answer_only");
  if(details!=="ready_for_review")return result("collect_missing_details","details_not_verified");
  if(r.kind==="cancellation")return result("prepare_staff_cancellation_candidate","cancellation_staff_policy");
  if(r.kind==="reschedule"){
   if(policy.bookingMode==="auto_booking"&&policy.selfRescheduling)return result("prepare_reschedule_preview","self_reschedule_enabled");
   return result("prepare_staff_reschedule_candidate","staff_reschedule_policy");
  }
  if(policy.bookingMode==="auto_booking")return result("prepare_booking_preview","auto_booking_mode");
  return result("prepare_staff_booking_candidate","staff_confirmation_mode");
 }
 return result("clarify_request","unsupported_request_kind");
}
function planConversationalDecision(review,policy,context=[]){
 const safety=safetyOf(review?.integrated?.safetyReview);
 const finish=(status,next,reason,requests=[])=>({version:VERSION,status,next,reason,safety,requests,executionAuthorized:false});
 // Even a truncated or otherwise malformed review must preserve a positive
 // or uncertain safety signal. This is a review recommendation, not a page.
 if(safety.reviewRequired)return finish("hold","human_safety_review",safety.reason);
 if(safety.coverage!=="complete_history")return finish("hold","clarify_incomplete_conversation","partial_history");
 const requests=validateGrounded(review);
 if(!requests)return finish("hold","clarify_conversation","grounded_review_unavailable");
 if(!validPolicy(policy))return finish("hold","verify_clinic_policy","policy_unavailable_or_invalid");
 const facts=contextMap(context,requests);
 if(!facts)return finish("hold","verify_request_context","context_unavailable_or_invalid");
 // All-terminal histories do not create a new staff task even if an old
 // withdrawn preference remains unlinked. Preserve global hold separately.
 const blocked=review.status!=="candidate_only";
 const decisions=requests.map(r=>decision(r,policy,facts.get(key(r.requestId,r.requestRevision)),blocked));
 if(blocked)return finish("hold",requests.every(terminal)?"no_action":"clarify_conversation","upstream_review_held",decisions);
 if(!requests.length||requests.every(terminal))return finish("no_action","no_action","no_active_request",decisions);
 return finish("candidate_only","review_request_decisions","grounded_candidates_only",decisions);
}
module.exports={CONVERSATIONAL_DECISION_VERSION:VERSION,planConversationalDecision};
