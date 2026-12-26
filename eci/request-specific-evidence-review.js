"use strict";
const {createRequestSpecificReview}=require("./request-specific-review");
const EVIDENCE_REFINEMENT_VERSION="eci-request-specific-evidence-v2";
const MAX_RESPONSE_BYTES=32000,MAX_EVENTS=48,MAX_QUOTE_BYTES=600;
const object=v=>v!==null&&typeof v==="object"&&!Array.isArray(v)&&Object.getPrototypeOf(v)===Object.prototype;
const exact=(v,keys)=>object(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const PROMPT="Distinguish REVIEW evidence from EVENT evidence. review.patientEvidence establishes that the conversation is meaningful; choose one exact patient quote per distinct patient turn, usually just one sufficient quote. Never include two references to the same turn in review.patientEvidence. Independent requests in one turn belong in separate events, with distinct specific literal quotes for each event. Inside each event keep at most one quote per turn; use a single exact contiguous substring when needed. Never translate, edit, concatenate or invent quotes. Keep all event identities, corrections and temporal/role rules.";
const empty=status=>({status,reviewIssues:[],eventIssues:{},reviewRefsBefore:null,reviewRefsAfter:null,normalizationApplied:false});

// All original references must pass every structural check other than the
// review-only distinct-turn constraint. No guessed, repaired, translated or
// fuzzy quotes; no event reference is rewritten.
function inspectRefs(refs,c,atTurn,patientOnly){
 if(!Array.isArray(refs)||refs.length<1||refs.length>4)return ["reference_count"];
 const issues=new Set(),seen=new Set();
 for(const ref of refs){
  if(!exact(ref,["turn","quote"])){issues.add("reference_shape");continue;}
  if(!Number.isInteger(ref.turn)||ref.turn<1||ref.turn>c.turns.length){issues.add("turn_out_of_range");continue;}
  if(ref.turn>atTurn)issues.add("future_reference");
  if(seen.has(ref.turn))issues.add("duplicate_turn");
  seen.add(ref.turn);
  const t=c.turns[ref.turn-1];
  if(patientOnly&&t.role!=="patient")issues.add("non_patient_review_reference");
  if(typeof ref.quote!=="string"||!ref.quote.trim()||Buffer.byteLength(ref.quote,"utf8")>MAX_QUOTE_BYTES)issues.add("invalid_quote");
  else if(!t.text.includes(ref.quote))issues.add("literal_quote_mismatch");
 }
 return [...issues].sort();
}
function prepare(value,c){
 let serialized;
 try{serialized=typeof value==="string"?value:JSON.stringify(value);}catch{return {value:null,diagnostic:empty("invalid_response")};}
 if(typeof serialized!=="string"||Buffer.byteLength(serialized,"utf8")>MAX_RESPONSE_BYTES)return {value:null,diagnostic:empty("invalid_response")};
 let data;try{data=JSON.parse(serialized);}catch{return {value:serialized,diagnostic:empty("invalid_response")};}
 const r=data?.review;
 if(exact(data,["review"])&&exact(r,["state"])&&r.state==="insufficient")
  return {value:serialized,diagnostic:empty("insufficient")};
 if(!exact(data,["review"])||!exact(r,["state","patientEvidence","events"])||r.state!=="meaningful"||!Array.isArray(r.events)||r.events.length>MAX_EVENTS)
  return {value:serialized,diagnostic:empty("invalid_response")};
 const reviewIssues=inspectRefs(r.patientEvidence,c,c.turns.length,true),eventIssues={};
 for(const event of r.events){
  const codes=object(event)&&Number.isInteger(event.atTurn)&&event.atTurn>=1&&event.atTurn<=c.turns.length?
   inspectRefs(event.evidence,c,event.atTurn,false):["invalid_event_shape_or_turn"];
  for(const code of codes)eventIssues[code]=(eventIssues[code]??0)+1;
 }
 const count=Array.isArray(r.patientEvidence)?r.patientEvidence.length:null;
 const diagnostic={status:reviewIssues.length?"review_invalid":"review_valid",reviewIssues,eventIssues,
  reviewRefsBefore:count,reviewRefsAfter:count,normalizationApplied:false};
 if(reviewIssues.length===1&&reviewIssues[0]==="duplicate_turn"){
  // Each supplied quote was checked, even discarded ones. Review anchoring
  // only requires meaningful patient evidence; event quotes remain untouched.
  const seen=new Set();
  r.patientEvidence=r.patientEvidence.filter(ref=>{if(seen.has(ref.turn))return false;seen.add(ref.turn);return true;});
  diagnostic.status="review_duplicates_normalized";
  diagnostic.reviewRefsAfter=r.patientEvidence.length;diagnostic.normalizationApplied=true;
  return {value:JSON.stringify(data),diagnostic};
 }
 return {value:serialized,diagnostic};
}
function createEvidenceRefinedRequestReview({classifyUrgency,classifyBaselineIntent,classifyLifecycle,classifyContact,timeoutMs=6000}={}){
 if([classifyUrgency,classifyBaselineIntent,classifyLifecycle,classifyContact].some(f=>typeof f!=="function")||
  !Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>15000)throw Error("Explicit bounded evidence review classifiers required");
 return async input=>{
  const diagnostics={lifecycle:empty("not_attempted"),contact:empty("not_attempted")};
  const wrap=(scope,classify)=>async args=>{
   diagnostics[scope]=empty("classifier_unavailable");
   const value=await classify({...args,system:args.system+"\n"+PROMPT});
   if(args.signal.aborted)throw Error("timeout");
   const result=prepare(value,args.conversation);
   diagnostics[scope]=result.diagnostic;
   return result.value;
  };
  const review=createRequestSpecificReview({classifyUrgency,classifyBaselineIntent,
   classifyLifecycle:wrap("lifecycle",classifyLifecycle),classifyContact:wrap("contact",classifyContact),timeoutMs});
  const result=await review(input);
  // Copy before returning so any late callback cannot affect published diagnostics.
  return {...result,evidenceRefinementVersion:EVIDENCE_REFINEMENT_VERSION,evidenceDiagnostics:structuredClone(diagnostics)};
 };
}
module.exports={EVIDENCE_REFINEMENT_VERSION,createEvidenceRefinedRequestReview};
