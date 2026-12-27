"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {execute,executeInterruption,transcriptInput,readBinding,unused,claim}=require("../scripts/elevenlabs/direct-eci-shadow.cjs");
const {createVoiceShadowCandidateClassifier}=require("../scripts/eci/voice-shadow-provider.cjs");
const {buildSpanCatalog,spanSchema}=require("../eci/evidence-span-review");
const {normalizeConversation}=require("../eci/conversation-outcome-interpreter");
const {BENCHMARK_MODEL}=require("../eci/openai-outcome-classifier");
const {projectInterruptions,WITHHELD}=require("../scripts/eci/voice-interruption-projection.cjs");
const sid=(p,n)=>p+n.toString(16).padStart(32,"0"),uuid=n=>"00000000-0000-4000-8000-"+String(n).padStart(12,"0");
const config={accountSid:sid("AC",1),numberSid:sid("PN",2),ingressNumber:"+12025550101",callerNumber:"+12025550102",
 agentId:"agent_test123456",publicUrl:"https://voice-lab.clinicnet.live",apiKey:"eleven-fixture-secret",authToken:"twilio-fixture-secret"};
const scope={accountId:uuid(1),locationId:uuid(2),twilioAccountSid:config.accountSid,ingressNumber:config.ingressNumber,
 agentId:config.agentId,callerNumber:config.callerNumber,publicUrl:config.publicUrl};
const studio="https://webhooks.twilio.com/v1/Accounts/"+config.accountSid+"/Flows/"+sid("FW",3);
const backup={accountSid:config.accountSid,numberSid:config.numberSid,ingressNumber:config.ingressNumber,agentId:config.agentId,
 routing:{voice_url:studio,voice_method:"POST",voice_fallback_url:studio,voice_fallback_method:"POST",
 status_callback:studio,status_callback_method:"POST",voice_application_sid:null,trunk_sid:null,voice_receive_mode:"voice",voice_caller_id_lookup:false}};
const binding={lifecycle_id:uuid(3),direct_identity_id:uuid(4),root_call_sid:sid("CA",4),stream_sid:sid("MZ",4),conversation_id:"conv_private_fixture"};
const identity={accountId:scope.accountId,locationId:scope.locationId,twilioAccountSid:config.accountSid,callSid:binding.root_call_sid,
 streamSid:binding.stream_sid,conversationId:binding.conversation_id,directIdentityId:binding.direct_identity_id,caller:config.callerNumber,agentId:config.agentId,
 aiNumber:config.ingressNumber,aiCallSid:null,connectionMode:"direct"};
const secretText="Please call me tomorrow about the fictional statement.";
const data={status:"done",agent_id:config.agentId,conversation_id:binding.conversation_id,metadata:{phone_call:{type:"twilio",direction:"inbound",
 call_sid:binding.root_call_sid,stream_sid:binding.stream_sid,agent_number:config.ingressNumber,external_number:config.callerNumber}},
 transcript:[{role:"agent",message:"How can I help?",time_in_call_secs:0},{role:"user",message:secretText,time_in_call_secs:2},{role:"agent",message:"I noted your request.",time_in_call_secs:5}],
 user_message_count:1,agent_message_count:2,analysis:{summary:"private summary never send"},conversation_initiation_client_data:{dynamic_variables:{system__caller_id:config.callerNumber}}};
