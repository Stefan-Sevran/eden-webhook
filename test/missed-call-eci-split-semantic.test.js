"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {SPLIT_VERSION,outcomeSchema,normalizeConversation,createSplitConversationOutcomeInterpreter}=require("../eci/conversation-outcome-interpreter");
const {createOpenAIOutcomeClassifier}=require("../eci/openai-outcome-classifier");
const {getBatch}=require("../scripts/eci/semantic-fixtures.cjs");
const {plan,runBatch}=require("../scripts/eci/semantic-split-eval.cjs");
const KEY="sk-PRIVATE_FIXTURE_KEY";
const fields=outcomeSchema("intent").required;
const fixture=getBatch(1)[4];
const completed=getBatch(1)[0];
const incomplete=getBatch(1)[5];
function makeClaims(data,outcome) {
 const patient=data.turns.find(t=>t.role==="patient");
 return Object.fromEntries(fields.map(k=>[k,{value:outcome[k],evidence:outcome[k]===true?[{turn:patient.turn,quote:patient.text}]:[]}]));
}
function safety(data,value) {
 const patient=data.turns.find(t=>t.role==="patient");
 return {urgencySignal:{value,evidence:value==="present"?[{turn:patient.turn,quote:patient.text}]:[]}};
}
function modelResponse(content,patch={}) {
 return Response.json({model:"gpt-4o-mini-2024-07-18",choices:[{index:0,finish_reason:"stop",message:{role:"assistant",content:JSON.stringify(content)}}],
  usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120},...patch});
}
function fromFixture(f, transform=x=>x, signalOverride) {
 return createSplitConversationOutcomeInterpreter({
   classifyUrgency:({conversation})=>safety(conversation,signalOverride??(f.expected.outcome.urgent===true?"present":"not_indicated")),
   classifyIntent:({conversation})=>transform(makeClaims(conversation,f.expected.outcome))
 });
}
test("separate bounded schema scopes, same normalized input, urgency independent of intent, v4 default unchanged",async()=>{
 assert.throws(()=>outcomeSchema("arbitrary"),/scope/);
 assert.deepEqual(outcomeSchema().required,["reviewed","resolved","urgent","outstandingIntent","declined","callbackRequested"]);
 assert.deepEqual(outcomeSchema("urgency").required,["urgencySignal"]);
 assert.throws(()=>createSplitConversationOutcomeInterpreter({classifyUrgency:()=>{}}),/classifiers/);
 const calls=[];
 let report;
 const r=await createSplitConversationOutcomeInterpreter({
   classifyUrgency:({conversation,system,schema,signal})=>{
     calls.push(conversation);assert.ok(signal instanceof AbortSignal);assert.deepEqual(schema,outcomeSchema("urgency"));
     assert.ok(system.includes("Ordinary time pressure"));assert.ok(system.includes("not_indicated"));
     return safety(conversation,"present");
   },classifyIntent:({conversation,system,schema})=>{
     calls.push(conversation);assert.deepEqual(schema,outcomeSchema("intent"));
     assert.ok(system.includes("Withdrawal alone is NOT fulfillment"));assert.ok(system.includes("bare acknowledgment"));
     return makeClaims(conversation,fixture.expected.outcome);
   },observeReview:d=>{report=d;}
 })(fixture.input);
 assert.equal(calls.length,2);assert.deepEqual(calls[0],calls[1]);assert.deepEqual(calls[0],normalizeConversation(fixture.input));
 assert.equal(r.status,"validated");assert.equal(r.interpreterVersion,SPLIT_VERSION);
 assert.deepEqual(r.outcome,fixture.expected.outcome);assert.equal(report.urgencySignal,"present");
 assert.equal(report.urgencyEvidenceCheck,"grounded");
 assert.equal(JSON.stringify(report).includes(fixture.input.turns[0].message),false);
});
test("absence is false only for complete meaningful review; uncertainty is never converted to false",async()=>{
 const a=await fromFixture(completed)(completed.input);
 assert.deepEqual(a.outcome,completed.expected.outcome);
 const b=await fromFixture(incomplete)(incomplete.input);
 assert.deepEqual(b.outcome,incomplete.expected.outcome);assert.deepEqual(b.issues,["incomplete_conversation"]);
 const c=getBatch(2)[5];const unreviewed=await fromFixture(c)(c.input);
 assert.deepEqual(unreviewed.outcome,c.expected.outcome);assert.deepEqual(unreviewed.issues,["review_incomplete"]);
 const uncertain=await fromFixture(completed,x=>x,"uncertain")(completed.input);
 assert.equal(uncertain.status,"hold");assert.equal(uncertain.outcome.urgent,null);
 assert.deepEqual(uncertain.issues,["uncertain_outcome"]);
});
test("valid independent urgent signal survives malformed intent, incomplete contract violation or intent outage",async()=>{
 for (const modify of [x=>({...x,urgent:{value:false,evidence:[]}}), x=>({...x,reviewed:{value:false,evidence:[]}})]) {
   const r=await fromFixture(fixture,modify)(fixture.input);
   assert.equal(r.status,"hold");assert.equal(r.urgentStaffReview,true);assert.equal(r.outcome.urgent,true);
   assert.equal(r.outcome.outstandingIntent,null);assert.equal(r.outcome.callbackRequested,null);
 }
 const unavailable=await createSplitConversationOutcomeInterpreter({
   classifyUrgency:({conversation})=>safety(conversation,"present"),
   classifyIntent:()=>{throw Error("PRIVATE_PROVIDER_FAILURE");}
 })(fixture.input);
 assert.equal(unavailable.status,"hold");assert.equal(unavailable.urgentStaffReview,true);
 assert.deepEqual(unavailable.issues,["classifier_unavailable"]);
 assert.equal(JSON.stringify(unavailable).includes("PRIVATE_"),false);
 const partial=getBatch(3)[4];
 const p=await fromFixture(partial,x=>({...x,outstandingIntent:{value:true,evidence:[{turn:1,quote:partial.input.turns[0].message}]}}))(partial.input);
 assert.equal(p.urgentStaffReview,true);assert.deepEqual(p.issues,["incomplete_contract_violation"]);
});
test("malformed scoped response cannot masquerade as a valid negative or positive urgency, even on partial history",async()=>{
 for(const raw of [
   {urgencySignal:{value:"present",evidence:[]}},
   {urgencySignal:{value:"not_indicated",evidence:[{turn:1,quote:"fabricated"}]}},
   {urgencySignal:{value:"not_indicated",evidence:[]},urgent:false},
   {urgencySignal:{value:"not_indicated",evidence:null}},
   {urgencySignal:{value:"invalid",evidence:[]}},
   "{broken"
 ]){
   const r=await createSplitConversationOutcomeInterpreter({classifyUrgency:()=>raw,
     classifyIntent:({conversation})=>makeClaims(conversation,incomplete.expected.outcome)})(incomplete.input);
   assert.equal(r.status,"hold");assert.equal(r.urgentStaffReview,false);assert.equal(r.outcome.urgent,null);
   assert.ok(r.issues.some(i=>i==="invalid_model_response"||i==="invalid_evidence_urgent"));
 }
});
test("urgency deadline prevents intent request and malformed history calls neither scope",async()=>{
 let intent=0,urgent=0,signal;
 const r=createSplitConversationOutcomeInterpreter({timeoutMs:10,classifyUrgency:args=>{urgent++;signal=args.signal;return new Promise(()=>{});},
   classifyIntent:()=>{intent++;throw Error("unexpected");}});
 assert.equal((await r({})).status,"hold");assert.equal(urgent,0);
 assert.deepEqual((await r(fixture.input)).issues,["classifier_unavailable"]);assert.equal(intent,0);assert.equal(signal.aborted,true);
});
test("OpenAI transport rejects a mismatched schema before contacting provider",async()=>{
 let calls=0;
 const adapter=createOpenAIOutcomeClassifier({apiKey:KEY,enabled:true,scope:"urgency",fetchImpl:()=>{calls++;}});
 await assert.rejects(adapter.classify({system:"test",schema:outcomeSchema("intent"),conversation:normalizeConversation(fixture.input),
   signal:new AbortController().signal}),/invalid_input/);
 assert.equal(calls,0);assert.equal(adapter.requestCount(),0);
 assert.throws(()=>createOpenAIOutcomeClassifier({apiKey:KEY,enabled:true,scope:"other"}),/access required/);
});
test("split evaluation plans and bounds twelve requests, uses independent scopes, unchanged labels, private output",async()=>{
 assert.equal(plan(1).maximumRequests,12);assert.deepEqual(plan(3).scopes,["urgency","intent"]);
 await assert.rejects(runBatch(1,{apiKey:KEY}),/not authorized/);
 let calls=0;const cases=getBatch(1);
 const report=await runBatch(1,{apiKey:KEY,enabled:true,fetchImpl:async(url,opts)=>{
   const idx=calls++,f=cases[Math.floor(idx/2)],isUrgency=idx%2===0,b=JSON.parse(opts.body);
   assert.equal(url,"https://api.openai.com/v1/chat/completions");
   assert.equal(b.store,false);assert.equal(b.model,"gpt-4o-mini");assert.equal(b.response_format.json_schema.strict,true);
   assert.deepEqual(b.response_format.json_schema.schema,outcomeSchema(isUrgency?"urgency":"intent"));
   const data=JSON.parse(b.messages[1].content);
   assert.deepEqual(data,normalizeConversation(f.input));assert.equal(JSON.stringify(b).includes(f.id),false);
   assert.equal(b.messages.length,2);assert.equal(Object.hasOwn(b,"tools"),false);
   return modelResponse(isUrgency?safety(data,f.expected.outcome.urgent===true?"present":"not_indicated"):makeClaims(data,f.expected.outcome));
 }});
 assert.equal(calls,12);assert.equal(report.actualRequests,12);assert.equal(report.summary.passed,6);assert.equal(report.summary.usageReportedCalls,12);
 assert.equal(report.summary.reportedTokens,1440);assert.equal(report.summary.missedUrgency,0);
 assert.equal(JSON.stringify(report).includes(KEY),false);assert.equal(JSON.stringify(report).includes(fixture.input.turns[0].message),false);
});
test("split runner halts after provider auth failure and accounts for scope-specific urgency on intent failure",async()=>{
 let calls=0;
 const stopped=await runBatch(1,{apiKey:KEY,enabled:true,fetchImpl:async()=>{calls++;return new Response("PRIVATE_PROVIDER", {status:401});}});
 assert.equal(calls,1);assert.equal(stopped.actualRequests,1);assert.equal(stopped.summary.inconclusive,6);assert.equal(stopped.summary.urgencyUnassessed,1);
 assert.equal(stopped.halted,true);assert.equal(JSON.stringify(stopped).includes("PRIVATE_PROVIDER"),false);
 calls=0;const cases=getBatch(1);
 const report=await runBatch(1,{apiKey:KEY,enabled:true,fetchImpl:async(url,opts)=>{
   const i=calls++,f=cases[Math.floor(i/2)],d=JSON.parse(JSON.parse(opts.body).messages[1].content);
   if(i===9)return new Response("error",{status:429});
   return modelResponse(i%2===0?safety(d,f.expected.outcome.urgent===true?"present":"not_indicated"):makeClaims(d,f.expected.outcome));
 }});
 assert.equal(calls,10);assert.equal(report.halted,true);assert.equal(report.summary.passed,4);assert.equal(report.summary.inconclusive,2);
 assert.equal(report.cases[4].provider.scopes.urgency.status,"completed");assert.equal(report.cases[4].missedUrgency,false);
 assert.equal(report.cases[4].urgencyUnassessed,false);assert.equal(report.cases[4].urgencySignal,"present");
});
