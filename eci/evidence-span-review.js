"use strict";
// Experimental evidence transport for lifecycle/contact only. Original
// normalized conversation stays authoritative; frozen validators and
// urgency/baseline classifiers are not changed.
const {createEvidenceRefinedRequestReview}=require("./request-specific-evidence-review");
const {intentLifecycleSchema}=require("./patient-intent-lifecycle");
const {contactPreferenceSchema}=require("./contact-preference");
const VERSION="eci-evidence-span-v1",MAX_UNITS=2048,MAX_QUOTE_BYTES=600,MAX_RESPONSE_BYTES=32000,MAX_TURN_BYTES=6000,MAX_INPUT_BYTES=32000,MAX_CATALOG_BYTES=128000;
const obj=v=>v!==null&&typeof v==="object"&&!Array.isArray(v)&&Object.getPrototypeOf(v)===Object.prototype;
const exact=(v,keys)=>obj(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const strict=properties=>({type:"object",additionalProperties:false,required:Object.keys(properties),properties});
const instruction="SPAN TRANSPORT OVERRIDE: Follow prior semantic and event rules, but every evidence item is now {startId,endId}, not {turn,quote}. Select the inclusive first and last unit IDs of a contiguous passage within one turn from the supplied catalog. Never calculate offsets, copy text, omit intervening words or invent IDs. Null IDs are context only. Select the specific complete phrase that establishes each request, preference or change, including qualifiers that affect meaning. Separate independent requests/preferences even in one unpunctuated turn: distinguish a later call from a requested written reply; preserve both when both are explicitly requested, retaining their own topics. An assistant offer alone is not evidence of a patient’s acceptance. Do not guess a meaning or discard qualifiers, including negation. Avoid a span encompassing unrelated requests, or a repeated fragment without unique context. Review references must be distinct patient turns; each event reference must be from a distinct turn, include atTurn, and never refer to future turns. All original meaning, patient anchor, role, time and event identity rules still apply. If evidence cannot establish distinct meanings or scopes, do not invent references.";
// Unicode word units, not semantic guesses. Fixed locale with the local ICU
// implementation; both catalog creation and decoding run on the same host.
// All original characters (including spaces and punctuation) remain visible.
// A boundary cannot bisect a Unicode grapheme cluster.
function buildSpanCatalog(conversation){
 if(!conversation?.complete||!Array.isArray(conversation.turns)||!conversation.turns.length||conversation.turns.length>120)
  throw Error("Invalid span conversation");
 const words=new Intl.Segmenter("en",{granularity:"word"});
 const graphemes=new Intl.Segmenter("en",{granularity:"grapheme"});
 let next=1,totalUnits=0,totalBytes=0;const byId=new Map(),turns=[],source=[];
 for(const t of conversation.turns){
  if(typeof t.text!=="string"||!t.text.trim()||t.turn!==turns.length+1||!["patient","assistant"].includes(t.role))
   throw Error("Invalid span turn");
  const bytes=Buffer.byteLength(t.text,"utf8");
  if(bytes>MAX_TURN_BYTES||(totalBytes+=bytes)>MAX_INPUT_BYTES)throw Error("Span catalog exceeds bounds");
  const cuts=new Set([t.text.length,...Array.from(graphemes.segment(t.text),g=>g.index)]);
  const units=[];let start=0;
  for(const word of words.segment(t.text)){
   const end=word.index+word.segment.length;
   // If ICU word and grapheme boundaries disagree, merge adjacent pieces.
   if(!cuts.has(end))continue;
   const text=t.text.slice(start,end);
   if(++totalUnits>MAX_UNITS)throw Error("Span catalog exceeds bounds");
   const unitId=text.trim()&&Buffer.byteLength(text,"utf8")<=MAX_QUOTE_BYTES?next++:null;
   if(unitId!==null)byId.set(unitId,Object.freeze({turn:t.turn,role:t.role,start,end}));
   units.push(Object.freeze({unitId,text}));start=end;
  }
  if(start!==t.text.length)throw Error("Span catalog reconstruction mismatch");
  turns.push(Object.freeze({turn:t.turn,role:t.role,units:Object.freeze(units)}));
  source.push(t.text);
 }
 const input=Object.freeze({complete:true,turns:Object.freeze(turns)});
 if(Buffer.byteLength(JSON.stringify(input),"utf8")>MAX_CATALOG_BYTES)throw Error("Span catalog exceeds bounds");
 // Private source and ID index are used only for local decoding.
 return {input,byId,source:Object.freeze(source)};
}
function spanSchema(scope){
 const schema=scope==="lifecycle"?intentLifecycleSchema():scope==="contact"?contactPreferenceSchema():null;
 if(!schema)throw Error("Unknown reference scope");
 const meaningful=schema.properties.review.anyOf[1].properties;
 const ref=strict({startId:{type:"integer"},endId:{type:"integer"}});
 meaningful.patientEvidence.items=ref;
 meaningful.events.items.properties.evidence.items=structuredClone(ref);
 return schema;
}
function decodeSpans(value,catalog,scope){
 let count=0;
 const fail=code=>({value:null,diagnostic:{status:"rejected",code,resolvedReferences:0}});
 try{
  const serialized=typeof value==="string"?value:JSON.stringify(value);
  if(typeof serialized!=="string"||Buffer.byteLength(serialized,"utf8")>MAX_RESPONSE_BYTES)return fail("invalid_response");
  const data=JSON.parse(serialized),r=data?.review;
  if(!["lifecycle","contact"].includes(scope)||!exact(data,["review"]))return fail("invalid_response");
  if(exact(r,["state"])&&r.state==="insufficient")return {value:data,diagnostic:{status:"insufficient",code:null,resolvedReferences:0}};
  if(!exact(r,["state","patientEvidence","events"])||r.state!=="meaningful"||!Array.isArray(r.events)||r.events.length>48)return fail("invalid_response");
  function resolve(refs,atTurn,patientOnly){
   if(!Array.isArray(refs)||refs.length<1||refs.length>4)throw Error("reference_count");
   const turns=new Set();
   return refs.map(ref=>{
    if(!exact(ref,["startId","endId"])||!Number.isSafeInteger(ref.startId)||!Number.isSafeInteger(ref.endId))throw Error("reference_shape");
    const first=catalog.byId.get(ref.startId),last=catalog.byId.get(ref.endId);
    if(!first||!last)throw Error("unknown_unit");
    if(first.turn!==last.turn)throw Error("cross_turn_range");
    if(ref.startId>ref.endId||first.start>=last.end)throw Error("reversed_range");
    if(first.turn>atTurn)throw Error("future_reference");
    if(patientOnly&&first.role!=="patient")throw Error("non_patient_review_reference");
    if(turns.has(first.turn))throw Error("duplicate_turn");
    const original=catalog.source[first.turn-1],quote=original.slice(first.start,last.end);
    if(!quote.trim()||Buffer.byteLength(quote,"utf8")>MAX_QUOTE_BYTES)throw Error("range_bounds");
    // The frozen downstream projector represents literal quotes, not offsets.
    // Repeated quotes would lose the selected occurrence's identity; reject,
    // rather than selecting the first occurrence or pretending it is unique.
    if(original.indexOf(quote)!==first.start||original.indexOf(quote,first.start+1)!==-1)throw Error("repeated_range");
    turns.add(first.turn);count++;
    return {turn:first.turn,quote};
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
  const codes=["reference_count","reference_shape","unknown_unit","cross_turn_range","reversed_range","range_bounds","repeated_range","future_reference","non_patient_review_reference","duplicate_turn","invalid_event_shape_or_turn","event_turn_missing"];
  return fail(codes.includes(e?.message)?e.message:"invalid_response");
 }
}
function createEvidenceSpanReview({classifyUrgency,classifyBaselineIntent,classifyLifecycle,classifyContact,timeoutMs=6000}={}){
 if([classifyUrgency,classifyBaselineIntent,classifyLifecycle,classifyContact].some(f=>typeof f!=="function"))throw Error("Explicit reference classifiers required");
 return async input=>{
  const diagnostics={lifecycle:{status:"not_attempted",code:null,resolvedReferences:0},contact:{status:"not_attempted",code:null,resolvedReferences:0}};
  const wrap=(scope,classify)=>async args=>{
   diagnostics[scope]={status:"classifier_unavailable",code:null,resolvedReferences:0};
   const catalog=buildSpanCatalog(args.conversation);
   const raw=await classify({...args,system:args.system+"\n"+instruction,schema:spanSchema(scope),referenceInput:catalog.input});
   if(args.signal.aborted)throw Error("timeout");
   const result=decodeSpans(raw,catalog,scope);
   diagnostics[scope]=result.diagnostic;
   return result.value;
  };
  const review=createEvidenceRefinedRequestReview({classifyUrgency,classifyBaselineIntent,
   classifyLifecycle:wrap("lifecycle",classifyLifecycle),classifyContact:wrap("contact",classifyContact),timeoutMs});
  const result=await review(input);
  return {...result,evidenceSpanVersion:VERSION,referenceDiagnostics:structuredClone(diagnostics)};
 };
}
module.exports={EVIDENCE_SPAN_VERSION:VERSION,buildSpanCatalog,spanSchema,decodeSpans,createEvidenceSpanReview};
