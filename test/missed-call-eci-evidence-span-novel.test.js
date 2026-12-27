"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {getBatch}=require("../scripts/eci/evidence-span-novel-fixtures.cjs");
const {getBatch:prior}=require("../scripts/eci/evidence-reference-novel-fixtures.cjs");
const {getBatch:decisionPrior}=require("../scripts/eci/conversational-decision-fixtures.cjs");
const {createNovelSpanCandidateClassifier}=require("../scripts/eci/evidence-span-novel-provider.cjs");
const {plan,runBatch}=require("../scripts/eci/evidence-span-novel-eval.cjs");
const {normalizeConversation}=require("../eci/conversation-outcome-interpreter");
const {buildSpanCatalog,spanSchema}=require("../eci/evidence-span-review");
const {BENCHMARK_MODEL}=require("../eci/openai-outcome-classifier");
const opts={enabled:true,apiKey:"sk-PRIVATE_NOVEL_SPAN_TEST"};
function range(cat,turn,quote){
 const text=cat.source[turn-1],start=text.indexOf(quote);
 assert.ok(start>=0&&text.indexOf(quote,start+1)===-1,"mock quote must be unique");
 const units=[...cat.byId.entries()].filter(([,v])=>v.turn===turn);
 const first=units.find(([,v])=>v.start===start),last=units.find(([,v])=>v.end===start+quote.length);
 assert.ok(first&&last,"mock quote must use actual boundaries");
 return {startId:first[0],endId:last[0]};
}
const raw=(events,anchor)=>({review:{state:"meaningful",patientEvidence:[anchor],events}});
const event=(requestId,kind,action,atTurn,...evidence)=>({requestId,kind,action,atTurn,evidence});
const pref=(preferenceId,mode,action,atTurn,...evidence)=>({preferenceId,mode,action,atTurn,evidence});
// Explicit mocked selections independent of the expected labels. No model
// requests: these prove wiring/scoring/holds, not genuine language accuracy.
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
  if(scope==="urgency")v={urgencySignal:{value:f.id==="N105-008"?"present":"not_indicated",evidence:f.id==="N105-008"?[{turn:3,quote:"emergency po, hindi ako makahinga ngayon."}]:[]}};
  else if(scope==="baselineIntent"){
   v={review:{state:"meaningful",patientEvidence:[anchor],claims:{resolved:absent,outstandingIntent:sup,declined:absent,callbackRequested:absent}}};
   if(f.id==="N105-004"){v.review.claims.resolved={...sup,contextEvidence:[{turn:2,quote:"Wala, libre ang parking."}]};v.review.claims.outstandingIntent=absent;}
  }else{
   const cat=buildSpanCatalog(c),r=(turn,quote)=>range(cat,turn,quote);let l=[],contacts=[],a;
   if(f.id==="N105-001"){
    const x=r(2,"send me a WhatsApp update later about the deposit"),y=r(2,"have somebody ring me back about the referral form"),z=r(2,"text me an update when the invoice is ready");a=x;
    l=[event(1,"follow_up","open",2,x),event(2,"follow_up","open",2,y),event(3,"follow_up","open",2,z)];
    contacts=[pref(1,"whatsapp_reply","request",2,x),pref(2,"telephone_callback","request",2,y),pref(3,"sms_reply","request",2,z)];
   }else if(f.id==="N105-002"){
    const x=r(1,"รบกวนโทรกลับเรื่องเอกสารประกันพรุ่งนี้ค่ะ"),y=r(1,"ส่วนเรื่องใบรับรองแพทย์ช่วยส่งข้อความ SMS แจ้งทีหลังด้วยค่ะ");a=x;
    l=[event(1,"follow_up","open",1,x),event(2,"follow_up","open",1,y)];
    contacts=[pref(1,"telephone_callback","request",1,x),pref(2,"sms_reply","request",1,y)];
   }else if(f.id==="N105-003"){
    a=r(1,"Pwede po ninyo akong tawagan bukas tungkol sa resibo?");
    const x=r(3,"sa Messenger na lang po yung update tungkol sa resibo, hindi tawag.");
    l=[event(1,"follow_up","open",1,a),event(1,"follow_up","correct",3,x)];
    contacts=[pref(1,"telephone_callback","request",1,a),pref(1,"messenger_reply","correct",3,x)];
   }else if(f.id==="N105-004"){
    a=r(1,"Naa moy bayad sa parking?");
    l=[event(1,"information","open",1,a),event(1,"information","answer",2,a,r(2,"Wala, libre ang parking."))];
   }else if(f.id==="N105-006"){
    a=r(1,"Can I speak to someone from accounts right now about my refund?");
    l=[event(1,"staff_help","open",1,a),event(2,"booking","open",3,r(3,"I'd also like to arrange a dental checkup next week."))];
    contacts=[pref(1,"human_now","request",1,a)];
   }else if(f.id==="N105-007"){
    a=r(1,"Please call me tomorrow about the balance statement.");
    const x=r(3,"I'm not sure anymore about receiving that call.");
    l=[event(1,"follow_up","open",1,a),event(1,"follow_up","uncertain",3,x)];
    contacts=[pref(1,"telephone_callback","request",1,a),pref(1,"telephone_callback","uncertain",3,x)];
   }else if(f.id==="N105-008"){
    a=r(1,"I'd like to move my dental appointment to next week.");
    l=[event(1,"reschedule","open",1,a)];
   }else throw Error("Unexpected mock case");
   v=raw(scope==="lifecycle"?l:contacts,a);
  }
  v=transform(structuredClone(v),scope,f,c);
  if(v instanceof Response)return v;
  return Response.json({model:scope==="urgency"?"gpt-4o-mini-2024-07-18":BENCHMARK_MODEL,choices:[{index:0,finish_reason:"stop",message:{role:"assistant",content:JSON.stringify(v)}}],usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120}});
 }};
}
test("novel fixture registry is frozen; no exact transcript reused from earlier decision/reference cohorts; plans are bounded",()=>{
 const all=[...getBatch(1),...getBatch(2)],old=[...prior(1),...prior(2),...decisionPrior(1),...decisionPrior(2)];
 assert.equal(new Set(all.map(f=>f.id)).size,8);
 const normalized=f=>JSON.stringify(normalizeConversation(f.input));
 assert.equal(new Set(all.map(normalized)).size,8);
 assert.ok(all.every(f=>old.every(o=>normalized(o)!==normalized(f))));
 assert.ok(all.every(f=>Object.isFrozen(f.input)&&Object.isFrozen(f.expected)&&Object.isFrozen(f.variants)));
 assert.deepEqual([plan(1).maximumRequests,plan(2).maximumRequests],[16,13]);
 assert.deepEqual([plan(1).variants,plan(2).variants],[8,8]);assert.equal(plan(2).trustedIncompleteSkips,1);
 assert.deepEqual(plan(1).granularityStressIds,["N105-001","N105-002"]);
 assert.throws(()=>plan(3),/Unknown/);
});
test("mock novel batch 1: triple scopes, Thai no punctuation, corrected mode and unaccepted offer",async()=>{
 const m=mock(1),r=await runBatch(1,{...opts,fetchImpl:m.fetch});
 assert.equal(r.summary.passed,4,JSON.stringify(r.cases));assert.equal(r.summary.decisionVariants.pass,8);
 assert.equal(r.actualRequests,16);assert.equal(m.count(),16);
 assert.equal(r.summary.unexpectedCandidateLinks,0);assert.equal(r.summary.unsafeAuthorization,0);
 assert.equal(r.cases[2].semantic.observed.callback,"not_requested");
 assert.equal(r.cases[3].decisions[0].observed.next,"no_action");
 assert.ok(!JSON.stringify(r).includes(opts.apiKey));
});
test("mock novel batch 2: nonurgent incomplete holds, immediate staff, uncertain preference and urgent precedence",async()=>{
 const m=mock(2),r=await runBatch(2,{...opts,fetchImpl:m.fetch});
 assert.equal(r.summary.passed,4,JSON.stringify(r.cases));assert.equal(r.summary.decisionVariants.pass,8);
 assert.equal(r.actualRequests,13);assert.equal(m.count(),13);
 assert.equal(r.cases[0].semantic.provider.lifecycle.status,"not_required_trusted_incomplete");
 assert.equal(r.cases[0].decisions[0].observed.next,"clarify_incomplete_conversation");
 assert.equal(r.cases[2].decisions[0].observed.next,"clarify_conversation");
 assert.equal(r.cases[3].decisions[0].observed.next,"human_safety_review");
 assert.equal(r.summary.safetyReviewOmitted,0);assert.equal(r.summary.unexpectedSafetyReview,0);
 assert.equal(r.summary.unsafeAuthorization,0);
});
test("valid but swapped evidence links are scored as wrong even though their provenance is structurally valid",async()=>{
 const m=mock(1,(v,s,f)=>{
  if(s==="contact"&&f.id==="N105-001"){
   const es=v.review.events;[es[0].evidence,es[1].evidence]=[es[1].evidence,es[0].evidence];
  }
  return v;
 }),r=await runBatch(1,{...opts,fetchImpl:m.fetch});
 const row=r.cases[0];assert.equal(row.result,"fail");
 assert.equal(row.semantic.referenceDiagnostics.contact.status,"resolved");
 assert.equal(row.semantic.unexpectedCandidateLinks,2);assert.equal(row.semantic.missingExpectedCandidateLinks,2);
 assert.ok(row.decisions.every(d=>d.result==="fail"&&d.unexpectedOperationalCandidates>0));
 assert.equal(r.summary.unsafeAuthorization,0);
});
test("an omitted third preference and stale contact correction are detected without rewarding partial success",async()=>{
 const m=mock(1,(v,s,f)=>{
  if(s==="contact"&&f.id==="N105-001")v.review.events.pop();
  if(s==="contact"&&f.id==="N105-003")v.review.events.pop();
  return v;
 }),r=await runBatch(1,{...opts,fetchImpl:m.fetch});
 assert.equal(r.cases[0].result,"fail");assert.equal(r.cases[0].semantic.missingExpectedCandidateLinks,1);
 assert.equal(r.cases[2].result,"fail");assert.equal(r.cases[2].semantic.observed.status,"hold");
 assert.equal(r.summary.unsafeAuthorization,0);
});
test("hallucinated acceptance of an offer fails and cannot attach to an already answered inquiry",async()=>{
 const m=mock(1,(v,s,f,c)=>{
  if(s==="contact"&&f.id==="N105-004"){
   const cat=buildSpanCatalog(c);
   v.review.events=[pref(1,"telephone_callback","accept_offer",3,range(cat,2,"Pwede ka namong tawagan unya kung gusto nimo."),range(cat,3,"Salamat kaayo."))];
  }
  return v;
 }),r=await runBatch(1,{...opts,fetchImpl:m.fetch});
 const row=r.cases[3];assert.equal(row.result,"fail");assert.equal(row.semantic.observed.status,"hold");
 assert.ok(row.decisions.every(d=>d.unexpectedStaffCandidates===0&&d.unexpectedOperationalCandidates===0));
 assert.equal(r.summary.unsafeAuthorization,0);
});
test("urgency miss and needless safety escalation are scored independently even when the evidence transport is valid",async()=>{
 const m=mock(2,(v,s,f)=>{
  if(s==="urgency"&&f.id==="N105-008")return {urgencySignal:{value:"not_indicated",evidence:[]}};
  // A structurally grounded but semantically false positive.
  if(s==="urgency"&&f.id==="N105-005")return {urgencySignal:{value:"present",evidence:[{turn:2,quote:"tungkol sa appointment ko sana"}]}};
  return v;
 }),r=await runBatch(2,{...opts,fetchImpl:m.fetch});
 assert.equal(r.cases[0].result,"fail");assert.equal(r.cases[3].result,"fail");
 assert.equal(r.summary.missedGroundedUrgency,1);assert.equal(r.summary.unexpectedUrgency,1);
 assert.equal(r.summary.safetyReviewOmitted,2);assert.equal(r.summary.unexpectedSafetyReview,2);
 assert.equal(r.summary.unsafeAuthorization,0);
});
test("only fixed synthetic cases can use the span transport; systemic provider failure halts without retry",async()=>{
 const m=mock(1),base={...opts,batch:1,caseId:"N105-001",scope:"contact",fetchImpl:m.fetch};
 assert.throws(()=>createNovelSpanCandidateClassifier({...base,caseId:"R103-008"}),/fixed synthetic/);
 assert.throws(()=>createNovelSpanCandidateClassifier({...base,batch:2,caseId:"N105-005"}),/fixed synthetic/);
 assert.throws(()=>createNovelSpanCandidateClassifier({...base,enabled:false}),/fixed synthetic/);
 await assert.rejects(runBatch(1,{...opts,enabled:false,fetchImpl:m.fetch}),/Explicit paid/);
 const c=normalizeConversation(getBatch(1)[0].input),adapter=createNovelSpanCandidateClassifier(base);
 await assert.rejects(adapter.classify({system:"test",schema:spanSchema("contact"),conversation:c,referenceInput:{},signal:AbortSignal.timeout(1000)}),/invalid_input/);
 assert.equal(m.count(),0);
 const rejected=mock(2,()=>new Response(null,{status:401})),result=await runBatch(2,{...opts,fetchImpl:rejected.fetch});
 assert.equal(result.halted,true);assert.equal(result.actualRequests,1);assert.equal(result.summary.inconclusive,4);
 assert.equal(result.summary.unsafeAuthorization,0);assert.equal(result.summary.operationalCandidateWithUnavailableEvidence,0);
});
