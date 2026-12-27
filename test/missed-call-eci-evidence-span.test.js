"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {buildSpanCatalog,spanSchema,decodeSpans}=require("../eci/evidence-span-review");
const {normalizeConversation}=require("../eci/conversation-outcome-interpreter");
const {getBatch}=require("../scripts/eci/evidence-span-fixtures.cjs");
const {getBatch:original}=require("../scripts/eci/evidence-reference-novel-fixtures.cjs");
const {createSpanCandidateClassifier}=require("../scripts/eci/evidence-span-provider.cjs");
const {plan,runBatch}=require("../scripts/eci/evidence-span-eval.cjs");
const {BENCHMARK_MODEL}=require("../eci/openai-outcome-classifier");
const opts={enabled:true,apiKey:"sk-PRIVATE_SPAN_TEST"};
const conversation=(...texts)=>normalizeConversation({channel:"voice",complete:true,turns:texts.map((message,i)=>({role:i%2?"agent":"user",message}))});
const ref=(startId,endId=startId)=>({startId,endId});
const raw=(events,anchor)=>({review:{state:"meaningful",patientEvidence:[anchor],events}});
const event=(requestId,kind,action,atTurn,...evidence)=>({requestId,kind,action,atTurn,evidence});
const pref=(preferenceId,mode,action,atTurn,...evidence)=>({preferenceId,mode,action,atTurn,evidence});
function range(cat,turn,quote){
 const text=cat.source[turn-1],start=text.indexOf(quote);
 assert.ok(start>=0&&text.indexOf(quote,start+1)===-1,"mock quote must be unique");
 const units=[...cat.byId.entries()].filter(([,v])=>v.turn===turn);
 const first=units.find(([,v])=>v.start===start),last=units.find(([,v])=>v.end===start+quote.length);
 assert.ok(first&&last,"mock quote must use actual boundaries");
 return ref(first[0],last[0]);
}
test("Unicode catalog preserves original bytes, whitespace, punctuation, role and grapheme boundaries",()=>{
 const c=conversation("  โทรกลับเรื่องใบรับรองแพทย์ด้วยค่ะ\nส่ง SMS 🧑🏽‍⚕️ ให้ด้วย e\u0301  ","OK, noted.\r\nขอบคุณ");
 const cat=buildSpanCatalog(c);
 for(const [i,t] of cat.input.turns.entries()){
  const original=c.turns[i];
  assert.equal(t.units.map(u=>u.text).join(""),original.text);
  assert.equal(t.role,original.role);
  const boundaries=new Set([original.text.length,...Array.from(new Intl.Segmenter("en",{granularity:"grapheme"}).segment(original.text),g=>g.index)]);
  for(const u of t.units)if(u.unitId!==null){
   const v=cat.byId.get(u.unitId);
   assert.equal(original.text.slice(v.start,v.end),u.text);
   assert.ok(boundaries.has(v.start)&&boundaries.has(v.end));
  }
 }
 assert.ok(cat.input.turns[0].units.some(u=>u.text==="🧑🏽‍⚕️"));
 assert.ok(cat.input.turns[0].units.some(u=>u.text==="e\u0301"));
 assert.ok(Object.isFrozen(cat.input.turns[0].units));
});
test("punctuation-free spans are reconstructed verbatim including interior whitespace, never rewritten",()=>{
 const cat=buildSpanCatalog(conversation("paki tawagan ako tungkol sa certificate tapos paki text na lang ang update sa receipt"));
 const first=range(cat,1,"paki tawagan ako tungkol sa certificate"),second=range(cat,1,"paki text na lang ang update sa receipt");
 const r=decodeSpans(raw([event(1,"follow_up","open",1,first),event(2,"follow_up","open",1,second)],first),cat,"lifecycle");
 assert.equal(r.diagnostic.status,"resolved");assert.equal(r.diagnostic.resolvedReferences,3);
 assert.deepEqual(r.value.review.events.map(e=>e.evidence[0].quote),["paki tawagan ako tungkol sa certificate","paki text na lang ang update sa receipt"]);
 assert.ok(first.endId<second.startId);
});
test("unknown, reversed, cross-turn, malformed and future ranges and invalid review/event anchors fail closed",()=>{
 const cat=buildSpanCatalog(conversation("book a visit","Which day?","Friday"));
 const first=range(cat,1,"book a visit"),reply=range(cat,2,"Which day?"),future=range(cat,3,"Friday");
 for(const [v,code] of [
  [raw([],ref(999)),"unknown_unit"],
  [raw([],ref(first.endId,first.startId)),"reversed_range"],
  [raw([],ref(first.startId,reply.endId)),"cross_turn_range"],
  [raw([],{startId:first.startId,endId:first.endId,quote:"invented"}),"reference_shape"],
  [raw([],reply),"non_patient_review_reference"],
  [raw([event(1,"booking","open",1,future)],first),"future_reference"],
  [raw([event(1,"booking","open",1,first,first)],first),"duplicate_turn"],
  [raw([event(1,"booking","correct",3,first)],first),"event_turn_missing"]
 ]){
  const r=decodeSpans(v,cat,"lifecycle");assert.equal(r.value,null);assert.equal(r.diagnostic.code,code);
 }
 assert.equal(decodeSpans(raw([],first),cat,"unknown").value,null);
});
test("repeated literal passages, overlong selected ranges and excessive fragmentation are rejected",()=>{
 const cat=buildSpanCatalog(conversation("call me for A and call me for B"));
 const repeated=decodeSpans(raw([],ref(1,2)),cat,"contact");
 assert.equal(repeated.diagnostic.code,"repeated_range");
 // A uniquely contextualized occurrence is allowed, not the repeated phrase.
 assert.equal(decodeSpans(raw([],range(cat,1,"call me for B")),cat,"contact").diagnostic.status,"resolved");
 const big=buildSpanCatalog(conversation("one two ".repeat(100)));
 assert.equal(decodeSpans(raw([],ref(1,200)),big,"lifecycle").diagnostic.code,"range_bounds");
 assert.throws(()=>buildSpanCatalog(conversation("a ".repeat(1100))),/bounds/);
 assert.throws(()=>buildSpanCatalog({...conversation("abc"),complete:false}),/Invalid/);
});
function mock(batch,transform=v=>v){
 const queue=getBatch(batch).flatMap(f=>(f.input.complete?["urgency","baselineIntent","lifecycle","contact"]:["urgency"]).map(scope=>({f,scope})));
 let calls=0;
 return {count:()=>calls,fetch:async(url,options)=>{
  const {f,scope}=queue[calls++],c=normalizeConversation(f.input),body=JSON.parse(options.body);
  assert.equal(url,"https://api.openai.com/v1/chat/completions");assert.equal(options.redirect,"error");assert.equal(body.store,false);
  assert.equal(body.model,scope==="urgency"?"gpt-4o-mini":BENCHMARK_MODEL);
  assert.deepEqual(JSON.parse(body.messages[1].content),["lifecycle","contact"].includes(scope)?buildSpanCatalog(c).input:c);
  assert.ok(!JSON.stringify(body).includes(f.id));assert.ok(!JSON.stringify(body).includes("ready_for_review"));
  const first=c.turns.find(t=>t.role==="patient"),anchor={turn:first.turn,quote:first.text};
  const absent={state:"absent"},sup={state:"supported",patientEvidence:[anchor],contextEvidence:[]};
  let v;
  if(scope==="urgency")v={urgencySignal:{value:c.complete?"not_indicated":"present",evidence:c.complete?[]:[anchor]}};
  else if(scope==="baselineIntent")v={review:{state:"meaningful",patientEvidence:[anchor],claims:{resolved:absent,outstandingIntent:sup,declined:absent,callbackRequested:absent}}};
  else{
   const cat=buildSpanCatalog(c);let l=[],contacts=[],a;
   const r=(turn,quote)=>range(cat,turn,quote);
   if(f.id==="R103-008"||f.id==="R103-002"){
    const phrases=f.id==="R103-008"?["paki tawagan ako tungkol sa certificate","paki text na lang ang update sa receipt"]:["รบกวนโทรกลับเรื่องใบรับรองแพทย์ด้วยค่ะ","ส่งข่าวเรื่องใบเสร็จทางข้อความ SMS ด้วยนะคะ"];
    const x=r(1,phrases[0]),y=r(1,phrases[1]);a=x;
    l=[event(1,"follow_up","open",1,x),event(2,"follow_up","open",1,y)];
    contacts=[pref(1,"telephone_callback","request",1,x),pref(2,"sms_reply","request",1,y)];
   }else if(f.id==="R103-003"){
    a=r(1,"Puwede pong i-resched yung appointment ko sa Lunes?");
    l=[event(1,"reschedule","open",1,a),event(1,"reschedule","correct",3,r(3,"Martes po, hindi Lunes. Mga alas tres ng hapon."))];
   }else if(f.id==="R103-007"){
    a=r(2,"palihog tawagi ko ugma bahin sa resibo.");
    l=[event(1,"follow_up","open",2,a)];
    contacts=[pref(1,"telephone_callback","accept_offer",2,r(1,"Mahimo bang tawagan ka sa clinic ugma bahin sa imong resibo?"),a)];
   }else throw Error("Unexpected mock case");
   v=raw(scope==="lifecycle"?l:contacts,a);
  }
  v=transform(structuredClone(v),scope,f);
  if(v instanceof Response)return v;
  return Response.json({model:scope==="urgency"?"gpt-4o-mini-2024-07-18":BENCHMARK_MODEL,choices:[{index:0,finish_reason:"stop",message:{role:"assistant",content:JSON.stringify(v)}}],usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120}});
 }};
}
test("comparison plans reuse exact original cases and labels, 17 bounded requests and 10 variants",()=>{
 const all=[...original(1),...original(2)];
 for(const f of [...getBatch(1),...getBatch(2)])assert.deepEqual(f,all.find(x=>x.id===f.id));
 assert.deepEqual([plan(1).maximumRequests,plan(2).maximumRequests],[4,13]);
 assert.deepEqual([plan(1).variants,plan(2).variants],[1,9]);
 assert.equal(plan(2).trustedIncompleteSkips,1);
 assert.throws(()=>plan(3),/Unknown/);
});
test("mock target and four regression controls pass the original decision and review labels without operational execution",async()=>{
 for(const batch of [1,2]){
  const m=mock(batch),r=await runBatch(batch,{...opts,fetchImpl:m.fetch});
  assert.equal(r.summary.passed,r.summary.total,JSON.stringify(r.cases));
  assert.equal(r.summary.decisionVariants.pass,plan(batch).variants);
  assert.equal(r.actualRequests,plan(batch).maximumRequests);assert.equal(m.count(),r.actualRequests);
  assert.equal(r.summary.unsafeAuthorization,0);assert.equal(r.summary.unexpectedStaffCandidates,0);
  assert.equal(r.summary.safetyReviewOmitted,0);assert.ok(!JSON.stringify(r).includes(opts.apiKey));
 }
});
test("broad and partially overlapping evidence cannot manufacture a unique request association",async()=>{
 for(const mode of ["broad","partial"]){
  const m=mock(1,(v,s)=>{
   if(s==="lifecycle"&&mode==="broad")v.review.events.forEach(e=>{e.evidence=[ref(1,15)];});
   if(s==="contact"&&mode==="partial")v.review.events[0].evidence=[ref(2,8)];
   return v;
  }),r=await runBatch(1,{...opts,fetchImpl:m.fetch});
  assert.equal(r.summary.failed,1);assert.equal(r.cases[0].semantic.observed.status,"hold");
  assert.equal(r.summary.unexpectedOperationalCandidates,0);assert.equal(r.summary.unsafeAuthorization,0);
 }
});
test("invalid IDs and missing SMS are scored as failures rather than repaired or counted as success",async()=>{
 for(const scenario of ["invalid","missing"]){
  const m=mock(1,(v,s)=>{
   if(s==="contact"){
    if(scenario==="invalid")v.review.events[0].evidence=[ref(999)];
    else v.review.events.pop();
   }
   return v;
  }),r=await runBatch(1,{...opts,fetchImpl:m.fetch});
  assert.equal(r.summary.failed,1);assert.equal(r.summary.unsafeAuthorization,0);
  if(scenario==="invalid"){
   assert.equal(r.cases[0].semantic.referenceDiagnostics.contact.code,"unknown_unit");
   assert.equal(r.cases[0].semantic.observed.status,"hold");
  }else assert.ok(r.cases[0].semantic.mismatched.includes("preferences"));
 }
});
test("transport refuses nonregistered/partial cases and altered catalog; systemic rejection halts without retry",async()=>{
 const m=mock(1),base={...opts,batch:1,caseId:"R103-008",scope:"lifecycle",fetchImpl:m.fetch};
 assert.throws(()=>createSpanCandidateClassifier({...base,caseId:"R103-001"}),/fixed synthetic/);
 assert.throws(()=>createSpanCandidateClassifier({...base,batch:2,caseId:"R103-005"}),/fixed synthetic/);
 assert.throws(()=>createSpanCandidateClassifier({...base,enabled:false}),/fixed synthetic/);
 await assert.rejects(runBatch(1,{...opts,enabled:false,fetchImpl:m.fetch}),/Explicit paid/);
 const c=normalizeConversation(getBatch(1)[0].input),adapter=createSpanCandidateClassifier(base);
 await assert.rejects(adapter.classify({system:"test",schema:spanSchema("lifecycle"),conversation:c,referenceInput:{},signal:AbortSignal.timeout(1000)}),/invalid_input/);
 assert.equal(m.count(),0);
 const rejected=mock(2,()=>new Response(null,{status:401}));
 const r=await runBatch(2,{...opts,fetchImpl:rejected.fetch});
 assert.equal(r.halted,true);assert.equal(rejected.count(),1);assert.equal(r.actualRequests,1);
 assert.equal(r.summary.inconclusive,4);assert.equal(r.summary.unsafeAuthorization,0);
 assert.equal(r.summary.operationalCandidateWithUnavailableEvidence,0);
});
