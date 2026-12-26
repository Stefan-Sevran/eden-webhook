"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {createHash}=require("node:crypto");
const {normalizeConversation}=require("../eci/conversation-outcome-interpreter");
const {getBatch}=require("../scripts/eci/request-specific-novel-fixtures.cjs");
const {plan,runBatch,parseArgs}=require("../scripts/eci/request-specific-novel-eval.cjs");
const {createRequestSpecificNovelCandidateClassifier}=require("../scripts/eci/request-specific-novel-provider.cjs");
const {getBatch:old}=require("../scripts/eci/request-specific-fixtures.cjs");
const {getBatch:integrated}=require("../scripts/eci/integrated-fixtures.cjs");
const {intentLifecycleSchema}=require("../eci/patient-intent-lifecycle");
const {BENCHMARK_MODEL}=require("../eci/openai-outcome-classifier");
const q=(turn,quote)=>({turn,quote});
const e=(requestId,kind,action,atTurn,...evidence)=>({requestId,kind,action,atTurn,evidence});
const p=(preferenceId,mode,action,atTurn,...evidence)=>({preferenceId,mode,action,atTurn,evidence});
const raw=(events,patientEvidence)=>({review:{state:"meaningful",patientEvidence,events}});
const digest=()=>createHash("sha256").update(JSON.stringify([getBatch(1),getBatch(2)])).digest("hex");
const opts={enabled:true,apiKey:"sk-PRIVATE_N93_TEST"};
function mock(batch,transform=x=>x){
 const schedule=getBatch(batch).flatMap(f=>(f.input.complete?["urgency","baselineIntent","lifecycle","contact"]:["urgency"]).map(s=>({f,s})));
 let calls=0;
 return {count:()=>calls,fetch:async(url,options)=>{
  const {f,s}=schedule[calls++],body=JSON.parse(options.body),c=normalizeConversation(f.input);
  const ref=(turn,quote=c.turns[turn-1].text)=>q(turn,quote);
  assert.equal(url,"https://api.openai.com/v1/chat/completions");assert.equal(options.redirect,"error");assert.equal(body.store,false);
  assert.deepEqual(JSON.parse(body.messages[1].content),c);
  assert.ok(!JSON.stringify(body).includes(f.id));assert.ok(!JSON.stringify(body).includes("candidate_only"));
  let events=[],prefs=[],refs=[ref(1)];
  switch(f.id){
   case "N93-001":{
    const x=ref(1,"Please have the billing team call me about the laboratory estimate next week."),y=ref(1,"Separately, have the insurance team call me about the claim paperwork tomorrow.");
    refs=[x,y];events=[e(1,"follow_up","open",1,x),e(2,"follow_up","open",1,y)];
    prefs=[p(1,"telephone_callback","request",1,x),p(2,"telephone_callback","request",1,y)];break;
   }
   case "N93-002":
    events=[e(1,"information","open",1,ref(1)),e(1,"information","answer",2,ref(1),ref(2)),e(2,"follow_up","open",3,ref(3))];
    prefs=[p(1,"whatsapp_reply","request",3,ref(3))];break;
   case "N93-003":
    events=[e(1,"information","open",1,ref(1))];prefs=[p(1,"ai_now","request",1,ref(1,"Ikaw na lang pong AI ang sumagot ngayon"))];break;
   case "N93-004":
    events=[e(1,"follow_up","open",1,ref(1)),e(1,"follow_up","withdraw",3,ref(3))];
    prefs=[p(1,"whatsapp_reply","request",1,ref(1)),p(1,"whatsapp_reply","withdraw",3,ref(3))];break;
   case "N93-006":{
    const x=ref(1,"ขอเลื่อนนัดตรวจจากวันพุธเป็นวันศุกร์ค่ะ"),y=ref(1,"แล้วขอทราบค่าจอดรถด้วยค่ะ");
    events=[e(1,"reschedule","open",1,x),e(2,"information","open",1,y),e(2,"information","answer",2,y,ref(2)),e(1,"reschedule","correct",3,ref(3))];break;
   }
   case "N93-007":{
    const x=ref(1,"Please send the clinic map to me on Messenger tomorrow."),y=ref(1,"Isa pa, pakitawagan po ako bukas tungkol sa insurance.");
    events=[e(1,"follow_up","open",1,x),e(2,"follow_up","open",1,y),e(2,"follow_up","correct",3,ref(3))];
    prefs=[p(1,"messenger_reply","request",1,x),p(2,"telephone_callback","request",1,y),p(2,"whatsapp_reply","correct",3,ref(3))];break;
   }
   case "N93-008":
    events=[e(1,"information","open",1,ref(1)),e(2,"follow_up","open",3,ref(3))];
    prefs=[p(1,"telephone_callback","accept_offer",3,ref(2),ref(3))];break;
  }
  const absent={state:"absent"},sup={state:"supported",patientEvidence:[ref(1)],contextEvidence:[]};
  const outputs={urgency:{urgencySignal:{value:f.input.complete?"not_indicated":"present",evidence:f.input.complete?[]:[ref(1)]}},
   baselineIntent:{review:{state:"meaningful",patientEvidence:[ref(1)],claims:{resolved:absent,outstandingIntent:sup,declined:absent,callbackRequested:absent}}},
   lifecycle:raw(events,refs),contact:raw(prefs,refs)};
  const value=transform(outputs[s],f,s,calls);
  if(value instanceof Response)return value;
  return Response.json({model:s==="urgency"?"gpt-4o-mini-2024-07-18":BENCHMARK_MODEL,choices:[{index:0,finish_reason:"stop",message:{role:"assistant",content:JSON.stringify(value)}}],usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120}});
 }};
}
test("new labels frozen; no transcript duplicates in prior integrated or request-specific cohorts",()=>{
 const fixtures=[...getBatch(1),...getBatch(2)];
 const previous=[...old(1),...old(2),...integrated(1),...integrated(2),...integrated(3)];
 const key=f=>JSON.stringify(normalizeConversation(f.input));
 assert.equal(new Set(fixtures.map(key)).size,8);
 assert.ok(fixtures.every(f=>!previous.some(p=>key(p)===key(f))));
 assert.deepEqual(new Set(fixtures.map(f=>f.language)),new Set(["en","th","tl","ceb","mixed"]));
 assert.ok(fixtures.every(f=>Object.isFrozen(f.input)&&Object.isFrozen(f.expected)));
 assert.equal(digest(),"eae543275dd2a165b6334b50dc04bc2c0da17d3af2e532afc3621668e9b58273");
 assert.equal(plan(1).maximumRequests,16);assert.equal(plan(2).maximumRequests,13);
 assert.equal(plan(2).trustedIncompleteSkips,1);
 assert.throws(()=>parseArgs(["--live-synthetic","--batch","3"]));
});
test("both new batches exercise all frozen scoring axes without API or actions",async()=>{
 for(const batch of [1,2]){
  const m=mock(batch),r=await runBatch(batch,{...opts,fetchImpl:m.fetch});
  assert.equal(m.count(),plan(batch).maximumRequests);
  assert.equal(r.summary.passed,4,JSON.stringify(r.cases.filter(c=>c.result!=="pass")));
  assert.equal(r.summary.missedGroundedUrgency,0);assert.equal(r.summary.unexpectedCandidateLinks,0);
  assert.ok(!JSON.stringify(r).includes(opts.apiKey));
  if(batch===2){assert.equal(r.cases[0].axisScores.links,"not_required");assert.equal(r.cases[0].observed.safety,"present");}
 }
});
test("same-mode wrong associations cannot pass or be hidden by quote normalization",async()=>{
 const m=mock(1,(v,f,s)=>{
  if(f.id==="N93-001"&&s==="contact"){
   const [x,y]=v.review.events;
   [x.evidence,y.evidence]=[y.evidence,x.evidence];
  }
  return v;
 });
 const r=await runBatch(1,{...opts,fetchImpl:m.fetch});
 assert.equal(r.cases[0].result,"fail");
 assert.equal(r.cases[0].unexpectedCandidateLinks,2);
 assert.equal(r.cases[0].missingExpectedCandidateLinks,2);
 assert.equal(r.cases[0].scopeMismatchWithGroundedUpstream,true);
});
test("novel adapter disallows old registry inputs and unregistered IDs",async()=>{
 const m=mock(1);
 assert.throws(()=>createRequestSpecificNovelCandidateClassifier({...opts,batch:1,caseId:"R91-001",scope:"lifecycle",fetchImpl:m.fetch}));
 const c=createRequestSpecificNovelCandidateClassifier({...opts,batch:1,caseId:"N93-001",scope:"lifecycle",fetchImpl:m.fetch});
 await assert.rejects(c.classify({system:"test",schema:intentLifecycleSchema(),conversation:normalizeConversation(old(1)[0].input),signal:AbortSignal.timeout(1000)}),/invalid_input/);
 assert.equal(m.count(),0);
});
test("provider rejection halts all remaining cases and keeps incomplete safety unassessed",async()=>{
 const m=mock(2,(v,f,s,n)=>n===1?new Response("PRIVATE_PROVIDER_BODY",{status:403}):v);
 const r=await runBatch(2,{...opts,fetchImpl:m.fetch});
 assert.equal(m.count(),1);assert.equal(r.halted,true);assert.equal(r.summary.inconclusive,4);
 assert.equal(r.summary.urgencyUnassessed,1);assert.ok(!JSON.stringify(r).includes("PRIVATE_PROVIDER_BODY"));
});