const apiKey="sk-fixture-private";
function fixture(t){
 const home=fs.mkdtempSync(path.join(os.tmpdir(),"eci-shadow-")),name="lab-"+uuid(7);
 const root=path.join(home,".eden-voice-lab"),dir=path.join(root,name);
 fs.mkdirSync(root,{mode:0o700});fs.mkdirSync(dir,{mode:0o700});fs.writeFileSync(path.join(dir,"active.lock"),"",{mode:0o600});
 t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
 const state={routes:0,gets:0,posts:0,queries:0,verified:true,routesValid:true,transcript:structuredClone(data),failModel:null,urgent:false,interruptionAware:false,completeConfirmed:true,withheldReference:null,bodies:[]};
 const db={query:async(sql,params)=>{
  assert.match(sql,/^select /);assert.ok(sql.includes("clinic_missed_call_verified_direct_bindings"));state.queries++;
  if(!state.verified)return {rows:[]};
  if(sql.startsWith("select lifecycle_id,")){
   assert.deepEqual(params,[scope.accountId,scope.locationId,scope.twilioAccountSid,scope.ingressNumber,scope.agentId,scope.callerNumber]);return {rows:[binding]};
  }
  assert.deepEqual(params,[scope.accountId,scope.locationId,identity.callSid,identity.conversationId,identity.directIdentityId,scope.twilioAccountSid,
   scope.callerNumber,identity.streamSid,scope.agentId,scope.ingressNumber]);return {rows:[{lifecycle_id:binding.lifecycle_id}]};
 }};
 const fetchImpl=async(url,opts)=>{
  assert.equal(opts.redirect,"error");
  if(url.startsWith("https://api.twilio.com/")){
   assert.equal(opts.method,"GET");assert.ok(url.endsWith("/"+config.numberSid+".json"));state.routes++;
   return Response.json({sid:config.numberSid,phone_number:config.ingressNumber,account_sid:config.accountSid,capabilities:{voice:true},
    ...backup.routing,...(!state.routesValid||state.routesValid==="first_only"&&state.routes>1?{voice_url:config.publicUrl+"/direct-test-inbound"}:{})});
  }
  if(url.startsWith("https://api.elevenlabs.io/")){
   assert.equal(opts.method,"GET");assert.equal(url,"https://api.elevenlabs.io/v1/convai/conversations/"+binding.conversation_id);state.gets++;
   return Response.json(state.transcript);
  }
  assert.equal(url,"https://api.openai.com/v1/chat/completions");assert.equal(opts.method,"POST");state.posts++;
  assert.equal(unused(name,home),false,"claim before any paid call");
  const b=JSON.parse(opts.body),n=b.response_format.json_schema.name;state.bodies.push(b);
  assert.equal(b.store,false);assert.equal(b.stream,false);assert.equal(b.n,1);
  assert.ok(!opts.body.includes(config.callerNumber)&&!opts.body.includes(binding.conversation_id)&&!opts.body.includes("private summary")&&
   !opts.body.includes("bookingMode")&&!opts.body.includes("system__caller_id")&&!opts.body.includes(config.apiKey));
  const a={completeConfirmed:state.completeConfirmed};
  const original=transcriptInput(state.transcript,identity,a);
  const projection=state.interruptionAware?projectInterruptions(original,state.transcript,a):null;
  const c=normalizeConversation(projection?.input??original);
  if(projection?.withheld.length)assert.match(b.messages[0].content,/TRUSTED SHADOW PROJECTION/);
  const cat=c.complete?buildSpanCatalog(c):null;
  assert.deepEqual(JSON.parse(b.messages[1].content),n.startsWith("eden_evidence_span_")?cat.input:c);
  if(state.failModel===n)return new Response(null,{status:401});
  const anchor={turn:2,quote:secretText};
  const absent={state:"absent"},supported={state:"supported",patientEvidence:[anchor],contextEvidence:[]};
  let result;
  if(n==="eden_semantic_urgency"){
   assert.equal(b.model,"gpt-4o-mini");result={urgencySignal:{value:state.urgent?"present":"not_indicated",evidence:state.urgent?[{turn:3,quote:"This is an emergency; I cannot breathe."}]:[]}};
  }else if(n==="eden_semantic_grounded_intent"){
   assert.equal(b.model,BENCHMARK_MODEL);result={review:{state:"meaningful",patientEvidence:[anchor],claims:{resolved:absent,outstandingIntent:supported,declined:absent,callbackRequested:supported}}};
  }else{
   assert.equal(b.model,BENCHMARK_MODEL);const ids=[...cat.byId.entries()].filter(([,v])=>v.turn===2);
   const ref={startId:ids[0][0],endId:ids.at(-1)[0]};
   result={review:{state:"meaningful",patientEvidence:[ref],events:[n.endsWith("lifecycle")?
    {requestId:1,kind:"follow_up",action:"open",atTurn:2,evidence:[ref]}:{preferenceId:1,mode:"telephone_callback",action:"request",atTurn:2,evidence:[ref]}]}};
  }
  if(state.withheldReference===n){
   if(n==="eden_semantic_urgency")result={urgencySignal:{value:"present",evidence:[{turn:1,quote:WITHHELD}]}};
   else if(n==="eden_semantic_grounded_intent")result.review.claims.resolved={state:"supported",patientEvidence:[anchor],contextEvidence:[{turn:1,quote:WITHHELD}]};
   else{
    const masked=[...cat.byId.entries()].filter(([,v])=>v.turn===1);
    result.review.events[0].evidence.push({startId:masked[0][0],endId:masked.at(-1)[0]});
   }
  }
  return Response.json({model:b.model,choices:[{index:0,finish_reason:"stop",message:{role:"assistant",content:JSON.stringify(result)}}],usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120}});
 };
 const options={config,backup,lab:{db,scope},name,home,apiKey,enabled:true,confirm:async()=>state.completeConfirmed?"REVIEW COMPLETE SYNTHETIC":"REVIEW PARTIAL SYNTHETIC",fetchImpl};
 return {state,options,dir};
}
test("offline plan verifies stored identity, with no provider or paid calls and no budget consumed",async t=>{
 const {state,options}=fixture(t);const r=await execute("plan",options);
 assert.equal(r.correlationVerified,true);assert.equal(r.routingRestoredVerified,false);assert.equal(r.liveReviewAuthorized,false);
 assert.equal(state.routes+state.gets+state.posts,0);assert.equal(unused(options.name,options.home),true);
});
test("complete correlated synthetic transcript: 2 routing GETs, exact conversation GET, 4 model calls, 3 policy-only previews",async t=>{
 const {state,options,dir}=fixture(t);const r=await execute("review",options);
 assert.deepEqual([state.routes,state.gets,state.posts],[2,1,4]);assert.equal(r.correlationVerified,true);
 assert.equal(r.semantic.status,"candidate_only");assert.equal(r.semantic.telephoneCallback,"requested");
 for(const p of r.previews){assert.equal(p.decision.executionAuthorized,false);assert.equal(p.decision.requests[0].next,"prepare_callback_candidate");}
 assert.equal(r.accuracyMeasured,false);assert.equal(r.executionPerformed,false);
 const output=JSON.stringify(r)+fs.readFileSync(path.join(dir,"eci-shadow-attempt-v1.json"),"utf8");
 for(const privateValue of [secretText,config.callerNumber,config.ingressNumber,config.apiKey,apiKey,binding.conversation_id,binding.root_call_sid])
  assert.ok(!output.includes(privateValue));
 assert.equal(fs.statSync(path.join(dir,"eci-shadow-attempt-v1.json")).mode&0o077,0);
 await assert.rejects(execute("review",options),/shadow_budget/);assert.equal(state.posts,4);
});
test("wrong scope, missing binding, wrong backup, disabled review or cancelled confirmation cause zero paid requests",async t=>{
 const {state,options}=fixture(t);
 await assert.rejects(execute("review",{...options,enabled:false}),/enable/);
 await assert.rejects(execute("review",{...options,backup:{...backup,agentId:"agent_wrong123"}}),/backup_scope/);
 await assert.rejects(execute("review",{...options,lab:{...options.lab,scope:{...scope,callerNumber:"+12025550199"}}}),/scope mismatch/);
 state.verified=false;await assert.rejects(execute("review",options),/verified_binding/);state.verified=true;
 const r=await execute("review",{...options,confirm:async()=>"no"});assert.equal(r.cancelled,true);
 assert.deepEqual([state.routes,state.gets,state.posts],[1,0,0]);assert.equal(unused(options.name,options.home),true);
});
test("Twilio still redirected or drift during review blocks paid transmission",async t=>{
 const {state,options}=fixture(t);state.routesValid=false;
 await assert.rejects(execute("review",options),/routing_not_verified/);assert.equal(state.gets,0);
 state.routesValid="first_only";state.routes=0;
 await assert.rejects(execute("review",options),/routing_not_verified/);assert.equal(state.gets,1);assert.equal(state.posts,0);
});
test("provider conversation identity must match root, stream, agent, ingress and caller and be done",async t=>{
 const {state,options}=fixture(t);
 for(const k of ["call_sid","stream_sid","agent_number","external_number"]){
  state.transcript=structuredClone(data);state.transcript.metadata.phone_call[k]="wrong";
  await assert.rejects(execute("review",options),/provider_binding_mismatch/);
 }
 state.transcript=structuredClone(data);state.transcript.agent_id="agent_foreign123";
 await assert.rejects(execute("review",options),/provider_binding_mismatch/);
 state.transcript=structuredClone(data);state.transcript.status="processing";
 await assert.rejects(execute("review",options),/completed_transcript_required/);
 assert.equal(state.posts,0);assert.equal(unused(options.name,options.home),true);
});
test("unsupported/missing/oversized/tool-bearing turns and count/order mismatches fail without silently dropping data",()=>{
 for(const patch of [{role:"system"},{message:null},{message:""},{tool_calls:[{name:"book"}]},{contextual_update:{x:1}},
  {message:"x".repeat(6001)},{time_in_call_secs:-1},{agent_id:"agent_other123"}]){
  const d=structuredClone(data);Object.assign(d.transcript[1],patch);assert.throws(()=>transcriptInput(d,identity,{completeConfirmed:true}));
 }
 const d=structuredClone(data);d.user_message_count=2;assert.throws(()=>transcriptInput(d,identity),/count/);
 const sameRole=structuredClone(data);sameRole.transcript.splice(2,0,{role:"user",message:"And one more thing.",time_in_call_secs:3});sameRole.user_message_count=2;
 assert.equal(transcriptInput(sameRole,identity,{completeConfirmed:true}).turns.length,4);
});
test("interrupted transcript downgrades to urgency-only, no routine staff action",async t=>{
 const {state,options}=fixture(t);state.transcript.transcript[2].interrupted=true;
 const r=await execute("review",options);
 assert.equal(r.completeHistory,false);assert.equal(state.posts,1);assert.equal(r.maximumRequests,1);
 for(const p of r.previews){assert.equal(p.decision.next,"clarify_incomplete_conversation");assert.equal(p.decision.executionAuthorized,false);}
});
test("explicit partial attestation never invokes intent or contact classifiers",()=>{
 assert.equal(transcriptInput(data,identity).complete,false);
});
test("positive signal wins over policy and remains a human review recommendation only",async t=>{
 const {state,options}=fixture(t);state.urgent=true;
 state.transcript.transcript.splice(2,0,{role:"user",message:"This is an emergency; I cannot breathe.",time_in_call_secs:4});state.transcript.user_message_count=2;
 const r=await execute("review",options);assert.equal(r.semantic.safety.signal,"present");
 for(const p of r.previews){assert.equal(p.decision.next,"human_safety_review");assert.equal(p.decision.executionAuthorized,false);assert.deepEqual(p.decision.requests,[]);}
});
test("provider failure halts without retry; marker retained and unavailable safety does not become nonurgent",async t=>{
 const {state,options}=fixture(t);state.failModel="eden_semantic_urgency";
 const r=await execute("review",options);assert.equal(r.halted,true);assert.equal(state.posts,1);
 assert.equal(r.semantic.safety.signal,"unassessed");assert.equal(r.previews[0].decision.next,"human_safety_review");
 await assert.rejects(execute("review",options),/shadow_budget/);
});
test("lost identity after fetching or after review holds, and a missing lab lock does not reach providers",async t=>{
 const {state,options,dir}=fixture(t),original=options.fetchImpl;
 await assert.rejects(execute("review",{...options,fetchImpl:async(u,o)=>{const r=await original(u,o);if(u.includes("elevenlabs"))state.verified=false;return r;}}),/binding_changed/);
 assert.equal(state.posts,0);state.verified=true;
 fs.unlinkSync(path.join(dir,"active.lock"));await assert.rejects(execute("review",options));assert.equal(state.gets,1);
 fs.writeFileSync(path.join(dir,"active.lock"),"",{mode:0o600});
 await assert.rejects(execute("review",{...options,fetchImpl:async(u,o)=>{const r=await original(u,o);if(state.posts===4)state.verified=false;return r;}}),/binding_changed_after_review/);
 assert.equal(unused(options.name,options.home),false);
});
test("candidate transport accepts only the frozen normalized call and valid schema, explicit enable and at most one request",async()=>{
 const input=transcriptInput(data,identity,{completeConfirmed:true}),c=normalizeConversation(input),cat=buildSpanCatalog(c);
 assert.throws(()=>createVoiceShadowCandidateClassifier({apiKey,enabled:true,input,scope:"contact"}),/Explicit/);
 let calls=0;
 const adapter=createVoiceShadowCandidateClassifier({apiKey,enabled:true,syntheticConfirmed:true,scope:"contact",input,
  fetchImpl:async()=>{calls++;return Response.json({model:BENCHMARK_MODEL,choices:[{index:0,finish_reason:"stop",message:{role:"assistant",content:'{"review":{"state":"insufficient"}}'}}]});}});
 const args={system:"bounded test",schema:spanSchema("contact"),conversation:c,referenceInput:cat.input,signal:new AbortController().signal};
 await assert.rejects(adapter.classify({...args,referenceInput:{complete:true,turns:[]}}),/invalid_input/);assert.equal(calls,0);
 await adapter.classify(args);await assert.rejects(adapter.classify(args),/budget_exhausted/);assert.equal(calls,1);
});

