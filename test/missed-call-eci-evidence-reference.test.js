"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {buildCatalog,referenceSchema,decodeReferences,createEvidenceReferenceReview}=require("../eci/evidence-reference-review");
const {normalizeConversation}=require("../eci/conversation-outcome-interpreter");
const {getBatch,createReferenceCandidateClassifier}=require("../scripts/eci/evidence-reference-provider.cjs");
const {plan,runBatch}=require("../scripts/eci/evidence-reference-eval.cjs");
const {BENCHMARK_MODEL}=require("../eci/openai-outcome-classifier");
const ref=segmentId=>({segmentId});
const raw=(events,patientEvidence=[ref(1)])=>({review:{state:"meaningful",patientEvidence,events}});
const e=(requestId,kind,action,atTurn,...evidence)=>({requestId,kind,action,atTurn,evidence});
const p=(preferenceId,mode,action,atTurn,...evidence)=>({preferenceId,mode,action,atTurn,evidence});
const opts={enabled:true,apiKey:"sk-PRIVATE_REFERENCE_TEST"};
test("catalog retains exact UTF-8 text, roles and distinct Thai and Tagalog segments; no content invented",()=>{
 for(const batch of [1,2]){
  const c=normalizeConversation(getBatch(batch)[0].input),cat=buildCatalog(c);
  for(const [i,t] of cat.input.turns.entries()){
   assert.equal(t.segments.map(s=>s.text).join(""),c.turns[i].text);
   for(const s of t.segments)if(s.segmentId!==null)assert.equal(cat.byId.get(s.segmentId).quote,s.text.trim());
  }
 }
 assert.equal(buildCatalog(normalizeConversation(getBatch(2)[0].input)).input.turns[0].segments.length,3);
});
test("unknown, fabricated, future, assistant-review and duplicate references rejected without repair",()=>{
 const cat=buildCatalog(normalizeConversation(getBatch(1)[0].input)),s="lifecycle";
 for(const [value,code] of [
  [raw([],[ref(999)]),"unknown_segment"],
  [raw([],[{segmentId:1,quote:"fake"}]),"reference_shape"],
  [raw([],[ref(2)]),"non_patient_review_reference"],
  [raw([e(1,"reschedule","open",1,ref(3))]),"future_reference"],
  [raw([],[ref(1),ref(1)]),"duplicate_turn"],
  [raw([e(1,"reschedule","correct",3,ref(1))]),"event_turn_missing"]
 ]){
  const x=decodeReferences(value,cat,s);assert.equal(x.value,null);assert.equal(x.diagnostic.code,code);
 }
});
test("overlong evidence not selectable and overfragmented histories fail closed",()=>{
 const c=text=>normalizeConversation({channel:"voice",complete:true,turns:[{role:"user",message:text}]});
 assert.equal(buildCatalog(c("a".repeat(601))).input.turns[0].segments[0].segmentId,null);
 assert.throws(()=>buildCatalog(c("A. ".repeat(513))),/bounds/);
});
function mock(batch,transform=x=>x){
 const f=getBatch(batch)[0],c=normalizeConversation(f.input),cat=buildCatalog(c);
 const scope=["urgency","baselineIntent","lifecycle","contact"];let calls=0;
 return {count:()=>calls,fetch:async(url,options)=>{
  const s=scope[calls++],body=JSON.parse(options.body);
  assert.equal(url,"https://api.openai.com/v1/chat/completions");assert.equal(body.store,false);
  assert.deepEqual(JSON.parse(body.messages[1].content),["lifecycle","contact"].includes(s)?cat.input:c);
  assert.ok(!JSON.stringify(body).includes(f.id));assert.ok(!JSON.stringify(body).includes("ready_for_review"));
  let events=[],prefs=[];
  if(batch===1){events=[e(1,"reschedule","open",1,ref(1)),e(1,"reschedule","correct",3,ref(3))];}
  else{events=[e(1,"follow_up","open",1,ref(1)),e(2,"information","open",1,ref(3))];prefs=[p(1,"telephone_callback","request",1,ref(1))];}
  const absent={state:"absent"},sup={state:"supported",patientEvidence:[{turn:1,quote:c.turns[0].text}],contextEvidence:[]};
  const values={urgency:{urgencySignal:{value:"not_indicated",evidence:[]}},baselineIntent:{review:{state:"meaningful",patientEvidence:sup.patientEvidence,claims:{resolved:absent,outstandingIntent:sup,declined:absent,callbackRequested:absent}}},lifecycle:raw(events),contact:raw(prefs)};
  const value=transform(values[s],s);
  return Response.json({model:s==="urgency"?"gpt-4o-mini-2024-07-18":BENCHMARK_MODEL,choices:[{index:0,finish_reason:"stop",message:{role:"assistant",content:JSON.stringify(value)}}],usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120}});
 }};
}
test("focused comparison both mock runs pass original validators and unchanged planner with four requests each",async()=>{
 for(const batch of [1,2]){
  const m=mock(batch),r=await runBatch(batch,{...opts,fetchImpl:m.fetch});
  assert.equal(r.summary.passed,1,JSON.stringify(r.cases));assert.equal(r.summary.decisionVariants.pass,plan(batch).variants);
  assert.equal(m.count(),4);assert.equal(r.cases[0].semantic.referenceDiagnostics.lifecycle.status,"resolved");
  assert.ok(!JSON.stringify(r).includes(opts.apiKey));
 }
});
test("valid reference with wrong event semantics or invalid segment still cannot pass frozen validation",async()=>{
 for(const [transform,code] of [
  [(v,s)=>{if(s==="lifecycle")v.review.events[1].evidence=[ref(999)];return v;},"unknown_segment"],
  [(v,s)=>{if(s==="lifecycle")v.review.events[1].action="reopen";return v;},null]
 ]){
  const m=mock(1,transform),r=await runBatch(1,{...opts,fetchImpl:m.fetch});
  assert.equal(r.summary.failed,1);assert.equal(r.cases[0].semantic.referenceDiagnostics.lifecycle.code,code);
  assert.equal(r.summary.unexpectedOperationalCandidates,0);
 }
});
test("provider rejects mismatching catalog before sending",async()=>{
 const c=normalizeConversation(getBatch(1)[0].input),m=mock(1);
 const adapter=createReferenceCandidateClassifier({...opts,batch:1,caseId:"D101-003",scope:"lifecycle",fetchImpl:m.fetch});
 await assert.rejects(adapter.classify({system:"test",schema:referenceSchema("lifecycle"),conversation:c,referenceInput:{},signal:AbortSignal.timeout(1000)}),/invalid_input/);
 assert.equal(m.count(),0);
});
test("selecting the same segment for two independent requests does not resolve ambiguous contact association",async()=>{
 const m=mock(2,(v,s)=>{
  if(s==="lifecycle")v.review.events[1].evidence=[ref(1)];
  return v;
 });
 const r=await runBatch(2,{...opts,fetchImpl:m.fetch});
 // Only the compatible follow-up kind can link a telephone preference, so
 // change the second request kind too to force genuine ambiguous scope.
 assert.equal(r.cases[0].semantic.referenceDiagnostics.lifecycle.status,"resolved");
 const n=mock(2,(v,s)=>{
  if(s==="lifecycle"){v.review.events[1].evidence=[ref(1)];v.review.events[1].kind="follow_up";}
  return v;
 });
 const a=await runBatch(2,{...opts,fetchImpl:n.fetch});
 assert.equal(a.summary.failed,1);assert.equal(a.cases[0].semantic.observed.links[0].status,"ambiguous");assert.equal(a.summary.unexpectedOperationalCandidates,0);
});
