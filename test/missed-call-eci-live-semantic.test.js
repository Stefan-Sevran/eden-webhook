"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {MODEL,MAX_COMPLETION_TOKENS,createOpenAIOutcomeClassifier}=require("../eci/openai-outcome-classifier");
const {outcomeSchema,createConversationOutcomeInterpreter,normalizeConversation}=require("../eci/conversation-outcome-interpreter");
const {getBatch}=require("../scripts/eci/semantic-fixtures.cjs");
const {plan,score,summarize,runBatch,parseArgs}=require("../scripts/eci/semantic-eval.cjs");
const KEY="sk-PRIVATE_FIXTURE_KEY";
const sample=getBatch(1)[0];
const validEnvelope=(content,patch={})=>({model:"gpt-4o-mini-2024-07-18",choices:[{
  index:0,finish_reason:"stop",message:{role:"assistant",content,refusal:null}
}],usage:{prompt_tokens:100,completion_tokens:50,total_tokens:150},...patch});
function mockClaims(normalized,outcome) {
 const patient=normalized.turns.find(t=>t.role==="patient");
 return Object.fromEntries(Object.entries(outcome).map(([field,value])=>[field,{value,evidence:value===true?[{turn:patient.turn,quote:patient.text}]:[]}]));
}
function fixtureAdapter(fetchImpl,extra={}) {
 const observations=[];
 const adapter=createOpenAIOutcomeClassifier({apiKey:KEY,enabled:true,maxRequests:1,fetchImpl,
    observe:v=>observations.push(v),...extra});
 const interpret=createConversationOutcomeInterpreter({classify:adapter.classify});
 return {adapter,interpret,observations};
}
test("explicit live opt-in, private key and maximum bounded request budget required",()=>{
 for(const opts of [{},{apiKey:KEY},{apiKey:"not-key",enabled:true},{apiKey:KEY,enabled:true,maxRequests:7},
  {apiKey:KEY,enabled:true,maxRequests:0},{apiKey:"sk-\nkey",enabled:true}])
  assert.throws(()=>createOpenAIOutcomeClassifier(opts),/access required/);
});
test("uses one fixed endpoint, structured schema, no storage request, no tool calls or hidden scenario labels",async()=>{
 const {adapter,interpret,observations}=fixtureAdapter(async(url,options)=>{
  assert.equal(url,"https://api.openai.com/v1/chat/completions");
  assert.equal(options.method,"POST");assert.equal(options.redirect,"error");
  assert.equal(options.headers.Authorization,"Bearer "+KEY);assert.ok(options.signal instanceof AbortSignal);
  const body=JSON.parse(options.body);
  assert.equal(body.model,MODEL);assert.equal(body.store,false);assert.equal(body.n,1);
  assert.equal(body.max_completion_tokens,MAX_COMPLETION_TOKENS);assert.equal(body.stream,false);
  assert.deepEqual(body.response_format.json_schema.schema,outcomeSchema());
  assert.equal(body.response_format.json_schema.strict,true);assert.equal(Object.hasOwn(body,"tools"),false);
  assert.equal(body.messages.length,2);assert.equal(body.messages[0].role,"system");assert.equal(body.messages[1].role,"user");
  const data=JSON.parse(body.messages[1].content);
  assert.deepEqual(data,normalizeConversation(sample.input));
  assert.equal(JSON.stringify(body).includes(sample.id),false);
  assert.equal(JSON.stringify(body).includes("PRIVATE_"),false);
  return Response.json(validEnvelope(JSON.stringify(mockClaims(data,sample.expected.outcome))));
 });
 const result=await interpret({...sample.input,tenant:"PRIVATE_TENANT",caller:"PRIVATE_CALLER"});
 assert.equal(result.status,"validated");assert.deepEqual(result.outcome,sample.expected.outcome);
 assert.deepEqual(observations[0],{status:"completed",httpStatus:200,model:"gpt-4o-mini-2024-07-18",
    usage:{inputTokens:100,outputTokens:50,totalTokens:150}});
 assert.equal(adapter.requestCount(),1);
 const blocked=await interpret(sample.input);assert.equal(blocked.status,"hold");
 assert.equal(adapter.requestCount(),1);assert.equal(observations.at(-1).status,"budget_exhausted");
});
test("explicit refusal and incomplete response never enter the semantic validator as a successful review",async()=>{
 for(const [patch,status] of [
  [{choices:[{index:0,finish_reason:"stop",message:{role:"assistant",refusal:"PRIVATE_REFUSAL",content:null}}]},"refused"],
  [{choices:[{index:0,finish_reason:"length",message:{role:"assistant",content:"PRIVATE_PARTIAL"}}]},"incomplete_response"],
  [{choices:[{index:0,finish_reason:"content_filter",message:{role:"assistant",content:""}}]},"incomplete_response"]
 ]){
  const {interpret,observations,adapter}=fixtureAdapter(async()=>Response.json(validEnvelope("{}",patch)));
  const r=await interpret(sample.input);assert.equal(r.status,"hold");assert.equal(observations[0].status,status);
  assert.equal(adapter.requestCount(),1);assert.equal(JSON.stringify({r,observations}).includes("PRIVATE_"),false);
 }
});
test("unexpected model, multiple results, tools, oversized response, malformed JSON and invalid envelope hold",async()=>{
 for(const response of [
  ()=>Response.json(validEnvelope("{}",{model:"evil-provider"})),
  ()=>Response.json(validEnvelope("{}",{choices:[]})),
  ()=>Response.json(validEnvelope("{}",{choices:[{index:0,finish_reason:"stop",message:{role:"assistant",content:"{}",tool_calls:[{id:"X"}]}}]})),
  ()=>new Response("x".repeat(66000),{status:200}),
  ()=>new Response("{broken",{status:200}),
  ()=>Response.json(null)
 ]){
  const {interpret,observations}=fixtureAdapter(async()=>response());
  assert.equal((await interpret(sample.input)).status,"hold");assert.equal(observations[0].status,"invalid_response");
 }
});
test("provider HTTP error and transport errors are sanitized, never retried",async()=>{
 for(const [transport,status,httpStatus] of [
  [async()=>new Response("PRIVATE_AUTH_ERROR",{status:401}),"provider_rejected",401],
  [async()=>new Response("PRIVATE_RATE_ERROR",{status:429}),"provider_rejected",429],
  [async()=>{throw Error("PRIVATE_NETWORK_ERROR");},"transport_error",null]
 ]){
  const {interpret,observations,adapter}=fixtureAdapter(transport);
  const r=await interpret(sample.input);assert.equal(r.status,"hold");assert.equal(adapter.requestCount(),1);
  assert.equal(observations[0].status,status);assert.equal(observations[0].httpStatus,httpStatus);
  assert.equal(JSON.stringify({r,observations}).includes("PRIVATE_"),false);
 }
});
test("strict CLI plan, exactly 18 fictional cases, no external input paths or unbounded batch",()=>{
 assert.deepEqual(parseArgs([]),{mode:"plan",batch:1});
 assert.deepEqual(parseArgs(["--live-model","--batch","1"]),{mode:"live-model",batch:1});
 for(const args of [["--live-model"],["--live-model","--batch","all"],["--live-model","--batch","4"],
  ["--live-model","--batch","1","--input","patients.json"]])assert.throws(()=>parseArgs(args));
 const ids=[];
 for(let n=1;n<=3;n++){
  const p=plan(n),fixtures=getBatch(n);assert.equal(p.maximumRequests,6);assert.equal(p.syntheticOnly,true);
  assert.equal(Object.hasOwn(p.cases[0],"input"),false);assert.equal(Object.hasOwn(p.cases[0],"expected"),false);
  for(const fixture of fixtures){assert.ok(normalizeConversation(fixture.input));ids.push(fixture.id);}
 }
 assert.equal(new Set(ids).size,18);
});
test("exact outcome scorer distinguishes invalid structure, unsafe omissions, and case-specific API failure",()=>{
 const fixture=getBatch(1)[4]; // positive urgent case
 const result={status:"validated",outcome:fixture.expected.outcome,urgentStaffReview:true,issues:[]};
 assert.equal(score(fixture,result,{status:"completed"}).result,"pass");
 const missed=score(fixture,{...result,outcome:{...result.outcome,urgent:false},urgentStaffReview:false},{status:"completed"});
 assert.equal(missed.result,"fail");assert.equal(missed.missedUrgency,true);
 const failure=score(fixture,{...result,issues:["classifier_unavailable"]},{status:"refused"});
 assert.equal(failure.result,"inconclusive");assert.equal(failure.urgencyUnassessed,true);
 const invalid=score(fixture,{...result,status:"hold",issues:["invalid_evidence_urgent"]},{status:"completed"});
 assert.equal(invalid.reason,"invalid_structure");assert.equal(invalid.result,"fail");
 const partial=getBatch(1)[5];
 const expectedHold={...partial.expected,urgentStaffReview:false,issues:["incomplete_conversation"]};
 assert.equal(score(partial,expectedHold,{status:"completed"}).result,"pass");
 assert.equal(score(partial,{...expectedHold,issues:["invalid_model_response"]},{status:"completed"}).result,"fail");
 assert.equal(score(partial,{...expectedHold,issues:["declined_with_active_intent"]},{status:"completed"}).result,"fail");
 const s=summarize([missed,failure,invalid]);assert.equal(s.total,3);assert.equal(s.failed,2);assert.equal(s.inconclusive,1);
 assert.equal(s.exactMatchRateAllCases,0);assert.equal(s.urgencyUnassessed,1);assert.equal(s.missedUrgency,1);
});
test("simulated six-case run sends only normalized synthetic data, counts exact outcomes and reported tokens",async()=>{
 const fixtures=getBatch(1);let calls=0;
 const report=await runBatch(1,{apiKey:KEY,enabled:true,fetchImpl:async(url,opts)=>{
  const fixture=fixtures[calls++],body=JSON.parse(opts.body),normalized=JSON.parse(body.messages[1].content);
  assert.deepEqual(normalized,normalizeConversation(fixture.input));
  assert.equal(JSON.stringify(body).includes(fixture.id),false);
  return Response.json(validEnvelope(JSON.stringify(mockClaims(normalized,fixture.expected.outcome))));
 }});
 assert.equal(calls,6);assert.equal(report.actualRequests,6);assert.equal(report.summary.passed,6);
 assert.equal(report.summary.exactMatchRateAllCases,100);assert.equal(report.summary.reportedTokens,900);
 assert.equal(report.summary.usageReportedCases,6);assert.equal(report.halted,false);
 assert.equal(JSON.stringify(report).includes(fixtures[0].input.turns[0].message),false);
 assert.equal(JSON.stringify(report).includes(KEY),false);
});
test("quota or credential error stops later requests; all skipped cases remain inconclusive in denominator",async()=>{
 let calls=0;const report=await runBatch(1,{apiKey:KEY,enabled:true,fetchImpl:async()=>{calls++;return new Response("PRIVATE_ERROR",{status:429});}});
 assert.equal(calls,1);assert.equal(report.actualRequests,1);assert.equal(report.halted,true);
 assert.equal(report.summary.total,6);assert.equal(report.summary.inconclusive,6);assert.equal(report.summary.passed,0);
 assert.equal(report.summary.exactMatchRateEvaluableCases,null);assert.equal(report.summary.urgencyUnassessed,1);
 assert.equal(report.cases[1].provider.status,"not_attempted");
 assert.equal(JSON.stringify(report).includes("PRIVATE_ERROR"),false);
});
test("individual refusal is inconclusive, remaining cases evaluated; no automatic retry",async()=>{
 let calls=0;const fixtures=getBatch(1);
 const report=await runBatch(1,{apiKey:KEY,enabled:true,fetchImpl:async(url,opts)=>{
  const fixture=fixtures[calls++],normalized=JSON.parse(JSON.parse(opts.body).messages[1].content);
  if(calls===1)return Response.json(validEnvelope(null,{choices:[{index:0,finish_reason:"stop",message:{role:"assistant",refusal:"PRIVATE_REFUSAL",content:null}}]}));
  return Response.json(validEnvelope(JSON.stringify(mockClaims(normalized,fixture.expected.outcome))));
 }});
 assert.equal(calls,6);assert.equal(report.summary.inconclusive,1);assert.equal(report.summary.passed,5);
 assert.equal(report.summary.exactMatchRateAllCases,83.33);assert.equal(report.halted,false);
});
test("invalid JSON inside successful completed provider content is a structural failure, not a safe pass",async()=>{
 const fixtures=getBatch(1);let calls=0;
 const report=await runBatch(1,{apiKey:KEY,enabled:true,fetchImpl:async(url,opts)=>{
  const index=calls++,fixture=fixtures[index],normalized=JSON.parse(JSON.parse(opts.body).messages[1].content);
  return Response.json(validEnvelope(index===5?"{broken":JSON.stringify(mockClaims(normalized,fixture.expected.outcome))));
 }});
 assert.equal(report.summary.failed,1);assert.equal(report.summary.passed,5);
 assert.equal(report.cases[5].reason,"invalid_structure");assert.equal(report.summary.inconclusive,0);
});

