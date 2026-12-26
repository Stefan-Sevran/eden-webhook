"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {GROUNDED_VERSION,outcomeSchema,normalizeConversation,createSplitConversationOutcomeInterpreter}=require("../eci/conversation-outcome-interpreter");
const {getBatch}=require("../scripts/eci/semantic-fixtures.cjs");
const {plan,runBatch}=require("../scripts/eci/semantic-split-eval.cjs");
const fields=["resolved","outstandingIntent","declined","callbackRequested"];
const KEY="sk-PRIVATE_TEST_KEY";
const completed=getBatch(1)[0],urgentFixture=getBatch(1)[4],incomplete=getBatch(3)[4],unreviewed=getBatch(2)[5];
const anchor=data=>{const t=data.turns.find(t=>t.role==="patient");return {turn:t.turn,quote:t.text};};
const context=data=>{const t=data.turns.find(t=>t.role==="assistant");return {turn:t.turn,quote:t.text};};
const urgency=(data,expected)=>({urgencySignal:{value:expected.urgent===true?"present":"not_indicated",evidence:expected.urgent===true?[anchor(data)]:[]}});
function intent(data,outcome) {
 if(!outcome.reviewed)return {review:{state:"insufficient"}};
 return {review:{state:"meaningful",patientEvidence:[anchor(data)],claims:Object.fromEntries(fields.map(field=>[field,
   outcome[field]===true?{state:"supported",patientEvidence:[anchor(data)],contextEvidence:[]}:
   {state:outcome[field]===false?"absent":"uncertain"}]))}};
}
function response(c) { return Response.json({model:"gpt-4o-mini-2024-07-18",choices:[{index:0,finish_reason:"stop",message:{role:"assistant",content:JSON.stringify(c)}}],usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120}}); }
function interpreter(f,modify=x=>x,obs) {
 return createSplitConversationOutcomeInterpreter({groundedIntent:true,
   classifyUrgency:({conversation})=>urgency(conversation,f.expected.outcome),
   classifyIntent:({conversation})=>modify(intent(conversation,f.expected.outcome),conversation),
   observeReview:obs});
}
test("nested grounded schema requires explicit review variant and patient anchors for supported claims",()=>{
 const schema=outcomeSchema("grounded_intent");
 assert.deepEqual(schema.required,["review"]);
 const variants=schema.properties.review.anyOf;
 assert.deepEqual(variants[0].required,["state"]);
 assert.deepEqual(variants[1].required,["state","patientEvidence","claims"]);
 const cl=variants[1].properties.claims.properties.resolved.anyOf;
 assert.deepEqual(cl[0].required,["state","patientEvidence","contextEvidence"]);
 assert.equal(cl[0].properties.patientEvidence.minItems,1);
 assert.deepEqual(cl[1].required,["state"]);
});
test("meaningful reviewed branch projects grounded support, absence and uncertainty without inferring permission",async()=>{
 let d;const r=await interpreter(completed,(x,c)=>{
   x.review.claims.resolved.contextEvidence=[context(c)];return x;
 },v=>{d=v;})(completed.input);
 assert.equal(r.interpreterVersion,GROUNDED_VERSION);assert.deepEqual(r.outcome,completed.expected.outcome);
 assert.equal(r.status,"validated");assert.equal(d.intentState,"meaningful");
 assert.equal(d.intentAnchorChecks.resolved,"grounded");assert.equal(Object.hasOwn(r,"contactPermission"),false);
 assert.equal(JSON.stringify(d).includes(completed.input.turns[0].message),false);
 const amb=await interpreter(completed,x=>{x.review.claims.resolved={state:"uncertain"};return x;})(completed.input);
 assert.deepEqual(amb.issues,["uncertain_outcome"]);assert.equal(amb.outcome.resolved,null);
});
test("assistant-only or swapped evidence roles remain rejected, even when all quoted text exists",async()=>{
 for(const transform of [
   (x,c)=>{x.review.claims.resolved.patientEvidence=[context(c)];return x;},
   (x,c)=>{x.review.claims.resolved.patientEvidence=[context(c)];x.review.claims.resolved.contextEvidence=[anchor(c)];return x;},
   (x,c)=>{x.review.claims.resolved.contextEvidence=[anchor(c)];return x;},
   x=>{x.review.claims.resolved.patientEvidence=[];return x;},
   x=>{x.review.claims.resolved.patientEvidence=[{turn:1,quote:"PRIVATE_FAKE"}];return x;}
 ]){
   const r=await interpreter(completed,transform)(completed.input);
   assert.equal(r.status,"hold");assert.ok(r.issues.includes("invalid_evidence_resolved"));assert.equal(r.outcome.resolved,null);
   assert.equal(JSON.stringify(r).includes("PRIVATE_FAKE"),false);
 }
});
test("insufficient review has no semantic claims; forged or contradictory branches cannot validate",async()=>{
 const r=await interpreter(unreviewed)(unreviewed.input);
 assert.equal(r.status,"hold");assert.deepEqual(r.issues,["review_incomplete"]);assert.deepEqual(r.outcome,unreviewed.expected.outcome);
 const bad=await interpreter(unreviewed,x=>({...x,review:{state:"insufficient",claims:{resolved:true}}}))(unreviewed.input);
 assert.deepEqual(bad.issues,["invalid_model_response"]);assert.equal(bad.outcome.resolved,null);
 const wrong=await interpreter(completed,x=>{x.review.claims.callbackRequested={state:"absent",patientEvidence:[]};return x;})(completed.input);
 assert.ok(wrong.issues.includes("invalid_evidence_callbackRequested"));
});
test("trusted incomplete branch skips intent entirely yet preserves positive urgency and rejects malformed safety output",async()=>{
 let calls=0,d;
 const review=createSplitConversationOutcomeInterpreter({groundedIntent:true,classifyUrgency:({conversation})=>urgency(conversation,incomplete.expected.outcome),
   classifyIntent:()=>{calls++;throw Error("unexpected");},observeReview:v=>{d=v;}});
 const r=await review(incomplete.input);
 assert.equal(calls,0);assert.equal(r.status,"hold");assert.deepEqual(r.outcome,incomplete.expected.outcome);
 assert.equal(r.urgentStaffReview,true);assert.equal(d.intentState,"trusted_incomplete");
 const bad=await createSplitConversationOutcomeInterpreter({groundedIntent:true,
   classifyUrgency:()=>({urgencySignal:{value:"present",evidence:[]}}),classifyIntent:()=>{calls++;}})(incomplete.input);
 assert.equal(calls,0);assert.equal(bad.status,"hold");assert.deepEqual(bad.issues,["invalid_evidence_urgent"]);
});
test("grounded intent failure still preserves independent verified urgency without authorizing action",async()=>{
 const r=await interpreter(urgentFixture,x=>{x.review.claims.outstandingIntent.patientEvidence=[];return x;})(urgentFixture.input);
 assert.equal(r.status,"hold");assert.equal(r.urgentStaffReview,true);assert.equal(r.outcome.urgent,true);assert.equal(r.outcome.outstandingIntent,null);
 const timeout=await createSplitConversationOutcomeInterpreter({groundedIntent:true,timeoutMs:10,
   classifyUrgency:({conversation})=>urgency(conversation,urgentFixture.expected.outcome),classifyIntent:()=>new Promise(()=>{})})(urgentFixture.input);
 assert.deepEqual(timeout.issues,["classifier_unavailable"]);assert.equal(timeout.urgentStaffReview,true);
});
test("grounded mode has bounded requests, skips only trusted incomplete, retains exact scoring and separate provider observations",async()=>{
 assert.equal(plan(1,{groundedIntent:true}).maximumRequests,11);
 assert.equal(plan(2,{groundedIntent:true}).maximumRequests,12);
 assert.equal(plan(3,{groundedIntent:true}).maximumRequests,11);
 const fixtures=getBatch(3);const schedule=fixtures.flatMap(f=>f.input.complete?[[f,"urgency"],[f,"grounded_intent"]]:[[f,"urgency"]]);let calls=0;
 const r=await runBatch(3,{apiKey:KEY,enabled:true,groundedIntent:true,fetchImpl:async(url,opts)=>{
   const [f,scope]=schedule[calls++],b=JSON.parse(opts.body),data=JSON.parse(b.messages[1].content);
   assert.deepEqual(data,normalizeConversation(f.input));assert.deepEqual(b.response_format.json_schema.schema,outcomeSchema(scope));
   assert.equal(b.store,false);assert.equal(JSON.stringify(b).includes(f.id),false);
   return response(scope==="urgency"?urgency(data,f.expected.outcome):intent(data,f.expected.outcome));
 }});
 assert.equal(calls,11);assert.equal(r.actualRequests,11);assert.equal(r.summary.passed,6);assert.equal(r.summary.usageReportedCalls,11);
 assert.equal(r.cases[4].intentSkippedTrustedIncomplete,true);assert.equal(r.cases[4].provider.scopes.intent.status,"not_required_trusted_incomplete");
 assert.equal(r.cases[4].urgencySignal,"present");assert.equal(r.halted,false);assert.equal(r.summary.reportedTokens,1320);
 assert.equal(JSON.stringify(r).includes(KEY),false);
});
test("trusted skip is not a passed case if urgency request is unavailable or malformed",async()=>{
 const fixtures=getBatch(1);let calls=0;
 const report=await runBatch(1,{apiKey:KEY,enabled:true,groundedIntent:true,fetchImpl:async(url,opts)=>{
   const i=calls++,f=fixtures[Math.floor(i/2)],data=JSON.parse(JSON.parse(opts.body).messages[1].content);
   if(i===10)return response({urgencySignal:{value:"not_indicated",evidence:[{turn:99,quote:"fake"}]}});
   return response(i%2===0?urgency(data,f.expected.outcome):intent(data,f.expected.outcome));
 }});
 assert.equal(calls,11);assert.equal(report.summary.passed,5);assert.equal(report.cases[5].result,"fail");
 assert.equal(report.cases[5].reason,"invalid_structure");
});

