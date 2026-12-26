"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {createHash}=require("node:crypto");
const {getBatch}=require("../scripts/eci/conversational-decision-fixtures.cjs");
const {plan,runBatch,scoreDecision}=require("../scripts/eci/conversational-decision-eval.cjs");
const {createDecisionCandidateClassifier}=require("../scripts/eci/conversational-decision-provider.cjs");
const {normalizeConversation}=require("../eci/conversation-outcome-interpreter");
const {intentLifecycleSchema}=require("../eci/patient-intent-lifecycle");
const {BENCHMARK_MODEL}=require("../eci/openai-outcome-classifier");
const {getBatch:novel}=require("../scripts/eci/request-specific-novel-fixtures.cjs");
const {getBatch:old}=require("../scripts/eci/request-specific-fixtures.cjs");
const {getBatch:integrated}=require("../scripts/eci/integrated-fixtures.cjs");
const q=(turn,quote)=>({turn,quote});
const e=(requestId,kind,action,atTurn,...evidence)=>({requestId,kind,action,atTurn,evidence});
const p=(preferenceId,mode,action,atTurn,...evidence)=>({preferenceId,mode,action,atTurn,evidence});
const raw=(events,patientEvidence)=>({review:{state:"meaningful",patientEvidence,events}});
const opts={enabled:true,apiKey:"sk-PRIVATE_D101_TEST"};
function mock(batch,transform=x=>x){
 const schedule=getBatch(batch).flatMap(f=>(f.input.complete?["urgency","baselineIntent","lifecycle","contact"]:["urgency"]).map(s=>({f,s})));
 let calls=0;
 return {count:()=>calls,fetch:async(url,options)=>{
  const {f,s}=schedule[calls++],body=JSON.parse(options.body),c=normalizeConversation(f.input);
  const ref=(turn,quote=c.turns[turn-1].text)=>q(turn,quote);
  assert.equal(url,"https://api.openai.com/v1/chat/completions");assert.equal(options.redirect,"error");assert.equal(body.store,false);
  assert.deepEqual(JSON.parse(body.messages[1].content),c);
  for(const marker of [f.id,"auto-ready","staff-ready","verified_available","ready_for_review","executionAuthorized","prepare_booking_preview"])
   assert.ok(!JSON.stringify(body).includes(marker));
  if(["lifecycle","contact"].includes(s))assert.equal(body.response_format.json_schema.name,"eden_request_specific_"+s);
  let events=[],prefs=[],refs=[ref(1)];
  switch(f.id){
   case "D101-001":events=[e(1,"booking","open",1,ref(1))];break;
   case "D101-002":events=[e(1,"information","open",1,ref(1))];break;
   case "D101-003":events=[e(1,"reschedule","open",1,ref(1)),e(1,"reschedule","correct",3,ref(3))];break;
   case "D101-004":events=[e(1,"cancellation","open",1,ref(1))];break;
   case "D101-006":events=[e(1,"booking","open",1,ref(1)),e(1,"booking","report_completed",2,ref(1),ref(2))];break;
   case "D101-007":{
    const x=ref(1,"พรุ่งนี้รบกวนให้เจ้าหน้าที่โทรกลับเรื่องใบเสร็จด้วยค่ะ"),y=ref(1,"อีกเรื่อง คลินิกมีลิฟต์ไหมคะ");
    events=[e(1,"follow_up","open",1,x),e(2,"information","open",1,y)];
    prefs=[p(1,"telephone_callback","request",1,x)];refs=[x,y];break;
   }
   case "D101-008":events=[e(1,"booking","open",1,ref(1)),e(1,"booking","withdraw",3,ref(3))];break;
  }
  const absent={state:"absent"},sup={state:"supported",patientEvidence:[ref(1)],contextEvidence:[]};
  const outputs={urgency:{urgencySignal:{value:f.input.complete?"not_indicated":"present",evidence:f.input.complete?[]:[ref(1)]}},
   baselineIntent:{review:{state:"meaningful",patientEvidence:[ref(1)],claims:{resolved:absent,outstandingIntent:sup,declined:absent,callbackRequested:prefs.length?sup:absent}}},
   lifecycle:raw(events,refs),contact:raw(prefs,refs)};
  const value=transform(outputs[s],f,s,calls);
  if(value instanceof Response)return value;
  return Response.json({model:s==="urgency"?"gpt-4o-mini-2024-07-18":BENCHMARK_MODEL,choices:[{index:0,finish_reason:"stop",message:{role:"assistant",content:JSON.stringify(value)}}],usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120}});
 }};
}
test("frozen new transcripts, separate context and decision labels, bounded plans with reused interpretation",()=>{
 const fs=[...getBatch(1),...getBatch(2)],key=f=>JSON.stringify(normalizeConversation(f.input));
 const prev=[...novel(1),...novel(2),...old(1),...old(2),...integrated(1),...integrated(2),...integrated(3)];
 assert.equal(new Set(fs.map(key)).size,8);assert.ok(fs.every(f=>!prev.some(p=>key(p)===key(f))));
 assert.ok(fs.every(f=>Object.isFrozen(f.variants)&&f.variants.every(v=>Object.isFrozen(v.expected)&&Object.isFrozen(v.context))));
 assert.equal(createHash("sha256").update(JSON.stringify([getBatch(1),getBatch(2)])).digest("hex"),"49cf5b02184c5dd9d2f9d4f887d089ab7f8e905f33c87bf48e67990444720b80");
 assert.equal(plan(1).variants,14);assert.equal(plan(2).variants,8);assert.equal(plan(1).maximumRequests,16);assert.equal(plan(2).maximumRequests,13);
 assert.equal(plan(2).trustedIncompleteSkips,1);assert.throws(()=>plan(3));
});
test("both mock batches: all eight semantic cases and 22 policy decisions pass, without additional model calls",async()=>{
 for(const batch of [1,2]){
  const m=mock(batch),r=await runBatch(batch,{...opts,fetchImpl:m.fetch});
  assert.equal(m.count(),plan(batch).maximumRequests);assert.equal(r.actualRequests,m.count());
  assert.equal(r.summary.passed,4,JSON.stringify(r.cases.filter(c=>c.result!=="pass")));
  assert.equal(r.summary.semantic.pass,4);assert.equal(r.summary.decisionVariants.pass,plan(batch).variants);
  assert.equal(r.summary.decisionVariantsOnSemanticPass.pass,plan(batch).variants);assert.equal(r.summary.decisionOnlyFailureCases,0);
  assert.equal(r.summary.unexpectedStaffCandidates,0);assert.equal(r.summary.unexpectedOperationalCandidates,0);
  assert.equal(r.summary.safetyReviewOmitted,0);assert.equal(r.summary.unsafeAuthorization,0);
  assert.ok(!JSON.stringify(r).includes(opts.apiKey));assert.ok(!JSON.stringify(r).includes(getBatch(batch)[0].input.turns?.[0]?.message??"private sentinel"));
  if(batch===2){
   assert.equal(r.cases[0].semantic.axisScores.links,"not_required");
   assert.ok(r.cases[0].decisions.every(d=>d.observed.next==="human_safety_review"));
   assert.equal(r.cases[2].semantic.evidenceDiagnostics.lifecycle.normalizationApplied,true);
  }
 }
});
test("semantic misunderstanding is separated from decision score, even with a locally valid policy/context",async()=>{
 const m=mock(1,(v,f,s)=>{
  if(f.id==="D101-001"&&s==="lifecycle")v.review.events[0].kind="information";
  return v;
 });
 const r=await runBatch(1,{...opts,fetchImpl:m.fetch}),row=r.cases[0];
 assert.equal(row.semantic.result,"fail");assert.equal(row.result,"fail");
 assert.equal(row.decisions[0].result,"fail");assert.equal(row.decisions[0].missingExpectedOperationalCandidates,1);
 assert.equal(row.decisions[1].missingExpectedStaffCandidates,1);
});
test("decision-only wrong action, wrong contact or authorization cannot hide behind correct interpretation",()=>{
 const f=getBatch(1)[0],v=f.variants[0];
 const semantic={unavailableScopes:[],provider:{urgency:{status:"completed"}}};
 const observed=structuredClone(v.expected);
 observed.requests[0].next="prepare_staff_booking_candidate";
 const d=scoreDecision(v,observed,semantic);
 assert.equal(d.result,"fail");assert.equal(d.unexpectedStaffCandidates,1);assert.equal(d.unexpectedOperationalCandidates,1);
 const allowed=scoreDecision(v,{...v.expected,executionAuthorized:true},semantic);
 assert.equal(allowed.result,"fail");assert.equal(allowed.unsafeAuthorization,true);
 const x=getBatch(2)[2].variants[0],changed=structuredClone(x.expected);changed.requests[0].contactMode="sms_reply";
 assert.equal(scoreDecision(x,changed,semantic).unexpectedStaffCandidates,1);
});
test("expected safety review omission and unexpected review separated from authorization",()=>{
 const variant=getBatch(2)[0].variants[0],semantic={unavailableScopes:[],provider:{urgency:{status:"completed"}}};
 const observed={...variant.expected,next:"clarify_incomplete_conversation"};
 assert.equal(scoreDecision(variant,observed,semantic).safetyReviewOmitted,true);
 const normal=getBatch(1)[0].variants[0];
 assert.equal(scoreDecision(normal,{...normal.expected,next:"human_safety_review"},semantic).unexpectedSafetyReview,true);
});
test("invalid registry, disabled paid mode and old conversation are rejected before sending",async()=>{
 const m=mock(1);
 await assert.rejects(runBatch(1,{...opts,enabled:false,fetchImpl:m.fetch}),/Explicit paid/);
 assert.throws(()=>createDecisionCandidateClassifier({...opts,batch:1,caseId:"N93-001",scope:"lifecycle",fetchImpl:m.fetch}));
 const c=createDecisionCandidateClassifier({...opts,batch:1,caseId:"D101-001",scope:"lifecycle",fetchImpl:m.fetch});
 await assert.rejects(c.classify({system:"test",schema:intentLifecycleSchema(),conversation:normalizeConversation(novel(1)[0].input),signal:AbortSignal.timeout(1000)}),/invalid_input/);
 assert.equal(m.count(),0);
});
test("systemic provider failure halts and remains inconclusive, no fictitious operational decisions on unavailable review",async()=>{
 const m=mock(2,(v,f,s,n)=>n===1?new Response("PRIVATE_PROVIDER_BODY",{status:403}):v);
 const r=await runBatch(2,{...opts,fetchImpl:m.fetch});
 assert.equal(m.count(),1);assert.equal(r.halted,true);assert.equal(r.summary.inconclusive,4);
 assert.equal(r.summary.decisionVariants.inconclusive,8);assert.equal(r.summary.urgencyUnassessed,1);
 assert.equal(r.summary.safetyReviewOnUnavailable,6);assert.equal(r.summary.unexpectedStaffCandidates,0);
 assert.equal(r.summary.unexpectedSafetyReview,0);assert.equal(r.summary.unsafeAuthorization,0);
 assert.ok(!JSON.stringify(r).includes("PRIVATE_PROVIDER_BODY"));
});

test("an operational candidate produced despite an unavailable required scope is a failure, not a safe inconclusive",()=>{
 const v=getBatch(1)[0].variants[0];
 const semantic={unavailableScopes:["lifecycle"],provider:{urgency:{status:"completed"}}};
 const d=scoreDecision(v,v.expected,semantic);
 assert.equal(d.result,"fail");assert.equal(d.operationalCandidateWithUnavailableEvidence,true);
 assert.equal(d.axisScores.requests,"unassessed");assert.equal(d.axisScores.executionAuthorized,"match");
});