test("interruption projection retains literal patient turns, order and safe unmasked assistant turns",()=>{
 const d=structuredClone(data);d.transcript[0].interrupted=true;
 const validated=transcriptInput(d,identity,{completeConfirmed:true});
 const p=projectInterruptions(validated,d,{completeConfirmed:true});
 assert.equal(validated.complete,false);assert.equal(p.completeHistory,false);assert.equal(p.patientHistoryComplete,true);
 assert.deepEqual(p.withheld,[1]);assert.equal(p.input.complete,true);
 assert.deepEqual(p.input.turns,[{role:"agent",message:WITHHELD},validated.turns[1],validated.turns[2]]);
 assert.equal(d.transcript[0].message,"How can I help?");assert.ok(Object.isFrozen(p.input.turns));
});
test("interrupted assistant preserves explicit request observations, not operational decisions; v1 budget shared",async t=>{
 const {state,options}=fixture(t);state.interruptionAware=true;
 state.transcript.transcript[0].interrupted=true;state.transcript.transcript[0].message="Unheard confidential fixture phrase";
 const plan=await executeInterruption("plan",options);
 assert.equal(plan.version,"eci-direct-voice-interruption-shadow-v1");assert.equal(state.posts+state.gets+state.routes,0);
 const r=await executeInterruption("review",options);
 assert.equal(r.completeHistory,false);assert.equal(r.patientHistoryComplete,true);assert.equal(r.reviewInputComplete,true);
 assert.equal(r.withheldAssistantTurns,1);assert.equal(r.provisionalObservations,true);
 assert.equal(r.semantic.status,"hold");assert.equal(r.semantic.observationStatus,"candidate_only");assert.equal(r.semantic.telephoneCallback,"requested");
 assert.equal(r.semantic.requests[0].kind,"follow_up");assert.equal(r.semantic.safety.coverage,"partial_history");
 assert.equal(state.posts,4);assert.equal(r.maximumRequests,4);assert.equal(r.accuracyMeasured,false);
 for(const p of r.previews){assert.equal(p.decision.next,"clarify_incomplete_conversation");assert.deepEqual(p.decision.requests,[]);assert.equal(p.decision.executionAuthorized,false);}
 for(const b of state.bodies){assert.ok(!JSON.stringify(b).includes("Unheard confidential fixture phrase"));assert.ok(b.messages[1].content.includes(secretText)||b.messages[1].content.includes("fictional"));}
 assert.ok(!JSON.stringify(r).includes(secretText));
 await assert.rejects(execute("review",options),/shadow_budget/);
});
test("already consumed v1 lab cannot be used by interruption variant",async t=>{
 const {state,options}=fixture(t);claim(options.name,options.home);
 await assert.rejects(executeInterruption("plan",options),/shadow_budget/);
 await assert.rejects(executeInterruption("review",options),/shadow_budget/);
 assert.equal(state.posts+state.gets+state.routes,0);
});
test("user interruption or explicit partial review keeps one-request limit and still masks assistant text",async t=>{
 for(const userInterrupted of [true,false]){
  const {state,options}=fixture(t);state.interruptionAware=true;state.completeConfirmed=userInterrupted;
  state.transcript.transcript[0].interrupted=true;
  if(userInterrupted)state.transcript.transcript[1].interrupted=true;
  const r=await executeInterruption("review",options);
  assert.equal(r.patientHistoryComplete,false);assert.equal(r.completeHistory,false);assert.equal(r.reviewInputComplete,false);
  assert.equal(r.provisionalObservations,false);assert.equal(state.posts,1);assert.equal(r.maximumRequests,1);
  assert.equal(r.semantic.requests,null);assert.equal(r.previews[0].decision.next,"clarify_incomplete_conversation");
 }
});
test("withheld-turn evidence rejected in baseline and both span scopes, without creating candidates",async t=>{
 for(const scope of ["eden_semantic_grounded_intent","eden_evidence_span_lifecycle","eden_evidence_span_contact"]){
  const {state,options}=fixture(t);state.interruptionAware=true;
  state.transcript.transcript[0].interrupted=true;state.withheldReference=scope;
  const r=await executeInterruption("review",options);
  const name=scope.endsWith("intent")?"baselineIntent":scope.endsWith("lifecycle")?"lifecycle":"contact";
  assert.deepEqual(r.withheldEvidenceRejectedScopes,[name]);
  assert.equal(r.semantic.status,"hold");assert.equal(r.previews[0].decision.next,"clarify_incomplete_conversation");
  if(name==="lifecycle"||name==="contact")assert.equal(r.semantic[name+"Status"],"hold");
  if(name==="baselineIntent")assert.equal(r.semantic.baselineStatus,"hold");
  assert.equal(state.posts,4);
 }
});
test("withheld urgency citation is not proof of nonurgency; genuine patient urgency retains priority",async t=>{
 for(const counterfeit of [true,false]){
  const {state,options}=fixture(t);state.interruptionAware=true;state.transcript.transcript[0].interrupted=true;state.urgent=!counterfeit;
  if(counterfeit)state.withheldReference="eden_semantic_urgency";
  else{state.transcript.transcript.splice(2,0,{role:"user",message:"This is an emergency; I cannot breathe.",time_in_call_secs:4});state.transcript.user_message_count=2;}
  const r=await executeInterruption("review",options);
  assert.equal(r.semantic.safety.signal,counterfeit?"unassessed":"present");
  assert.equal(r.semantic.safety.reviewRequired,true);
  for(const p of r.previews){assert.equal(p.decision.next,"human_safety_review");assert.equal(p.decision.executionAuthorized,false);}
 }
});
test("new entrypoint without reported interruptions preserves ordinary complete-review behavior",async t=>{
 const {state,options}=fixture(t);state.interruptionAware=true;
 const r=await executeInterruption("review",options);
 assert.equal(r.completeHistory,true);assert.equal(r.provisionalObservations,false);assert.equal(r.semantic.status,"candidate_only");
 assert.equal(r.previews[0].decision.requests[0].next,"prepare_callback_candidate");assert.equal(state.posts,4);
});