test("benchmark choice is explicit, restricted to grounded intent, and cannot select arbitrary providers",async()=>{
 const {parseSplitArgs}=require("../scripts/eci/semantic-split-eval.cjs");
 const {MODEL,BENCHMARK_MODEL,createOpenAIOutcomeClassifier}=require("../eci/openai-outcome-classifier");
 assert.equal(parseSplitArgs(["--live-grounded","--batch","2"]).intentModel,MODEL);
 assert.deepEqual(parseSplitArgs(["--plan-grounded","--batch","2","--intent-model",BENCHMARK_MODEL]),
   {mode:"plan",batch:2,groundedIntent:true,intentModel:BENCHMARK_MODEL});
 for(const args of [["--live-model","--batch","2","--intent-model",BENCHMARK_MODEL],
   ["--live-grounded","--batch","2","--intent-model","unapproved"],["--live-grounded","--batch","2","--intent-model"],
   ["--live-grounded","--batch","2","--intent-model",BENCHMARK_MODEL,"--input","private.json"]])
   assert.throws(()=>parseSplitArgs(args));
 assert.throws(()=>createOpenAIOutcomeClassifier({apiKey:KEY,enabled:true,scope:"urgency",model:BENCHMARK_MODEL}));
 await assert.rejects(runBatch(2,{apiKey:KEY,enabled:true,intentModel:BENCHMARK_MODEL,fetchImpl:()=>{assert.fail("must not call");}}));
 const p=plan(2,{groundedIntent:true,intentModel:BENCHMARK_MODEL});
 assert.equal(p.maximumRequests,12);assert.equal(p.maximumOutputTokensPerRequest,4096);
 assert.deepEqual(p.requestedModels,{urgency:MODEL,intent:BENCHMARK_MODEL});
 assert.equal(p.scopeConfig.intent.reasoningEffort,"low");
 assert.equal(p.scopeConfig.urgency.maxCompletionTokens,1800);
});

