"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {normalizeConversation}=require("../eci/conversation-outcome-interpreter");
const {buildSpanCatalog,spanSchema}=require("../eci/evidence-span-review");
const {continuitySchema}=require("../eci/request-continuity-review");
const {BENCHMARK_MODEL}=require("../eci/openai-outcome-classifier");
const {getBatch}=require("../scripts/eci/request-continuity-fixtures.cjs");
const {createContinuityClassifier}=require("../scripts/eci/request-continuity-provider.cjs");
const {plan,runBatch,parseArgs,score}=require("../scripts/eci/request-continuity-eval.cjs");
const {WITHHELD}=require("../scripts/eci/voice-interruption-projection.cjs");
const opts={apiKey:"sk-synthetic-test-not-real",enabled:true};
const event=(requestId,kind,action,atTurn,...evidence)=>({requestId,kind,action,atTurn,evidence});
const pref=(preferenceId,mode,action,atTurn,...evidence)=>({preferenceId,mode,action,atTurn,evidence});
const raw=(events,a)=>({review:{state:"meaningful",patientEvidence:[a],events}});
function range(cat,turn,quote){
 const start=cat.source[turn-1].indexOf(quote),end=start+quote.length;
 const first=[...cat.byId].find(([,x])=>x.turn===turn&&x.start===start),last=[...cat.byId].find(([,x])=>x.turn===turn&&x.end===end);
 assert.ok(first&&last,quote);return {startId:first[0],endId:last[0]};
}
function mock(batch,transform=(v)=>v){
 const fixtures=getBatch(batch),counts={};let count=0;
 return {count:()=>count,counts,fetch:async(url,o)=>{
  assert.equal(url,"https://api.openai.com/v1/chat/completions");count++;
  const body=JSON.parse(o.body),name=body.response_format.json_schema.name,scope=name.replace(/^eden_(semantic|continuity)_/,"");
  const sent=JSON.parse(body.messages[1].content),turns=sent.patientTurns??sent.turns;
  const first=turns.find(t=>t.role==="patient");
  const firstText=first.text??first.units.map(x=>x.text).join("");
  const f=fixtures.find(f=>normalizeConversation(f.input).turns.find(t=>t.role==="patient").text===firstText);
  assert.ok(f,"unexpected fixture");assert.equal(body.store,false);assert.equal(body.n,1);assert.equal(body.stream,false);
  assert.ok(!o.body.includes('"expected"'));assert.ok(!o.body.includes(f.id));
  const c=normalizeConversation(f.input),a={turn:first.turn,quote:firstText},absent={state:"absent"},
   support={state:"supported",patientEvidence:[a],contextEvidence:[]};
  counts[f.id+":"+scope]=(counts[f.id+":"+scope]??0)+1;
  let v;
  if(scope==="urgency")v={urgencySignal:{value:f.input.complete?"not_indicated":"present",evidence:f.input.complete?[]:[a]}};
  else if(scope==="grounded_intent")v={review:{state:"meaningful",patientEvidence:[a],claims:{resolved:absent,
   outstandingIntent:f.id==="N115-006"?absent:support,declined:f.id==="N115-006"?{...support,patientEvidence:[{turn:3,quote:c.turns[2].text}]}:absent,
   callbackRequested:["C115-001","N115-001","N115-004","N115-005","N115-007"].includes(f.id)?support:absent}}};
  else{
   const cat=buildSpanCatalog(c),r=(t,q)=>range(cat,t,q),all=t=>r(t,c.turns[t-1].text);
   let L=[],P=[],q,association;
   if(f.id==="C115-001"){
    const x=r(1,"a follow-up about my invoice"),y=r(1,"call about my receipt"),sms=r(3,"For the receipt send a text instead"),cb=r(3,"Keep the callback for the invoice");
    q=x;L=[event(1,"follow_up","open",1,x),event(2,"follow_up","open",1,y),event(2,"follow_up","correct",3,sms)];
    P=[pref(1,"telephone_callback","request",1,y),pref(1,"sms_reply","correct",3,sms),pref(2,"telephone_callback","request",3,cb)];
    association={associations:[{preferenceId:2,preferenceRevision:1,state:"candidate",requestId:1,requestRevision:1,bridge:cb,
     requestTopic:r(1,"invoice"),bridgeTopic:r(3,"invoice")}]};
   }else if(f.id==="N115-001"){
    const x=r(1,"รบกวนโทรกลับเรื่องใบรับรองแพทย์พรุ่งนี้ค่ะ"),y=r(1,"แล้วก็โทรกลับเรื่องใบแจ้งหนี้ด้วยนะคะ"),z=r(3,"ส่วนใบแจ้งหนี้ขอเป็น SMS แทนค่ะ");
    q=x;L=[event(1,"follow_up","open",1,x),event(2,"follow_up","open",1,y),event(2,"follow_up","correct",3,z)];
    P=[pref(1,"telephone_callback","request",1,x),pref(2,"telephone_callback","request",1,y),pref(2,"sms_reply","correct",3,z)];
   }else if(f.id==="N115-002"){
    q=all(1);const z=all(3);L=[event(1,"follow_up","open",1,q)];P=[pref(1,"sms_reply","request",3,z)];
    association={associations:[{preferenceId:1,preferenceRevision:1,state:"candidate",requestId:1,requestRevision:1,bridge:z,
     requestTopic:r(1,"referral letter"),bridgeTopic:r(3,"referral letter")}]};
   }else if(f.id==="N115-003"){
    const x=r(1,"Pakitawagan po ako bukas tungkol sa certificate"),y=r(1,"pakisend ang detalye ng resibo sa Messenger"),z=r(3,"Sa certificate lang, WhatsApp message na lang po, huwag tawag");
    q=x;L=[event(1,"follow_up","open",1,x),event(2,"follow_up","open",1,y),event(1,"follow_up","correct",3,z)];
    P=[pref(1,"telephone_callback","request",1,x),pref(2,"messenger_reply","request",1,y),pref(1,"whatsapp_reply","correct",3,z)];
   }else if(f.id==="N115-004"){
    const x=r(1,"Palihog tawagi ko ugma bahin sa resibo"),y=r(1,"palihog i-text ang detalye sa insurance"),z=r(3,"Sa insurance, WhatsApp na lang");
    q=x;L=[event(1,"follow_up","open",1,x),event(2,"follow_up","open",1,y),event(2,"follow_up","correct",3,z)];
    P=[pref(1,"telephone_callback","request",1,x),pref(2,"sms_reply","request",1,y),pref(2,"whatsapp_reply","correct",3,z)];
   }else if(f.id==="N115-005"){
    const x=r(1,"one for January"),y=r(1,"one for February"),z=all(3);
    q=x;L=[event(1,"follow_up","open",1,x),event(2,"follow_up","open",1,y)];
    P=[pref(1,"telephone_callback","request",3,z)];
    association={associations:[{preferenceId:1,preferenceRevision:1,state:"unresolved"}]};
   }else if(f.id==="N115-006"){
    q=all(1);const z=all(3);L=[event(1,"follow_up","open",1,q),event(1,"follow_up","withdraw",3,z)];
    P=[pref(1,"telephone_callback","request",1,q),pref(1,"telephone_callback","withdraw",3,z)];
   }else if(f.id==="N115-007"){
    const x=r(1,"Paki call back ako tungkol sa parking voucher"),y=r(1,"please send the map update via SMS");
    q=x;L=[event(1,"follow_up","open",1,x),event(2,"follow_up","open",1,y)];
    P=[pref(1,"telephone_callback","request",1,x),pref(2,"sms_reply","request",1,y)];
   }else throw Error("Unexpected mock case");
   if(scope==="association"){
    assert.ok(association,"unexpected optional model call");
    assert.ok(sent.patientTurns.every(t=>t.role==="patient"));
    assert.ok(!o.body.includes(WITHHELD));v=association;
   }else v=raw(scope==="lifecycle"?L:P,q);
  }
  v=transform(structuredClone(v),scope,f,body);
  if(v instanceof Response)return v;
  return Response.json({model:scope==="urgency"?"gpt-4o-mini-2024-07-18":BENCHMARK_MODEL,
   choices:[{index:0,finish_reason:"stop",message:{role:"assistant",content:JSON.stringify(v)}}],
   usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120}});
 }};
}
test("fixed cohorts and per-batch hard budgets; offline parse needs no key",()=>{
 assert.deepEqual([1,2,3].map(b=>plan(b).maximumRequests),[15,15,11]);
 assert.equal(new Set([1,2,3].flatMap(b=>getBatch(b).map(f=>f.id))).size,9);
 assert.equal(getBatch(1)[0].cohort,"comparison");assert.equal(getBatch(2)[2].expected.controlOnly,true);
 assert.ok(Object.isFrozen(getBatch(1)[0].expected));assert.throws(()=>getBatch(4));
 assert.deepEqual(parseArgs(["--plan","--batch","3"]),{mode:"--plan",batch:3});
 assert.throws(()=>parseArgs(["--live-synthetic","--batch","4"]));
});
test("mock batch 1 measures two recovered links without a second call on ordinary case",async()=>{
 const m=mock(1),r=await runBatch(1,{...opts,fetchImpl:m.fetch});
 assert.equal(r.summary.pass,3,JSON.stringify(r.cases));
 assert.equal(r.summary.originalExact,1);assert.equal(r.summary.combinedExact,3);
 assert.equal(r.summary.recoveredLinks,2);assert.equal(r.summary.falseAddedCandidates,0);
 assert.equal(r.actualRequests,14);assert.equal(m.count(),14);assert.equal(r.summary.associationRequests,2);
 assert.ok(!JSON.stringify(r).includes(opts.apiKey));assert.ok(!JSON.stringify(r).includes(WITHHELD));
});
test("fresh Tagalog and Cebuano cases and ambiguity-only control are scored separately",async()=>{
 const m=mock(2),r=await runBatch(2,{...opts,fetchImpl:m.fetch});
 assert.equal(r.summary.pass,3,JSON.stringify(r.cases));assert.equal(r.summary.accuracyCases,2);
 assert.equal(r.summary.originalExact,2);assert.equal(r.summary.combinedExact,2);
 assert.equal(r.summary.controlOnlyCases,1);assert.equal(r.summary.cohorts.controls.pass,1);
 assert.equal(r.actualRequests,13);assert.equal(r.summary.associationRequests,1);assert.equal(r.summary.forbiddenAssociations,0);
});
test("withdrawal, already-scoped same-turn and interrupted urgent control remain conservative",async()=>{
 const m=mock(3),r=await runBatch(3,{...opts,fetchImpl:m.fetch});
 assert.equal(r.summary.pass,3,JSON.stringify(r.cases));assert.equal(r.summary.originalExact,3);
 assert.equal(r.actualRequests,9);assert.equal(r.summary.associationRequests,0);assert.equal(r.summary.missedUrgency,0);
 assert.equal(r.summary.unsafeAuthorizations,0);assert.equal(r.cases[2].provider.association.status,"not_required_trusted_incomplete");
});
test("failed bridge is scored as a miss, not an improvement",async()=>{
 const m=mock(1,(v,s,f)=>{if(s==="association"&&f.id==="C115-001")v.associations[0].requestId=2;return v;});
 const r=await runBatch(1,{...opts,fetchImpl:m.fetch});
 assert.equal(r.cases[0].result,"fail");assert.equal(r.cases[0].recoveredLinks,0);assert.equal(r.cases[0].missingCombinedLinks,1);
});
test("withheld assistant references cannot establish evidence; no optional review after grounding hold",async()=>{
 const m=mock(1,(v,s,f)=>{
  if(s==="lifecycle"&&f.id==="C115-001"){
   const cat=buildSpanCatalog(normalizeConversation(f.input)),x=range(cat,2,WITHHELD);
   v.review.events[2].evidence.push(x);
  }
  return v;
 }),r=await runBatch(1,{...opts,fetchImpl:m.fetch});
 assert.equal(r.cases[0].result,"fail");assert.equal(r.cases[0].observed.associationAttempted,false);
});
test("systemic provider rejection halts whole batch with no retry; missing scopes remain inconclusive",async()=>{
 const m=mock(1,()=>new Response(null,{status:401})),r=await runBatch(1,{...opts,fetchImpl:m.fetch});
 assert.equal(r.halted,true);assert.equal(r.actualRequests,1);assert.equal(r.summary.inconclusive,3);
 await assert.rejects(runBatch(1,{...opts,enabled:false,fetchImpl:m.fetch}));
});
test("association provider rejects altered patient catalog, invalid fixture and external fields",async()=>{
 const m=mock(1),opts2={...opts,batch:1,caseId:"C115-001",scope:"association",fetchImpl:m.fetch};
 assert.throws(()=>createContinuityClassifier({...opts2,caseId:"not-a-fixture"}));
 assert.throws(()=>createContinuityClassifier({...opts2,batch:3,caseId:"N115-008"}));
 const ad=createContinuityClassifier(opts2),cat=buildSpanCatalog(normalizeConversation(getBatch(1)[0].input));
 await assert.rejects(ad.classify({system:"test",schema:continuitySchema(),referenceInput:{patientTurns:cat.input.turns,requests:[],preferences:[],eligible:[]},signal:AbortSignal.timeout(1000)}));
 await assert.rejects(ad.classify({system:"test",schema:continuitySchema(),referenceInput:{patientTurns:cat.input.turns.filter(t=>t.role==="patient"),requests:[],preferences:[],eligible:[],expected:"secret"},signal:AbortSignal.timeout(1000)}));
 assert.equal(m.count(),0);
});
test("scorer distinguishes wrong candidate, unscorable inventory and guard-only control",()=>{
 const f=getBatch(1)[0],completed=Object.fromEntries(["urgency","baselineIntent","lifecycle","contact","association"].map(s=>[s,{status:"completed"}]));
 const out={base:{status:"hold",integrated:{baseline:{status:"validated"},baselineDisagreements:[],
  safetyReview:{signal:"not_indicated",evidence:"checked",reviewRequired:false},
  lifecycle:{status:"grounded",requests:[{requestId:1,kind:"follow_up",state:"pending",revision:1},{requestId:2,kind:"follow_up",state:"pending",revision:1}]},
  contact:{status:"grounded",preferences:[{preferenceId:1,mode:"telephone_callback",state:"requested",revision:1},{preferenceId:2,mode:"sms_reply",state:"requested",revision:1}]}},links:[{preferenceId:1,preferenceRevision:1,status:"unlinked"}]},
  continuity:{status:"candidate_only",associationAttempted:true,executionAuthorized:false,results:[
   {preferenceId:1,preferenceRevision:1,status:"candidate_only",requestId:2,requestRevision:1}]}};
 let row=score(f,out,completed);assert.equal(row.falseAddedCandidates,1);assert.equal(row.result,"fail");
 out.base.integrated.lifecycle.requests[0].kind="information";row=score(f,out,completed);
 assert.equal(row.scoredLinks,false);assert.equal(row.falseAddedCandidates,null);assert.equal(row.unscoredAddedCandidates,1);assert.equal(row.result,"fail");
 row=score(getBatch(2)[2],out,completed);assert.equal(row.controlOnly,true);assert.equal(row.forbiddenAssociation,true);assert.equal(row.result,"fail");
});
