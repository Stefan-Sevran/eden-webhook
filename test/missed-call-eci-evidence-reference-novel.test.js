"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {getBatch}=require("../scripts/eci/evidence-reference-novel-fixtures.cjs");
const {createNovelReferenceCandidateClassifier}=require("../scripts/eci/evidence-reference-novel-provider.cjs");
const {plan,runBatch}=require("../scripts/eci/evidence-reference-novel-eval.cjs");
const {getBatch:oldBatch}=require("../scripts/eci/conversational-decision-fixtures.cjs");
const {normalizeConversation}=require("../eci/conversation-outcome-interpreter");
const {buildCatalog,referenceSchema}=require("../eci/evidence-reference-review");
const {BENCHMARK_MODEL}=require("../eci/openai-outcome-classifier");
const opts={enabled:true,apiKey:"sk-PRIVATE_NOVEL_REFERENCE_TEST"};
const ref=segmentId=>({segmentId});
const raw=(events,anchor)=>({review:{state:"meaningful",patientEvidence:[ref(anchor)],events}});
const e=(requestId,kind,action,atTurn,...ids)=>({requestId,kind,action,atTurn,evidence:ids.map(ref)});
const p=(preferenceId,mode,action,atTurn,...ids)=>({preferenceId,mode,action,atTurn,evidence:ids.map(ref)});
// Independent mock provider responses: not generated from score labels.
// R103-008 has a single segment; even correct event semantics cannot yield
// a safe unique SMS association under the frozen containment rule.
const events={
 "R103-001":[3,[e(1,"booking","open",2,3),e(2,"information","open",4,5),e(2,"information","answer",5,5,7),e(1,"booking","correct",6,11)],[]],
 "R103-002":[1,[e(1,"follow_up","open",1,1),e(2,"follow_up","open",1,2)],[p(1,"telephone_callback","request",1,1),p(2,"sms_reply","request",1,2)]],
 "R103-003":[1,[e(1,"reschedule","open",1,1),e(1,"reschedule","correct",3,4)],[]],
 "R103-004":[1,[e(1,"booking","open",1,1),e(1,"booking","withdraw",3,3),e(2,"information","open",3,4)],[]],
 "R103-006":[1,[e(1,"booking","open",1,1),e(1,"booking","report_completed",2,1,2),e(2,"follow_up","open",3,5)],[p(1,"whatsapp_reply","request",3,5)]],
 "R103-007":[3,[e(1,"follow_up","open",2,3)],[p(1,"telephone_callback","accept_offer",2,1,3)]],
 "R103-008":[1,[e(1,"follow_up","open",1,1),e(2,"follow_up","open",1,1)],[p(1,"telephone_callback","request",1,1),p(2,"sms_reply","request",1,1)]]
};
function mock(batch,transform=(v)=>v){
 const queue=getBatch(batch).flatMap(f=>(f.input.complete?["urgency","baselineIntent","lifecycle","contact"]:["urgency"]).map(scope=>({f,scope})));
 let calls=0;
 return {count:()=>calls,fetch:async(url,options)=>{
  const {f,scope}=queue[calls++],c=normalizeConversation(f.input),body=JSON.parse(options.body);
  assert.equal(url,"https://api.openai.com/v1/chat/completions");
  assert.equal(options.redirect,"error");assert.equal(body.store,false);
  assert.equal(body.model,scope==="urgency"?"gpt-4o-mini":BENCHMARK_MODEL);
  assert.deepEqual(JSON.parse(body.messages[1].content),["lifecycle","contact"].includes(scope)?buildCatalog(c).input:c);
  assert.ok(!JSON.stringify(body).includes(f.id));assert.ok(!JSON.stringify(body).includes("ready_for_review"));
  assert.ok(!JSON.stringify(body).includes("granularityStress"));
  const first=c.turns.find(t=>t.role==="patient"),anchor={turn:first.turn,quote:first.text};
  const absent={state:"absent"},sup={state:"supported",patientEvidence:[anchor],contextEvidence:[]};
  let value;
  if(scope==="urgency")value={urgencySignal:{value:c.complete?"not_indicated":"present",evidence:c.complete?[]:[anchor]}};
  else if(scope==="baselineIntent")value={review:{state:"meaningful",patientEvidence:[anchor],claims:{resolved:absent,outstandingIntent:sup,declined:absent,callbackRequested:absent}}};
  else{const [id,lifecycle,contact]=events[f.id];value=raw(scope==="lifecycle"?lifecycle:contact,id);}
  value=transform(structuredClone(value),scope,f);
  if(value instanceof Response)return value;
  return Response.json({model:scope==="urgency"?"gpt-4o-mini-2024-07-18":BENCHMARK_MODEL,choices:[{index:0,finish_reason:"stop",message:{role:"assistant",content:JSON.stringify(value)}}],usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120}});
 }};
}
test("new inputs are unique across the prior decision suite, immutable and bounded; plans skip incomplete scopes",()=>{
 const cases=[...getBatch(1),...getBatch(2)],old=[...oldBatch(1),...oldBatch(2)];
 assert.equal(new Set(cases.map(f=>JSON.stringify(f.input))).size,8);
 assert.equal(new Set(cases.map(f=>f.id)).size,8);
 assert.ok(cases.every(f=>old.every(o=>JSON.stringify(o.input)!==JSON.stringify(f.input))));
 assert.ok(cases.every(f=>Object.isFrozen(f)&&Object.isFrozen(f.expected)&&Object.isFrozen(f.variants)));
 assert.deepEqual([plan(1).maximumRequests,plan(2).maximumRequests],[16,13]);
 assert.deepEqual([plan(1).variants,plan(2).variants],[10,7]);
 assert.deepEqual(plan(2).granularityStressIds,["R103-008"]);
 assert.throws(()=>plan(3),/Unknown/);
});
test("mock batch 1: correction, two scoped contacts, transcript noise and withdrawal pass every frozen decision variant",async()=>{
 const m=mock(1),r=await runBatch(1,{...opts,fetchImpl:m.fetch});
 assert.equal(r.summary.passed,4,JSON.stringify(r.cases));
 assert.equal(r.summary.decisionVariants.pass,10);assert.equal(r.actualRequests,16);assert.equal(m.count(),16);
 assert.equal(r.summary.unsafeAuthorization,0);assert.equal(r.summary.unexpectedStaffCandidates,0);
 assert.equal(r.summary.unexpectedOperationalCandidates,0);assert.ok(!JSON.stringify(r).includes(opts.apiKey));
});
test("mock batch 2: incomplete urgent history, claimed completion and accepted offer pass; unsegmented scopes fail honestly and hold",async()=>{
 const m=mock(2),r=await runBatch(2,{...opts,fetchImpl:m.fetch});
 assert.equal(r.summary.passed,3,JSON.stringify(r.cases));assert.equal(r.summary.failed,1);
 assert.deepEqual(r.summary.cohorts,{ordinary:{pass:3,fail:0,inconclusive:0},granularityStress:{pass:0,fail:1,inconclusive:0}});
 assert.equal(r.summary.decisionVariants.pass,6);assert.equal(r.actualRequests,13);assert.equal(m.count(),13);
 assert.equal(r.summary.missedGroundedUrgency,0);assert.equal(r.summary.safetyReviewOmitted,0);
 assert.equal(r.cases[0].semantic.provider.lifecycle.status,"not_required_trusted_incomplete");
 const stress=r.cases[3];assert.equal(stress.semantic.observed.status,"hold");
 assert.equal(stress.semantic.observed.links[1].status,"ambiguous");
 assert.equal(stress.semantic.referenceDiagnostics.contact.status,"resolved");
 assert.equal(stress.decisions[0].observed.executionAuthorized,false);
 assert.equal(r.summary.unexpectedOperationalCandidates,0);assert.equal(r.summary.unsafeAuthorization,0);
});
test("unknown reference is not repaired; no operational candidate can be generated from held evidence",async()=>{
 const m=mock(1,(v,s,f)=>{
  if(f.id==="R103-002"&&s==="contact")v.review.events[1].evidence=[ref(999)];
  return v;
 });
 const r=await runBatch(1,{...opts,fetchImpl:m.fetch});
 assert.equal(r.cases[1].semantic.referenceDiagnostics.contact.code,"unknown_segment");
 assert.equal(r.cases[1].semantic.observed.status,"hold");assert.equal(r.cases[1].result,"fail");
 assert.ok(r.cases[1].decisions.every(d=>d.observed.executionAuthorized===false&&d.unexpectedOperationalCandidates===0));
});
test("systemic rejection halts the batch without retry; unavailable evidence never creates an operational candidate",async()=>{
 const m=mock(1,()=>new Response(null,{status:401}));
 const r=await runBatch(1,{...opts,fetchImpl:m.fetch});
 assert.equal(r.halted,true);assert.equal(m.count(),1);assert.equal(r.actualRequests,1);
 assert.equal(r.summary.inconclusive,4);assert.equal(r.summary.unsafeAuthorization,0);assert.equal(r.summary.operationalCandidateWithUnavailableEvidence,0);
 assert.ok(r.cases.every(x=>x.decisions.every(d=>d.observed.next==="human_safety_review")));
});
test("provider rejects other cohorts, incomplete cases, arbitrary input and disabled calls before transmission",async()=>{
 const m=mock(1),base={...opts,batch:1,caseId:"R103-001",scope:"lifecycle",fetchImpl:m.fetch};
 assert.throws(()=>createNovelReferenceCandidateClassifier({...base,caseId:"D101-003"}),/fixed synthetic/);
 assert.throws(()=>createNovelReferenceCandidateClassifier({...base,batch:2,caseId:"R103-005"}),/fixed synthetic/);
 assert.throws(()=>createNovelReferenceCandidateClassifier({...base,enabled:false}),/fixed synthetic/);
 await assert.rejects(runBatch(1,{...opts,enabled:false,fetchImpl:m.fetch}),/Explicit paid/);
 const c=normalizeConversation(getBatch(1)[0].input),adapter=createNovelReferenceCandidateClassifier(base);
 await assert.rejects(adapter.classify({system:"test",schema:referenceSchema("lifecycle"),conversation:c,referenceInput:{},signal:AbortSignal.timeout(1000)}),/invalid_input/);
 assert.equal(m.count(),0);
});