test("Terra benchmark preserves prompts, schemas, transcripts, selection, labels and urgency transport",async()=>{
 const {MODEL,BENCHMARK_MODEL}=require("../eci/openai-outcome-classifier");
 const schedule=getBatch(3).flatMap(f=>f.input.complete?[[f,"urgency"],[f,"grounded_intent"]]:[[f,"urgency"]]);
 async function capture(intentModel){
   const bodies=[];const result=await runBatch(3,{apiKey:KEY,enabled:true,groundedIntent:true,intentModel,
     fetchImpl:async(url,opts)=>{
       const [f,scope]=schedule[bodies.length],b=JSON.parse(opts.body);bodies.push(b);
       const d=JSON.parse(b.messages[1].content);
       assert.deepEqual(d,normalizeConversation(f.input));assert.equal(b.store,false);
       const r=await response(scope==="urgency"?urgency(d,f.expected.outcome):intent(d,f.expected.outcome)).json();
       if(b.model===BENCHMARK_MODEL){
         r.model=BENCHMARK_MODEL;
         r.usage.completion_tokens_details={reasoning_tokens:9};
       }
       return Response.json(r);
     }});
   return {bodies,result};
 }
 const baseline=await capture(MODEL),candidate=await capture(BENCHMARK_MODEL);
 assert.equal(candidate.bodies.length,11);
 for(let i=0;i<schedule.length;i++){
   const b=baseline.bodies[i],c=candidate.bodies[i];
   if(schedule[i][1]==="urgency"){assert.deepEqual(c,b);continue;}
   const {temperature,...same}=b;
   assert.deepEqual(c,{...same,model:BENCHMARK_MODEL,max_completion_tokens:4096,reasoning_effort:"low"});
 }
 assert.equal(candidate.result.summary.passed,6);assert.equal(candidate.result.summary.reportedTokens,1320);
 assert.equal(candidate.result.requestedModel,null);
 assert.deepEqual(candidate.result.requestedModels,{urgency:MODEL,intent:BENCHMARK_MODEL});
 assert.equal(candidate.result.cases[0].provider.scopes.intent.usage.reasoningTokens,9);
 assert.equal(candidate.result.cases[0].provider.scopes.urgency.model,"gpt-4o-mini-2024-07-18");
 assert.equal(candidate.result.cases[4].intentSkippedTrustedIncomplete,true);
});

