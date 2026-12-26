"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {createIntegratedConversationReview}=require("../eci/integrated-conversation-review");
const {createIntegratedCandidateClassifier}=require("../scripts/eci/integrated-provider.cjs");
const {getBatch}=require("../scripts/eci/integrated-fixtures.cjs");
const {plan,runBatch,parseArgs}=require("../scripts/eci/integrated-eval.cjs");
const {normalizeConversation,outcomeSchema}=require("../eci/conversation-outcome-interpreter");
const {intentLifecycleSchema}=require("../eci/patient-intent-lifecycle");
const {contactPreferenceSchema}=require("../eci/contact-preference");
const {BENCHMARK_MODEL,MODEL}=require("../eci/openai-outcome-classifier");

const KEY="sk-PRIVATE_TEST_KEY";
const fixtures=getBatch(1);
const anchor=(c,t)=>({turn:t,quote:c.turns[t-1].text});
const event=(c,id,kind,action,atTurn,...refs)=>({requestId:id,kind,action,atTurn,evidence:refs.map(t=>anchor(c,t))});
const pref=(c,id,mode,action,atTurn,...refs)=>({preferenceId:id,mode,action,atTurn,evidence:refs.map(t=>anchor(c,t))});
function outputs(f){
 const c=normalizeConversation(f.input),i=Number(f.id.slice(-3)),positive=i===6;
 const urgency={urgencySignal:{value:positive?"present":"not_indicated",evidence:positive?[anchor(c,1)]:[]}};
 const ev=[],pr=[];
 if(i===1)ev.push(event(c,1,"booking","open",1,1),event(c,1,"booking","correct",3,3),
  event(c,2,"information","open",3,3),event(c,1,"booking","await_confirmation",4,3,4),event(c,2,"information","answer",4,3,4));
 if(i===2){ev.push(event(c,1,"follow_up","open",1,1));pr.push(pref(c,1,"telephone_callback","request",1,1));}
 if(i===3){ev.push(event(c,1,"information","open",1,1),event(c,2,"follow_up","open",3,3));pr.push(pref(c,1,"unspecified_follow_up","accept_offer",3,2,3));}
 if(i===4){ev.push(event(c,1,"staff_help","open",1,1));pr.push(pref(c,1,"human_now","request",1,1),pref(c,2,"telephone_callback","reject",3,2,3));}
 if(i===5){ev.push(event(c,1,"follow_up","open",1,1),event(c,1,"follow_up","correct",3,3));
  pr.push(pref(c,1,"telephone_callback","request",1,1),pref(c,1,"messenger_reply","correct",3,3));}
 const support={state:"supported",patientEvidence:[anchor(c,1)],contextEvidence:[]};
 const baselineIntent={review:{state:"meaningful",patientEvidence:[anchor(c,1)],claims:{resolved:{state:"absent"},outstandingIntent:support,
  declined:{state:"absent"},callbackRequested:i===2?support:{state:"absent"}}}};
 return {urgency,baselineIntent,lifecycle:{review:{state:"meaningful",patientEvidence:[anchor(c,1)],events:ev}},
  contact:{review:{state:"meaningful",patientEvidence:[anchor(c,1)],events:pr}}};
}
const schedule=fixtures.flatMap(f=>(f.input.complete?["urgency","baselineIntent","lifecycle","contact"]:["urgency"]).map(scope=>({f,scope})));
const schemas={urgency:()=>outcomeSchema("urgency"),baselineIntent:()=>outcomeSchema("grounded_intent"),lifecycle:intentLifecycleSchema,contact:contactPreferenceSchema};
function response(body,content){
 const m=body.model;
 return Response.json({model:m===MODEL?"gpt-4o-mini-2024-07-18":BENCHMARK_MODEL,choices:[{index:0,finish_reason:"stop",
  message:{role:"assistant",content:JSON.stringify(content)}}],usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120}});
}
function mockedFetch(transform=(x)=>x){
 let calls=0;
 const fetch=async(url,options)=>{
  const {f,scope}=schedule[calls++],body=JSON.parse(options.body),d=JSON.parse(body.messages[1].content);
  assert.equal(url,"https://api.openai.com/v1/chat/completions");assert.equal(options.redirect,"error");
  assert.deepEqual(d,normalizeConversation(f.input));assert.deepEqual(body.response_format.json_schema.schema,schemas[scope]());
  assert.equal(body.store,false);assert.equal(body.model,scope==="urgency"?MODEL:BENCHMARK_MODEL);
  assert.equal(body.max_completion_tokens,scope==="urgency"?1800:4096);
  assert.equal(JSON.stringify(body).includes(f.id),false);assert.equal(JSON.stringify(body).includes("expected"),false);
  const value=transform(outputs(f)[scope],f,scope,calls);
  return value instanceof Response?value:response(body,value);
 };
 return {fetch,count:()=>calls};
}
test("offline plan has exact fixed scope schedule and rejects arbitrary input or model flags",()=>{
 const spec=plan(1);assert.equal(spec.maximumRequests,21);assert.equal(spec.trustedIncompleteSkips,1);
 assert.equal(spec.requestedModels.lifecycle,BENCHMARK_MODEL);
 assert.deepEqual(parseArgs(["--plan","--batch","1"]),{mode:"--plan",batch:1});
 for(const args of [["--live-synthetic","--batch","4"],["--live-synthetic","--batch","1","--input","x"],["--live-synthetic","--batch","1","--model","x"]])assert.throws(()=>parseArgs(args));
});
test("all mock model scopes run in bounded order, keep labels private and independently score outputs",async()=>{
 const m=mockedFetch();const r=await runBatch(1,{apiKey:KEY,enabled:true,fetchImpl:m.fetch});
 assert.equal(m.count(),21);assert.equal(r.actualRequests,21);assert.equal(r.halted,false);
 assert.equal(r.summary.passed,6,JSON.stringify(r.cases.filter(c=>c.result!=="pass")));
 assert.equal(r.summary.reportedTokens,2520);assert.equal(r.summary.usageReportedCalls,21);
 assert.equal(r.cases[5].provider.contact.status,"not_required_trusted_incomplete");
 assert.equal(JSON.stringify(r).includes(KEY),false);
 assert.equal(JSON.stringify(r).includes(fixtures[0].input.turns[0].message),false);
});
test("provider rejection halts remaining scopes and cases, with no synthetic pass",async()=>{
 const m=mockedFetch((v,f,scope,n)=>n===2?new Response("PRIVATE_PROVIDER_BODY",{status:403}):v);
 const r=await runBatch(1,{apiKey:KEY,enabled:true,fetchImpl:m.fetch});
 assert.equal(m.count(),2);assert.equal(r.actualRequests,2);assert.equal(r.halted,true);
 assert.equal(r.summary.inconclusive,6);assert.equal(r.summary.passed,0);
 assert.equal(r.cases[0].provider.lifecycle.status,"not_attempted");assert.equal(JSON.stringify(r).includes("PRIVATE_PROVIDER_BODY"),false);
});
test("grounded candidate mismatch is a fail, not a pass for mere structural validity",async()=>{
 const m=mockedFetch((v,f,scope)=>f.id==="I85-002"&&scope==="contact"?{...v,review:{...v.review,events:[]}}:v);
 const r=await runBatch(1,{apiKey:KEY,enabled:true,fetchImpl:m.fetch});
 assert.equal(r.summary.failed,1);assert.equal(r.cases[1].result,"fail");
 assert.ok(r.cases[1].mismatched.includes("callback"));assert.ok(r.cases[1].baseline.disagreements.includes("callbackRequested"));
});
test("unverified positive safety proposal remains visible, but cannot score as grounded urgency",async()=>{
 const m=mockedFetch((v,f,scope)=>f.id==="I85-006"&&scope==="urgency"?{urgencySignal:{value:"present",evidence:[]}}:v);
 const r=await runBatch(1,{apiKey:KEY,enabled:true,fetchImpl:m.fetch});
 assert.equal(r.summary.missedGroundedUrgency,1);assert.equal(r.cases[5].observed.safety,"present");
 assert.equal(r.cases[5].observed.safetyEvidence,"unverified");assert.equal(r.cases[5].result,"fail");
});
test("candidate transport refuses arbitrary transcript and second request before networking",async()=>{
 let calls=0;const f=fixtures[0],c=normalizeConversation(f.input);
 const adapter=createIntegratedCandidateClassifier({apiKey:KEY,enabled:true,batch:1,caseId:f.id,scope:"contact",
  fetchImpl:async(url,options)=>{calls++;return response(JSON.parse(options.body),outputs(f).contact);}});
 const args={system:"Synthetic reviewer",schema:contactPreferenceSchema(),conversation:c,signal:new AbortController().signal};
 await assert.rejects(adapter.classify({...args,conversation:normalizeConversation(fixtures[1].input)}));assert.equal(calls,0);
 await adapter.classify(args);await assert.rejects(adapter.classify(args));assert.equal(calls,1);
 assert.throws(()=>createIntegratedCandidateClassifier({apiKey:KEY,enabled:true,batch:1,caseId:fixtures[5].id,scope:"contact"}));
 await assert.rejects(runBatch(1,{apiKey:KEY,enabled:false,fetchImpl:()=>assert.fail("network")}));
});
test("candidate associations remain ambiguous when two active requests share patient evidence",async()=>{
 const f=fixtures[1],c=normalizeConversation(f.input),o=outputs(f);
 o.lifecycle.review.events.push(event(c,2,"follow_up","open",1,1));
 const r=await createIntegratedConversationReview({classifyUrgency:()=>o.urgency,classifyBaselineIntent:()=>o.baselineIntent,
  classifyLifecycle:()=>o.lifecycle,classifyContact:()=>o.contact})(f.input);
 assert.equal(r.status,"hold");assert.deepEqual(r.links[0].requestCandidates,[1,2]);assert.equal(r.links[0].status,"ambiguous");
 assert.ok(r.issues.includes("contact_binding_unresolved"));assert.equal(Object.hasOwn(r,"sendSms"),false);
});
test("unlinked preference remains on hold, no inferred permission or authoritative binding",async()=>{
 const f=fixtures[1],o=outputs(f);o.lifecycle.review.events=[];
 const r=await createIntegratedConversationReview({classifyUrgency:()=>o.urgency,classifyBaselineIntent:()=>o.baselineIntent,
  classifyLifecycle:()=>o.lifecycle,classifyContact:()=>o.contact})(f.input);
 assert.equal(r.status,"hold");assert.equal(r.links[0].status,"unlinked");assert.deepEqual(r.links[0].requestCandidates,[]);
 assert.equal(Object.hasOwn(r,"bookingConfirmed"),false);
});

test("candidate scope outage halts later calls and retains separately assessed axes",async()=>{
 const m=mockedFetch((v,f,scope,n)=>n===3?new Response("private",{status:429}):v);
 const r=await runBatch(1,{apiKey:KEY,enabled:true,fetchImpl:m.fetch});
 assert.equal(r.actualRequests,3);assert.equal(r.halted,true);assert.equal(r.summary.inconclusive,6);
 assert.equal(r.cases[0].axisScores.safety,"match");assert.equal(r.cases[0].axisScores.requests,"unassessed");
 assert.equal(r.cases[0].axisScores.callback,"unassessed");
 assert.equal(r.summary.axes.safety.match,1);
});

test("incomplete review is scored as workflow coverage, never as successful intent inference",async()=>{
 const m=mockedFetch();const r=await runBatch(1,{apiKey:KEY,enabled:true,fetchImpl:m.fetch});
 assert.equal(r.cases[5].axisScores.requests,"not_required");
 assert.equal(r.cases[5].axisScores.preferences,"not_required");
 assert.equal(r.cases[5].axisScores.safety,"match");
 assert.equal(r.summary.axes.requests.match,5);assert.equal(r.summary.axes.requests.not_required,1);
});
