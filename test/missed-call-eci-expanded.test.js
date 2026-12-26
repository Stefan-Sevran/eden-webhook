"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {createHash}=require("node:crypto");
const {getBatch}=require("../scripts/eci/integrated-fixtures.cjs");
const {plan,parseArgs,runBatch}=require("../scripts/eci/integrated-eval.cjs");
const {normalizeConversation,outcomeSchema}=require("../eci/conversation-outcome-interpreter");
const {intentLifecycleSchema}=require("../eci/patient-intent-lifecycle");
const {contactPreferenceSchema}=require("../eci/contact-preference");
const {MODEL,BENCHMARK_MODEL}=require("../eci/openai-outcome-classifier");
const {createIntegratedCandidateClassifier}=require("../scripts/eci/integrated-provider.cjs");
const KEY="sk-PRIVATE_EXPANDED_TEST";
const schemas={urgency:()=>outcomeSchema("urgency"),baselineIntent:()=>outcomeSchema("grounded_intent"),lifecycle:intentLifecycleSchema,contact:contactPreferenceSchema};
function outputs(f){
 const c=normalizeConversation(f.input),n=Number(f.id.slice(-3)),q=t=>({turn:t,quote:c.turns[t-1].text});
 const e=(requestId,kind,action,atTurn,...refs)=>({requestId,kind,action,atTurn,evidence:refs.map(q)});
 const p=(preferenceId,mode,action,atTurn,...refs)=>({preferenceId,mode,action,atTurn,evidence:refs.map(q)});
 let events=[],prefs=[];
 switch(n){
  case 1:events=[e(1,"information","open",1,1),e(1,"information","answer",2,1,2)];break;
  case 2:events=[e(1,"follow_up","open",1,1)];prefs=[p(1,"telephone_callback","request",1,1)];break;
  case 3:events=[e(1,"cancellation","open",1,1),e(1,"cancellation","report_completed",2,1,2)];break;
  case 4:events=[e(1,"booking","open",1,1),e(1,"booking","withdraw",3,3)];break;
  case 5:events=[e(1,"follow_up","open",1,1),e(2,"follow_up","open",1,1)];
   prefs=[p(1,"telephone_callback","request",1,1),p(2,"sms_reply","request",1,1)];break;
  case 7:events=[e(1,"reschedule","open",1,1),e(1,"reschedule","report_completed",2,1,2),e(1,"reschedule","correct",3,3)];break;
  case 8:events=[e(1,"booking","open",1,1),e(1,"booking","withdraw",3,3),e(2,"information","open",3,3),e(2,"information","answer",4,3,4)];break;
  case 9:events=[e(1,"follow_up","open",1,1)];prefs=[p(1,"telephone_callback","reject",1,1),p(2,"sms_reply","request",1,1)];break;
  case 10:events=[e(1,"information","open",1,1)];prefs=[p(1,"current_chat_reply","request",1,1)];break;
  case 11:prefs=[p(1,"telephone_callback","reject",1,1)];break;
  case 12:events=[e(1,"follow_up","open",1,1),e(1,"follow_up","uncertain",3,3)];prefs=[p(1,"telephone_callback","request",1,1),p(1,"telephone_callback","uncertain",3,3)];break;
 }
 const support={state:"supported",patientEvidence:[q(1)],contextEvidence:[]},absent={state:"absent"};
 return {urgency:{urgencySignal:{value:n===11?"present":"not_indicated",evidence:n===11?[q(1)]:[]}},
  baselineIntent:{review:{state:"meaningful",patientEvidence:[q(1)],claims:{
   resolved:[1,8].includes(n)?support:absent,outstandingIntent:[2,3,5,7,9,10,12].includes(n)?support:absent,
   declined:n===4?support:absent,callbackRequested:[2,5].includes(n)?support:absent}}},
  lifecycle:{review:{state:"meaningful",patientEvidence:[q(1)],events}},
  contact:{review:{state:"meaningful",patientEvidence:[q(1)],events:prefs}}};
}
function mock(batch,transform=v=>v){
 const schedule=getBatch(batch).flatMap(f=>(f.input.complete?["urgency","baselineIntent","lifecycle","contact"]:["urgency"]).map(scope=>({f,scope})));
 let calls=0;
 const fetch=async(url,options)=>{
  const {f,scope}=schedule[calls++],body=JSON.parse(options.body);
  assert.equal(url,"https://api.openai.com/v1/chat/completions");assert.equal(options.redirect,"error");
  assert.deepEqual(JSON.parse(body.messages[1].content),normalizeConversation(f.input));
  assert.deepEqual(body.response_format.json_schema.schema,schemas[scope]());
  assert.equal(body.model,scope==="urgency"?MODEL:BENCHMARK_MODEL);assert.equal(body.store,false);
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

test("frozen batch 1 matches the exact pre-expansion digest",()=>{
 const digest=createHash("sha256").update(JSON.stringify(getBatch(1))).digest("hex");
 assert.equal(digest,"6009b1e4020a663dece5846b535b7604a1e2403bd947b0519f185e0ec8b5707e");
 assert.equal(plan(1).maximumRequests,21);
});
test("new batches contain twelve unique fixed synthetic inputs and predeclared labels",()=>{
 const all=[1,2,3].flatMap(getBatch);
 assert.equal(new Set(all.map(f=>f.id)).size,18);
 assert.equal(new Set(all.map(f=>JSON.stringify(f.input))).size,18);
 const added=all.slice(6);assert.equal(added.length,12);
 assert.equal(added.filter(f=>f.language==="ceb").length,3);
 for(const f of added){
  assert.ok(normalizeConversation(f.input));assert.ok(Object.isFrozen(f.expected));
  assert.deepEqual(Object.keys(f.expected).sort(),["callback","links","preferences","requests","safety","safetyEvidence","status"]);
 }
 assert.equal(plan(2).maximumRequests,21);assert.equal(plan(3).maximumRequests,24);
 assert.equal(plan(2).trustedIncompleteSkips,1);assert.equal(plan(3).trustedIncompleteSkips,0);
});
test("CLI accepts only the three fixed batches; no arbitrary model, input or pay budget",()=>{
 for(const b of [1,2,3])assert.deepEqual(parseArgs(["--plan","--batch",String(b)]),{mode:"--plan",batch:b});
 for(const args of [["--plan","--batch","4"],["--plan","--batch","02"],["--live-synthetic","--batch","3","--model","x"],
  ["--live-synthetic","--batch","2","--input","x"]])assert.throws(()=>parseArgs(args));
 assert.throws(()=>getBatch("2"));assert.throws(()=>plan(4));
});
test("mock expanded batch 2 stays within 21 requests, ambiguous link is explicitly held, incomplete scopes skipped",async()=>{
 const m=mock(2),r=await runBatch(2,{apiKey:KEY,enabled:true,fetchImpl:m.fetch});
 assert.equal(r.actualRequests,21);assert.equal(m.count(),21);
 assert.equal(r.summary.passed,6,JSON.stringify(r.cases.filter(c=>c.result!=="pass")));
 assert.deepEqual(r.cases[4].observed.links,["ambiguous","ambiguous"]);
 assert.equal(r.cases[4].observed.status,"hold");
 assert.equal(r.cases[5].axisScores.requests,"not_required");
 assert.equal(r.cases[2].observed.requests[0].state,"awaiting_verification");
 assert.equal(JSON.stringify(r).includes(KEY),false);
});
test("mock expanded batch 3 stays within 24 requests; stale completion, uncertainty and safety remain separate",async()=>{
 const m=mock(3),r=await runBatch(3,{apiKey:KEY,enabled:true,fetchImpl:m.fetch});
 assert.equal(r.actualRequests,24);assert.equal(m.count(),24);
 assert.equal(r.summary.passed,6,JSON.stringify(r.cases.filter(c=>c.result!=="pass")));
 assert.deepEqual(r.cases[0].observed.requests,[{kind:"reschedule",state:"pending",revision:2}]);
 assert.deepEqual(r.cases[4].observed.requests,[]);assert.equal(r.cases[4].observed.safety,"present");
 assert.equal(r.cases[5].observed.status,"hold");assert.equal(r.cases[5].observed.callback,"uncertain");
});
test("expanded candidate adapter rejects transcripts and case IDs from other batches",async()=>{
 const f=getBatch(2)[0],c=normalizeConversation(f.input);
 assert.throws(()=>createIntegratedCandidateClassifier({apiKey:KEY,enabled:true,batch:3,caseId:f.id,scope:"contact"}));
 let calls=0;const a=createIntegratedCandidateClassifier({apiKey:KEY,enabled:true,batch:2,caseId:f.id,scope:"contact",fetchImpl:()=>{calls++;}});
 await assert.rejects(a.classify({system:"Synthetic",schema:contactPreferenceSchema(),conversation:normalizeConversation(getBatch(3)[0].input),signal:new AbortController().signal}));
 assert.equal(calls,0);assert.equal(a.requestCount(),0);
 assert.equal(c.complete,true);
});
test("systemic rejection in expanded batch stops subsequent requests and marks remaining axes unassessed",async()=>{
 const m=mock(3,(v,f,scope,n)=>n===4?new Response("SECRET_PROVIDER_DETAIL",{status:429}):v);
 const r=await runBatch(3,{apiKey:KEY,enabled:true,fetchImpl:m.fetch});
 assert.equal(r.actualRequests,4);assert.equal(r.halted,true);assert.equal(r.summary.inconclusive,6);
 assert.equal(r.cases[0].axisScores.requests,"match");assert.equal(r.cases[0].axisScores.callback,"unassessed");
 assert.equal(JSON.stringify(r).includes("SECRET_PROVIDER_DETAIL"),false);
});