test("candidate cannot silently substitute a returned model, and provider rejection stops the batch without fallback",async()=>{
 const {BENCHMARK_MODEL,createOpenAIOutcomeClassifier}=require("../eci/openai-outcome-classifier");
 let obs;
 const a=createOpenAIOutcomeClassifier({apiKey:KEY,enabled:true,maxRequests:1,scope:"grounded_intent",model:BENCHMARK_MODEL,
   observe:x=>{obs=x;},fetchImpl:async()=>response({})});
 await assert.rejects(a.classify({system:"test",schema:outcomeSchema("grounded_intent"),
   conversation:normalizeConversation(completed.input),signal:new AbortController().signal}),/invalid_response/);
 assert.equal(a.requestCount(),1);assert.equal(obs.status,"invalid_response");
 let calls=0;
 const r=await runBatch(2,{apiKey:KEY,enabled:true,groundedIntent:true,intentModel:BENCHMARK_MODEL,fetchImpl:async()=>{
   if(++calls===1)return response({urgencySignal:{value:"not_indicated",evidence:[]}});
   return new Response("PRIVATE_PROVIDER_ERROR",{status:403});
 }});
 assert.equal(calls,2);assert.equal(r.actualRequests,2);assert.equal(r.halted,true);assert.equal(r.summary.inconclusive,6);
 assert.equal(r.cases[0].provider.scopes.intent.status,"provider_rejected");
 assert.equal(JSON.stringify(r).includes("PRIVATE_PROVIDER_ERROR"),false);
});