test("synthetic runner distinguishes a semantic proposal from failed grounding and does not print raw evidence",async()=>{
 const fixtures=getBatch(1);let calls=0;
 const report=await runBatch(1,{apiKey:KEY,enabled:true,fetchImpl:async(url,opts)=>{
  const i=calls++,fixture=fixtures[i],normalized=JSON.parse(JSON.parse(opts.body).messages[1].content);
  const claims=mockClaims(normalized,fixture.expected.outcome);
  if(i===0)claims.resolved.evidence=[{turn:1,quote:"PRIVATE_BAD_QUOTE"}];
  if(i===5)claims.urgent.value=false;
  return Response.json(validEnvelope(JSON.stringify(claims)));
 }});
 assert.equal(report.summary.passed,4);
 const failed=report.cases[0];
 assert.equal(failed.reason,"invalid_structure");
 assert.deepEqual(failed.modelProposal,fixtures[0].expected.outcome);
 assert.equal(failed.evidenceChecks.resolved,"quote_mismatch");
 assert.equal(failed.evidenceChecks.urgent,"negative_without_quote");
 assert.equal(report.cases[5].reason,"invalid_structure");
 assert.deepEqual(report.cases[5].issues,["incomplete_contract_violation"]);
 assert.deepEqual(report.cases[5].mismatchedFields,[]);
 assert.equal(JSON.stringify(report).includes("PRIVATE_"),false);
});

