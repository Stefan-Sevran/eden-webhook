"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {normalizeConversation}=require("../eci/conversation-outcome-interpreter");
const {buildSpanCatalog,createEvidenceSpanReview}=require("../eci/evidence-span-review");
const {createRequestContinuityReview,continuitySchema}=require("../eci/request-continuity-review");
const voice=messages=>({channel:"voice",complete:true,turns:messages.map((message,i)=>({role:i%2?"agent":"user",message}))});
const fixture=voice(["Please arrange a follow-up about my invoice and call about my receipt.","WITHHELD_ASSISTANT_CONTEXT",
 "For the receipt send a text instead. Keep the callback for the invoice.","This is a simulation.","Thanks."]);
const event=(requestId,kind,action,atTurn,...evidence)=>({requestId,kind,action,atTurn,evidence});
const pref=(preferenceId,mode,action,atTurn,...evidence)=>({preferenceId,mode,action,atTurn,evidence});
const raw=(events,a)=>({review:{state:"meaningful",patientEvidence:[a],events}});
function range(cat,turn,quote){
 const start=cat.source[turn-1].indexOf(quote),end=start+quote.length;
 const first=[...cat.byId].find(([,x])=>x.turn===turn&&x.start===start);
 const last=[...cat.byId].find(([,x])=>x.turn===turn&&x.end===end);
 assert.ok(first&&last,quote);return {startId:first[0],endId:last[0]};
}
function setup({input=fixture,change=(v)=>v,associate,language="en",timeoutMs=1000}={}){
 const c=normalizeConversation(input),cat=c?.complete?buildSpanCatalog(c):null,calls=[];
 const r=(turn,quote)=>range(cat,turn,quote);
 let lifecycle,contact,proposal;
 if(cat){
  if(language==="en"){
   const a=r(1,"a follow-up about my invoice"),b=r(1,"call about my receipt"),
    sms=r(3,"For the receipt send a text instead"),cb=r(3,"Keep the callback for the invoice");
   lifecycle=raw([event(1,"follow_up","open",1,a),event(2,"follow_up","open",1,b),
    event(2,"follow_up","correct",3,sms)],a);
   contact=raw([pref(1,"telephone_callback","request",1,b),pref(1,"sms_reply","correct",3,sms),
    pref(2,"telephone_callback","request",3,cb)],a);
   proposal={associations:[{preferenceId:2,preferenceRevision:1,state:"candidate",requestId:1,requestRevision:1,
    bridge:cb,requestTopic:r(1,"invoice"),bridgeTopic:r(3,"invoice")}]};
  }else{
   const a=r(1,"ขอสอบถามเรื่องใบเสร็จ"),b=r(3,"โทรกลับเรื่องใบเสร็จ");
   lifecycle=raw([event(1,"follow_up","open",1,a)],a);
   contact=raw([pref(1,"telephone_callback","request",3,b)],a);
   proposal={associations:[{preferenceId:1,preferenceRevision:1,state:"candidate",requestId:1,requestRevision:1,
    bridge:b,requestTopic:r(1,"ใบเสร็จ"),bridgeTopic:r(3,"ใบเสร็จ")}]};
  }
 }
 const first=c?.turns.find(t=>t.role==="patient"),a=first?{turn:first.turn,quote:first.text}:null,
 absent={state:"absent"},supported={state:"supported",patientEvidence:[a],contextEvidence:[]};
 const make=(scope,v)=>async args=>{calls.push(scope);return change(structuredClone(v),scope,args);};
 const opts={timeoutMs,classifyUrgency:make("urgency",{urgencySignal:{value:"not_indicated",evidence:[]}}),
  classifyBaselineIntent:make("baseline",{review:{state:"meaningful",patientEvidence:[a],claims:{
   resolved:absent,outstandingIntent:supported,declined:absent,callbackRequested:supported}}}),
  classifyLifecycle:make("lifecycle",lifecycle),classifyContact:make("contact",contact),
  classifyAssociation:async args=>{calls.push("association");
   assert.deepEqual(args.schema,continuitySchema());
   assert.ok(!("conversation" in args));assert.ok(!JSON.stringify(args.referenceInput).includes("WITHHELD_ASSISTANT_CONTEXT"));
   assert.ok(args.referenceInput.patientTurns.every(t=>t.role==="patient"));
   return associate?associate(structuredClone(proposal),args,r):change(structuredClone(proposal),"association",args);
  }};
 return {calls,opts,run:()=>createRequestContinuityReview(opts)(input),r,cat};
}
test("cross-turn explicit topic continuity offers a separate provisional candidate and preserves the base verbatim",async()=>{
 const m=setup(),out=await m.run(),base=await createEvidenceSpanReview(m.opts)(fixture);
 assert.deepEqual(out.base,base);assert.equal(out.base.status,"hold");
 assert.equal(out.base.links[1].status,"unlinked");assert.equal(out.base.links[0].status,"candidate");
 assert.equal(out.continuity.status,"candidate_only");assert.deepEqual(out.continuity.results,[
  {preferenceId:2,preferenceRevision:1,status:"candidate_only",reason:"cross_turn_patient_witnesses",requestId:1,requestRevision:1}]);
 assert.equal(out.continuity.executionAuthorized,false);assert.equal(m.calls.filter(x=>x==="association").length,1);
 assert.ok(!JSON.stringify(out).includes("invoice"));assert.ok(!JSON.stringify(out).includes("WITHHELD_ASSISTANT_CONTEXT"));
});
test("Thai patient topic continuity uses original script, not an English phrase list",async()=>{
 const input=voice(["ขอสอบถามเรื่องใบเสร็จ","WITHHELD_ASSISTANT_CONTEXT","โทรกลับเรื่องใบเสร็จด้วยค่ะ"]);
 const m=setup({input,language:"th"}),out=await m.run();
 assert.equal(out.continuity.status,"candidate_only",JSON.stringify(out.continuity));
 assert.equal(out.continuity.results[0].requestId,1);assert.equal(m.calls.length,5);
});
test("Messenger uses the same sidecar while preserving the original channel and inputs",async()=>{
 const input={channel:"messenger",complete:true,exchanges:[{message:fixture.turns[0].message,reply:"WITHHELD_ASSISTANT_CONTEXT"},
  {message:fixture.turns[2].message,reply:"This is a simulation."},{message:"Thanks.",reply:null}]};
 const frozen=structuredClone(input),out=await setup({input}).run();
 assert.deepEqual(input,frozen);assert.equal(out.continuity.status,"candidate_only");
});
test("already scoped preferences do not cause an extra call",async()=>{
 const m=setup({change(v,s){if(s==="lifecycle")v.review.events.push(event(1,"follow_up","correct",3,
  m.r(3,"Keep the callback for the invoice")));return v;}}),out=await m.run();
 assert.equal(out.continuity.status,"skipped");assert.equal(m.calls.length,4);
});
test("model uncertainty remains unresolved, never guessed by ID, order or elimination",async()=>{
 const m=setup({associate(v){return {associations:[{preferenceId:2,preferenceRevision:1,state:"unresolved"}]};}}),out=await m.run();
 assert.equal(out.continuity.status,"hold");assert.equal(out.continuity.results[0].reason,"model_uncertain");
});
test("stale/foreign request, incompatible target, and closed request remain held",async()=>{
 for(const mutate of [a=>a.requestRevision=2,a=>a.requestId=99,a=>a.requestId=2]){
  const out=await setup({associate(v){mutate(v.associations[0]);return v;}}).run();
  assert.equal(out.continuity.status,"hold");
 }
 const m=setup({change(v,s){if(s==="lifecycle")v.review.events.push(event(1,"follow_up","withdraw",5,m.r(5,"Thanks")));return v;}}),out=await m.run();
 assert.equal(out.continuity.status,"hold");assert.equal(out.continuity.results[0].reason,"invalid_current_target");
});
test("assistant, nonexistent, reversed, early and unrelated bridge evidence cannot produce a candidate",async()=>{
 for(const mutate of [(v,r)=>v.bridge=r(2,"WITHHELD_ASSISTANT_CONTEXT"),
  v=>v.bridge={startId:99999,endId:99999},v=>v.bridge={startId:v.bridge.endId,endId:v.bridge.startId},
  (v,r)=>v.bridge=r(1,"a follow-up about my invoice"),(v,r)=>v.bridge=r(5,"Thanks"),
  (v,r)=>v.bridge=r(3,"For the receipt send a text instead")]){
  const out=await setup({associate(v,args,r){mutate(v.associations[0],r);return v;}}).run();
  assert.equal(out.continuity.status,"hold");
 }
});
test("mismatching topic witness and non-unique repeated topic across competing requests stay held",async()=>{
 let out=await setup({associate(v,args,r){v.associations[0].bridgeTopic=r(3,"receipt");return v;}}).run();
 assert.equal(out.continuity.results[0].reason,"topic_witness_missing");
 const m=setup({change(v,s){if(s==="lifecycle")v.review.events[1].evidence=[m.r(1,"invoice and call about my receipt")];return v;}});out=await m.run();
 // Current receipt revision has no invoice, so this earlier anchor is not
 // evidence of a competing CURRENT request; test current ambiguous span below.
 assert.equal(out.continuity.status,"candidate_only");
 const n=setup({change(v,s){if(s==="lifecycle")v.review.events[2].evidence=[n.r(3,"For the receipt send a text instead. Keep the callback for the invoice")];return v;}});out=await n.run();
 assert.notEqual(out.continuity.status,"candidate_only");
});
test("another current request sharing the literal topic prevents a cross-turn candidate",async()=>{
 const input=voice(["Please arrange a follow-up about my invoice and call about my receipt.",
  "WITHHELD_ASSISTANT_CONTEXT","For the receipt send a text instead. Keep the callback for the invoice.",
  "This is a simulation.","I also have a separate invoice question."]);
 const m=setup({input,change(v,s){
  if(s==="lifecycle")v.review.events.push(event(3,"follow_up","open",5,m.r(5,"a separate invoice question")));
  return v;
 }}),out=await m.run();
 assert.equal(out.continuity.results[0].reason,"competing_evidence");
});
test("an already ambiguous preference is not repaired by the additional classifier",async()=>{
 const m=setup({change(v,s){
  if(s==="lifecycle")v.review.events[2].evidence=[m.r(3,"For the receipt send a text instead. Keep the callback for the invoice")];
  if(s==="contact")v.review.events[1].evidence=[m.r(3,"For the receipt send a text instead. Keep the callback for the invoice")];
  return v;
 }}),out=await m.run();
 assert.equal(out.continuity.status,"skipped");assert.ok(!m.calls.includes("association"));
});
test("incomplete, safety-positive, malformed grounding, and baseline disagreement skip association",async()=>{
 const partial=setup({input:{...fixture,complete:false}});assert.equal((await partial.run()).continuity.status,"skipped");assert.ok(!partial.calls.includes("association"));
 for(const transform of [
  (v,s)=>s==="urgency"?{urgencySignal:{value:"present",evidence:[{turn:1,quote:"invoice"}]}}:v,
  (v,s)=>{if(s==="lifecycle")v.review.events[0].evidence=[{startId:99999,endId:99999}];return v;},
  (v,s)=>{if(s==="baseline")v.review.claims.callbackRequested={state:"absent"};return v;}
 ]){
  const m=setup({change:transform}),out=await m.run();assert.equal(out.continuity.status,"skipped");assert.ok(!m.calls.includes("association"));
 }
});
test("invalid scope response, duplicates, extra keys, absent response or timeout hold with no retry",async()=>{
 for(const associate of [v=>({associations:[]}),v=>({associations:[v.associations[0],v.associations[0]]}),
  v=>{v.associations[0].preferenceRevision=2;return v;},v=>{v.associations[0].extra=true;return v;},
  ()=>null,()=>new Promise(()=>{})]){
  const m=setup({associate,timeoutMs:50}),out=await m.run();assert.equal(out.continuity.status,"hold");
  assert.equal(m.calls.filter(x=>x==="association").length,1);
 }
});
test("concurrent invocations use isolated evidence and require an explicitly injected classifier",async()=>{
 const m=setup();assert.throws(()=>createRequestContinuityReview({...m.opts,classifyAssociation:null}),/Explicit/);
 const f=createRequestContinuityReview(m.opts),[a,b]=await Promise.all([f(fixture),f(fixture)]);
 assert.deepEqual(a,b);assert.equal(m.calls.filter(x=>x==="association").length,2);
});
