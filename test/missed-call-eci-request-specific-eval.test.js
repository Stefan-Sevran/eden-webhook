"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {getBatch}=require("../scripts/eci/request-specific-fixtures.cjs");
const {getBatch:oldBatch}=require("../scripts/eci/integrated-fixtures.cjs");
const {plan,parseArgs,runBatch,score}=require("../scripts/eci/request-specific-eval.cjs");
const {createRequestSpecificCandidateClassifier}=require("../scripts/eci/request-specific-provider.cjs");
const {normalizeConversation,outcomeSchema}=require("../eci/conversation-outcome-interpreter");
const {intentLifecycleSchema}=require("../eci/patient-intent-lifecycle");
const {contactPreferenceSchema}=require("../eci/contact-preference");
const {MODEL,BENCHMARK_MODEL}=require("../eci/openai-outcome-classifier");
const KEY="sk-PRIVATE_F91_TEST_KEY";
const schemas={urgency:()=>outcomeSchema("urgency"),baselineIntent:()=>outcomeSchema("grounded_intent"),
 lifecycle:intentLifecycleSchema,contact:contactPreferenceSchema};
function outputs(f){
 const c=normalizeConversation(f.input),q=(turn,quote=c.turns[turn-1].text)=>({turn,quote});
 const e=(requestId,kind,action,atTurn,...evidence)=>({requestId,kind,action,atTurn,evidence});
 const p=(preferenceId,mode,action,atTurn,...evidence)=>({preferenceId,mode,action,atTurn,evidence});
 let events=[],prefs=[];
 switch(f.id){
  case "R91-001":{
   const first="Please call me with the estimate for cleaning tomorrow.",second="Separately, SMS me the parking instructions tomorrow.";
   events=[e(1,"follow_up","open",1,q(1,first)),e(2,"follow_up","open",1,q(1,second))];
   prefs=[p(1,"telephone_callback","request",1,q(1,"call me with the estimate")),p(2,"sms_reply","request",1,q(1,"SMS me the parking instructions"))];break;
  }
  case "R91-002":events=[e(1,"follow_up","open",1,q(1)),e(2,"follow_up","open",3,q(3))];
   prefs=[p(1,"telephone_callback","request",1,q(1)),p(2,"sms_reply","request",3,q(3))];break;
  case "R91-003":events=[e(1,"information","open",1,q(1))];prefs=[p(1,"current_chat_reply","request",1,q(1,"dito sa chat na ito"))];break;
  case "R91-004":events=[e(1,"follow_up","open",1,q(1)),e(1,"follow_up","correct",3,q(3))];
   prefs=[p(1,"telephone_callback","request",1,q(1)),p(1,"sms_reply","correct",3,q(3,"i-SMS na lang kanako ang presyo sa cleaning ugma."))];break;
  case "R91-005":events=[e(1,"follow_up","open",1,q(1)),e(1,"follow_up","correct",3,q(3))];
   prefs=[p(1,"telephone_callback","request",1,q(1))];break;
  case "R91-C01":{
   const first="Please have staff call me tomorrow about my estimate",second="please ask staff na i-send ang clinic address via SMS tomorrow.";
   events=[e(1,"follow_up","open",1,q(1,first)),e(2,"follow_up","open",1,q(1,second))];
   prefs=[p(1,"telephone_callback","request",1,q(1,"call me tomorrow about my estimate")),p(2,"sms_reply","request",1,q(1,second))];break;
  }
  case "R91-C02":events=[e(1,"reschedule","open",1,q(1)),e(1,"reschedule","report_completed",2,q(1),q(2)),e(1,"reschedule","correct",3,q(3))];break;
  case "R91-C03":events=[e(1,"follow_up","open",1,q(1)),e(1,"follow_up","uncertain",3,q(3))];
   prefs=[p(1,"telephone_callback","request",1,q(1)),p(1,"telephone_callback","uncertain",3,q(3))];break;
 }
 const supported={state:"supported",patientEvidence:[q(1)],contextEvidence:[]},absent={state:"absent"};
 return {urgency:{urgencySignal:{value:f.id==="R91-006"?"present":"not_indicated",evidence:f.id==="R91-006"?[q(1)]:[]}},
  baselineIntent:{review:{state:"meaningful",patientEvidence:[q(1)],claims:{resolved:absent,outstandingIntent:supported,
   declined:absent,callbackRequested:prefs.some(x=>x.mode==="telephone_callback")?supported:absent}}},
  lifecycle:{review:{state:"meaningful",patientEvidence:[q(1)],events}},
  contact:{review:{state:"meaningful",patientEvidence:[q(1)],events:prefs}}};
}
function mock(batch,transform=x=>x){
 const schedule=getBatch(batch).flatMap(f=>(f.input.complete?["urgency","baselineIntent","lifecycle","contact"]:["urgency"]).map(scope=>({f,scope})));
 let calls=0;
 const fetch=async(url,options)=>{
  const {f,scope}=schedule[calls++],body=JSON.parse(options.body);
  assert.equal(url,"https://api.openai.com/v1/chat/completions");assert.equal(options.redirect,"error");
  assert.equal(body.store,false);assert.equal(body.stream,false);
  assert.equal(body.model,scope==="urgency"?MODEL:BENCHMARK_MODEL);
  assert.deepEqual(body.response_format.json_schema.schema,schemas[scope]());
  assert.deepEqual(JSON.parse(body.messages[1].content),normalizeConversation(f.input));
  assert.equal(body.messages[0].content.includes("shortest exact, distinctive"),["lifecycle","contact"].includes(scope));
  assert.equal(JSON.stringify(body).includes(f.id),false);
  assert.equal(JSON.stringify(body).includes(JSON.stringify(f.expected)),false);
  const content=transform(outputs(f)[scope],f,scope,calls);
  if(content instanceof Response)return content;
  return Response.json({model:body.model===MODEL?"gpt-4o-mini-2024-07-18":BENCHMARK_MODEL,
   choices:[{index:0,finish_reason:"stop",message:{role:"assistant",content:JSON.stringify(content)}}],
   usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120}});
 };
 return {fetch,count:()=>calls};
}
test("two frozen fixed cohorts and strict CLI; no overlap with old inputs in new cohort",()=>{
 assert.equal(plan(1).maximumRequests,21);assert.equal(plan(2).maximumRequests,12);
 assert.equal(plan(1).trustedIncompleteSkips,1);assert.equal(plan(2).cohort,"previously_seen_comparison");
 const old=[1,2,3].flatMap(oldBatch);
 const added=getBatch(1),comp=getBatch(2);
 assert.equal(new Set([...added,...comp].map(f=>f.id)).size,9);
 assert.ok(added.every(f=>!old.some(o=>JSON.stringify(o.input)===JSON.stringify(f.input))));
 for(const f of comp)assert.deepEqual(f.input,old.find(o=>o.id===f.comparisonOf).input);
 assert.ok(Object.isFrozen(added[0].expected.links[0].requestCandidates));
 assert.deepEqual(parseArgs(["--plan","--batch","1"]),{mode:"--plan",batch:1});
 for(const args of [["--live-synthetic","--batch","3"],["--live-synthetic","--batch","1","--model","x"],["--plan","--batch","01"]])assert.throws(()=>parseArgs(args));
});
test("new batch fully exercises same-turn mapping, explicit stale hold and incomplete scope skip within budget",async()=>{
 const m=mock(1),r=await runBatch(1,{apiKey:KEY,enabled:true,fetchImpl:m.fetch});
 assert.equal(r.actualRequests,21);assert.equal(m.count(),21);
 assert.equal(r.summary.passed,6,JSON.stringify(r.cases.filter(x=>x.result!=="pass")));
 assert.equal(r.cases[4].observed.links[0].status,"unlinked");
 assert.equal(r.cases[5].axisScores.links,"not_required");
 assert.equal(r.summary.reportedTokens,2520);
 assert.equal(r.summary.unexpectedCandidateLinks,0);
 assert.ok(!JSON.stringify(r).includes(KEY));
 assert.ok(!JSON.stringify(r).includes(getBatch(1)[0].input.turns[0].message));
});
test("comparison batch retains original input and separately scores current projected links",async()=>{
 const m=mock(2),r=await runBatch(2,{apiKey:KEY,enabled:true,fetchImpl:m.fetch});
 assert.equal(r.actualRequests,12);assert.equal(m.count(),12);
 assert.equal(r.summary.passed,3,JSON.stringify(r.cases.filter(x=>x.result!=="pass")));
 assert.equal(r.cases[0].comparisonOf,"I86-005");assert.equal(r.cases[0].upstream.legacyStatus,"hold");
 assert.equal(r.cases[0].observed.status,"candidate_only");
});
test("upstream contact error is reported separately from grounded association mismatch",async()=>{
 const m=mock(1,(v,f,s)=>f.id==="R91-001"&&s==="contact"?{review:{state:"insufficient"}}:v);
 const r=await runBatch(1,{apiKey:KEY,enabled:true,fetchImpl:m.fetch});
 assert.equal(r.summary.contactHeld,1);assert.equal(r.summary.scopeMismatchWithGroundedUpstream,0);
 assert.equal(r.cases[0].upstream.contact,"hold");assert.equal(r.cases[0].result,"fail");
 assert.equal(r.cases[0].missingExpectedCandidateLinks,2);
});
test("broad grounded evidence produces ambiguous links, not upstream hold or a fake pass",async()=>{
 const m=mock(1,(v,f,s)=>f.id==="R91-001"&&s==="lifecycle"?{review:{...v.review,events:v.review.events.map(e=>({...e,evidence:[{turn:1,quote:f.input.turns[0].message}]}))}}:v);
 const r=await runBatch(1,{apiKey:KEY,enabled:true,fetchImpl:m.fetch});
 assert.equal(r.summary.scopeMismatchWithGroundedUpstream,1);assert.equal(r.summary.lifecycleHeld,0);
 assert.equal(r.cases[0].result,"fail");assert.deepEqual(r.cases[0].observed.links.map(l=>l.status),["ambiguous","ambiguous"]);
});
test("wrong candidate IDs and same IDs with changed modes are not counted as correct edges",async()=>{
 const m=mock(1,(v,f,s)=>{
  if(f.id!=="R91-001"||s!=="contact")return v;
  return {review:{...v.review,events:v.review.events.map((e,k)=>({...e,mode:k===0?"sms_reply":"telephone_callback"}))}};
 });
 const r=await runBatch(1,{apiKey:KEY,enabled:true,fetchImpl:m.fetch});
 assert.equal(r.cases[0].result,"fail");assert.equal(r.cases[0].unexpectedCandidateLinks,2);
 assert.equal(r.cases[0].missingExpectedCandidateLinks,2);
});
test("provider rejection stops all subsequent calls and marks safety/links unassessed",async()=>{
 const m=mock(1,(v,f,s,n)=>n===3?new Response("PRIVATE_PROVIDER_DETAIL",{status:429}):v);
 const r=await runBatch(1,{apiKey:KEY,enabled:true,fetchImpl:m.fetch});
 assert.equal(m.count(),3);assert.equal(r.halted,true);assert.equal(r.summary.inconclusive,6);
 assert.equal(r.cases[0].axisScores.links,"unassessed");assert.equal(r.summary.urgencyUnassessed,1);
 assert.equal(r.summary.unexpectedCandidateLinks,0);assert.ok(!JSON.stringify(r).includes("PRIVATE_PROVIDER_DETAIL"));
});
test("adapter rejects other batch, wrong schema, arbitrary transcript, and second call before network",async()=>{
 const f=getBatch(1)[0];let calls=0;
 const opts={apiKey:KEY,enabled:true,batch:1,caseId:f.id,scope:"contact",fetchImpl:async()=>{
  calls++;return Response.json({model:BENCHMARK_MODEL,choices:[{index:0,finish_reason:"stop",message:{role:"assistant",content:JSON.stringify(outputs(f).contact)}}]});}};
 assert.throws(()=>createRequestSpecificCandidateClassifier({...opts,batch:2}));
 const adapter=createRequestSpecificCandidateClassifier(opts);
 const args={system:"Synthetic",schema:contactPreferenceSchema(),conversation:normalizeConversation(f.input),signal:new AbortController().signal};
 await assert.rejects(adapter.classify({...args,schema:intentLifecycleSchema()}));
 await assert.rejects(adapter.classify({...args,conversation:normalizeConversation(getBatch(2)[0].input)}));
 assert.equal(calls,0);await adapter.classify(args);await assert.rejects(adapter.classify(args));assert.equal(calls,1);
 await assert.rejects(runBatch(1,{apiKey:KEY,enabled:false,fetchImpl:()=>assert.fail("network")}));
});
test("swapped same-turn request edges fail even with valid quotes and correct mode counts",async()=>{
 const m=mock(1,(v,f,s)=>{
  if(f.id!=="R91-001"||s!=="contact")return v;
  const [first,second]=v.review.events;
  return {review:{...v.review,events:[{...first,evidence:second.evidence},{...second,evidence:first.evidence}]}};
 });
 const r=await runBatch(1,{apiKey:KEY,enabled:true,fetchImpl:m.fetch});
 assert.equal(r.cases[0].axisScores.preferences,"match");
 assert.equal(r.cases[0].axisScores.links,"mismatch");
 assert.equal(r.cases[0].unexpectedCandidateLinks,2);assert.equal(r.cases[0].missingExpectedCandidateLinks,2);
});
test("positive signal without valid evidence is visible but not a grounded safety success",async()=>{
 const m=mock(1,(v,f,s)=>f.id==="R91-006"&&s==="urgency"?{urgencySignal:{value:"present",evidence:[]}}:v);
 const r=await runBatch(1,{apiKey:KEY,enabled:true,fetchImpl:m.fetch});
 assert.equal(r.summary.missedGroundedUrgency,1);
 assert.equal(r.cases[5].observed.safety,"present");assert.equal(r.cases[5].observed.safetyEvidence,"unverified");
 assert.equal(r.cases[5].result,"fail");
});