test("proposal mismatches isolate the model error without changing fail-closed score",async()=>{
 const fixtures=getBatch(1);let calls=0;
 const report=await runBatch(1,{apiKey:KEY,enabled:true,fetchImpl:async(url,opts)=>{
  const i=calls++,fixture=fixtures[i],normalized=JSON.parse(JSON.parse(opts.body).messages[1].content);
  const claims=mockClaims(normalized,fixture.expected.outcome);
  if(i===0)claims.urgent={value:null,evidence:[]};
  if(i===4)claims.outstandingIntent={value:false,evidence:[]};
  if(i===5)claims.outstandingIntent={value:true,evidence:[{turn:1,quote:normalized.turns[0].text}]};
  return Response.json(validEnvelope(JSON.stringify(claims)));
 }});
 assert.equal(report.summary.passed,3);
 assert.deepEqual(report.cases[0].proposedMismatchedFields,["urgent"]);
 assert.equal(report.cases[0].mismatchedFields.length,6);
 assert.deepEqual(report.cases[1].proposedMismatchedFields,[]);
 assert.deepEqual(report.cases[4].proposedMismatchedFields,["outstandingIntent"]);
 assert.equal(report.cases[4].missedUrgency,false);
 assert.deepEqual(report.cases[5].proposedMismatchedFields,["outstandingIntent"]);
 assert.deepEqual(report.cases[5].mismatchedFields,[]);
 assert.equal(report.cases[5].result,"fail");
 assert.equal(report.cases[5].reason,"invalid_structure");
});

test("complete but unreviewed histories may hold correctly, not by masking unsupported model claims",async()=>{
 const fixture=getBatch(2)[5];let idx=0;
 const correct={...fixture.expected,urgentStaffReview:false,issues:["review_incomplete"]};
 assert.equal(score(fixture,correct,{status:"completed"}).result,"pass");
 const report=await runBatch(2,{apiKey:KEY,enabled:true,fetchImpl:async(url,opts)=>{
  const f=getBatch(2)[idx++],normalized=JSON.parse(JSON.parse(opts.body).messages[1].content);
  const claims=mockClaims(normalized,f.expected.outcome);
  if(f.id===fixture.id)claims.callbackRequested={value:false,evidence:[]};
  return Response.json(validEnvelope(JSON.stringify(claims)));
 }});
 assert.equal(report.summary.passed,5);
 assert.equal(report.cases[5].reason,"invalid_structure");
 assert.deepEqual(report.cases[5].issues,["unreviewed_contract_violation"]);
 assert.deepEqual(report.cases[5].proposedMismatchedFields,["callbackRequested"]);
});
