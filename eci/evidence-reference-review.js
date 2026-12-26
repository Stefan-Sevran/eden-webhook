"use strict";
// Experimental evidence transport for lifecycle/contact only. Original
// normalized conversation stays authoritative; frozen validators and
// urgency/baseline classifiers are not changed.
const {createEvidenceRefinedRequestReview}=require("./request-specific-evidence-review");
const {intentLifecycleSchema}=require("./patient-intent-lifecycle");
const {contactPreferenceSchema}=require("./contact-preference");
const VERSION="eci-evidence-reference-v1",MAX_SEGMENTS=512,MAX_QUOTE_BYTES=600,MAX_RESPONSE_BYTES=32000;
const obj=v=>v!==null&&typeof v==="object"&&!Array.isArray(v)&&Object.getPrototypeOf(v)===Object.prototype;
const exact=(v,keys)=>obj(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const strict=properties=>({type:"object",additionalProperties:false,required:Object.keys(properties),properties});
const instruction="REFERENCE TRANSPORT OVERRIDE: Follow the prior semantic/event rules, but every evidence item is now {segmentId}, not {turn,quote}. Select IDs from the supplied reference catalog. Do not copy original text or compute IDs. Pick the specific segment establishing each event; never use the same segment for unrelated requests merely because it is nearby. Review evidence must reference distinct patient turns; event evidence must reference distinct turns, include the event's atTurn, and never refer to future turns. The original turn and role are supplied in the catalog. Unselectable segments (null ID) remain context only. If usable evidence is unavailable, do not invent a reference. All previous meaning, role, time and event-identity constraints still apply.";
// Punctuation-boundary cuts preserve exact substrings, not guessed semantic
// clauses. No fuzzy matching, translation, normalization or rewriting.
// Long spans remain visible as unselectable context.
function buildCatalog(conversation){
 if(!conversation?.complete||!Array.isArray(conversation.turns)||!conversation.turns.length||conversation.turns.length>120)
  throw Error("Invalid reference conversation");
 let next=1,totalSegments=0;const byId=new Map(),turns=[];
 for(const t of conversation.turns){
  if(typeof t.text!=="string"||t.turn!==turns.length+1||!["patient","assistant"].includes(t.role))throw Error("Invalid reference turn");
  const pieces=[];let start=0;
  // Split after punctuation followed by whitespace/end, or CJK sentence
  // punctuation, and at line breaks. Do not split Thai grapheme clusters.
  const boundary=/[.!?;,]+(?=\s|$)|[。！？；，]+|\r?\n|(?<=\p{Script=Thai})[ \t]+(?=\p{Script=Thai})/gu;
  for(const m of t.text.matchAll(boundary)){
   const end=m.index+m[0].length;pieces.push(t.text.slice(start,end));start=end;
  }
  if(start<t.text.length)pieces.push(t.text.slice(start));
  totalSegments+=pieces.length;if(totalSegments>MAX_SEGMENTS)throw Error("Reference catalog exceeds bounds");
  const segments=[];
  for(const text of pieces){
   const quote=text.trim();
   const segmentId=quote&&Buffer.byteLength(quote,"utf8")<=MAX_QUOTE_BYTES&&next<=MAX_SEGMENTS?next++:null;
   if(segmentId!==null)byId.set(segmentId,{turn:t.turn,role:t.role,quote});
   // Include original whitespace and long context without alteration.
   segments.push(Object.freeze({segmentId,text}));
  }
  turns.push(Object.freeze({turn:t.turn,role:t.role,segments:Object.freeze(segments)}));
 }
 return {input:Object.freeze({complete:true,turns:Object.freeze(turns)}),byId};
}
function referenceSchema(scope){
 const schema=scope==="lifecycle"?intentLifecycleSchema():scope==="contact"?contactPreferenceSchema():null;
 if(!schema)throw Error("Unknown reference scope");
 const meaningful=schema.properties.review.anyOf[1].properties;
 const ref=strict({segmentId:{type:"integer"}});
 meaningful.patientEvidence.items=ref;
 meaningful.events.items.properties.evidence.items=structuredClone(ref);
 return schema;
}
function decodeReferences(value,catalog,scope){
 let count=0;
 const fail=code=>({value:null,diagnostic:{status:"rejected",code,resolvedReferences:0}});
 try{
  const serialized=typeof value==="string"?value:JSON.stringify(value);
  if(typeof serialized!=="string"||Buffer.byteLength(serialized,"utf8")>MAX_RESPONSE_BYTES)return fail("invalid_response");
  const data=JSON.parse(serialized),r=data?.review;
  if(!exact(data,["review"]))return fail("invalid_response");
  if(exact(r,["state"])&&r.state==="insufficient")return {value:data,diagnostic:{status:"insufficient",code:null,resolvedReferences:0}};
  if(!exact(r,["state","patientEvidence","events"])||r.state!=="meaningful"||!Array.isArray(r.events)||r.events.length>48)return fail("invalid_response");
  function resolve(refs,atTurn,patientOnly){
   if(!Array.isArray(refs)||refs.length<1||refs.length>4)throw Error("reference_count");
   const turns=new Set();
   return refs.map(ref=>{
    if(!exact(ref,["segmentId"])||!Number.isSafeInteger(ref.segmentId))throw Error("reference_shape");
    const target=catalog.byId.get(ref.segmentId);
    if(!target)throw Error("unknown_segment");
    if(target.turn>atTurn)throw Error("future_reference");
    if(patientOnly&&target.role!=="patient")throw Error("non_patient_review_reference");
    if(turns.has(target.turn))throw Error("duplicate_turn");
    turns.add(target.turn);count++;
    return {turn:target.turn,quote:target.quote};
   });
  }
  const patientEvidence=resolve(r.patientEvidence,catalog.input.turns.length,true);
  const events=r.events.map(e=>{
   const keys=scope==="lifecycle"?["requestId","kind","action","atTurn","evidence"]:["preferenceId","mode","action","atTurn","evidence"];
   if(!exact(e,keys)||!Number.isInteger(e.atTurn)||e.atTurn<1||e.atTurn>catalog.input.turns.length)throw Error("invalid_event_shape_or_turn");
   const evidence=resolve(e.evidence,e.atTurn,false);
   if(!evidence.some(ref=>ref.turn===e.atTurn))throw Error("event_turn_missing");
   return {...e,evidence};
  });
  // Original frozen fold still checks every event, patient anchor,
  // transition, review reference, and exact literal span.
  return {value:{review:{state:"meaningful",patientEvidence,events}},diagnostic:{status:"resolved",code:null,resolvedReferences:count}};
 }catch(e){
  const codes=["reference_count","reference_shape","unknown_segment","future_reference","non_patient_review_reference","duplicate_turn","invalid_event_shape_or_turn","event_turn_missing"];
  return fail(codes.includes(e?.message)?e.message:"invalid_response");
 }
}
function createEvidenceReferenceReview({classifyUrgency,classifyBaselineIntent,classifyLifecycle,classifyContact,timeoutMs=6000}={}){
 if([classifyUrgency,classifyBaselineIntent,classifyLifecycle,classifyContact].some(f=>typeof f!=="function"))throw Error("Explicit reference classifiers required");
 return async input=>{
  const diagnostics={lifecycle:{status:"not_attempted",code:null,resolvedReferences:0},contact:{status:"not_attempted",code:null,resolvedReferences:0}};
  const wrap=(scope,classify)=>async args=>{
   diagnostics[scope]={status:"classifier_unavailable",code:null,resolvedReferences:0};
   const catalog=buildCatalog(args.conversation);
   const raw=await classify({...args,system:args.system+"\n"+instruction,schema:referenceSchema(scope),referenceInput:catalog.input});
   if(args.signal.aborted)throw Error("timeout");
   const result=decodeReferences(raw,catalog,scope);
   diagnostics[scope]=result.diagnostic;
   return result.value;
  };
  const review=createEvidenceRefinedRequestReview({classifyUrgency,classifyBaselineIntent,
   classifyLifecycle:wrap("lifecycle",classifyLifecycle),classifyContact:wrap("contact",classifyContact),timeoutMs});
  const result=await review(input);
  return {...result,evidenceReferenceVersion:VERSION,referenceDiagnostics:structuredClone(diagnostics)};
 };
}
module.exports={EVIDENCE_REFERENCE_VERSION:VERSION,buildCatalog,referenceSchema,decodeReferences,createEvidenceReferenceReview};
