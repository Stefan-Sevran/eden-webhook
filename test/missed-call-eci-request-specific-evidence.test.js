"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {createEvidenceRefinedRequestReview}=require("../eci/request-specific-evidence-review");
const {createRequestSpecificReview}=require("../eci/request-specific-review");
const {normalizeConversation}=require("../eci/conversation-outcome-interpreter");
const {getBatch}=require("../scripts/eci/request-specific-fixtures.cjs");
const {plan,runBatch,parseArgs}=require("../scripts/eci/request-specific-refined-eval.cjs");
const {plan:oldPlan}=require("../scripts/eci/request-specific-eval.cjs");
const {MODEL,BENCHMARK_MODEL}=require("../eci/openai-outcome-classifier");
const q=(turn,quote)=>({turn,quote});
const e=(requestId,kind,action,atTurn,...evidence)=>({requestId,kind,action,atTurn,evidence});
const p=(preferenceId,mode,action,atTurn,...evidence)=>({preferenceId,mode,action,atTurn,evidence});
const first="Please call me about the estimate.",second="Please SMS me the address.";
const input={channel:"voice",complete:true,turns:[{role:"user",message:first+" "+second}]};
const raw=(events,refs=[q(1,first),q(1,second)])=>({review:{state:"meaningful",patientEvidence:refs,events}});
const lifecycle=()=>raw([e(1,"follow_up","open",1,q(1,first)),e(2,"follow_up","open",1,q(1,second))]);
const contact=()=>raw([p(1,"telephone_callback","request",1,q(1,"call me about the estimate")),p(2,"sms_reply","request",1,q(1,"SMS me the address"))]);
function opts(i=input,{l=lifecycle(),c=contact(),signal="not_indicated",calls=[]}={}){
 const conv=normalizeConversation(i),t=conv.turns.find(t=>t.role==="patient"),anchor=q(t.turn,t.text);
 const absent={state:"absent"},support={state:"supported",patientEvidence:[anchor],contextEvidence:[]};
 return {classifyUrgency:async args=>{calls.push(["urgency",args.system]);return {urgencySignal:{value:signal,evidence:signal==="present"?[anchor]:[]}};},
  classifyBaselineIntent:async args=>{calls.push(["baseline",args.system]);return {review:{state:"meaningful",patientEvidence:[anchor],claims:{resolved:absent,outstandingIntent:support,declined:absent,callbackRequested:support}}};},
  classifyLifecycle:async args=>{calls.push(["lifecycle",args.system]);return structuredClone(l);},
  classifyContact:async args=>{calls.push(["contact",args.system]);return structuredClone(c);}};
}
const run=(i=input,config)=>createEvidenceRefinedRequestReview(opts(i,config))(i);
test("valid distinct phrases from same patient turn are consolidated only at review level; original remains held",async()=>{
 const calls=[],o=opts(input,{calls}),legacy=await createRequestSpecificReview(o)(input);
 assert.equal(legacy.integrated.lifecycle.issues[0],"invalid_review_evidence");
 assert.equal(legacy.integrated.contact.issues[0],"invalid_review_evidence");
 calls.length=0;
 const r=await createEvidenceRefinedRequestReview(o)(input);
 assert.equal(r.status,"candidate_only");assert.deepEqual(r.links.map(l=>l.requestCandidates),[[{requestId:1,requestRevision:1}],[{requestId:2,requestRevision:1}]]);
 for(const d of Object.values(r.evidenceDiagnostics)){
  assert.equal(d.status,"review_duplicates_normalized");assert.deepEqual(d.reviewIssues,["duplicate_turn"]);
  assert.equal(d.reviewRefsBefore,2);assert.equal(d.reviewRefsAfter,1);assert.equal(d.normalizationApplied,true);
 }
 assert.equal(calls.length,4);assert.ok(calls.slice(0,2).every(([,s])=>!s.includes("Distinguish REVIEW")));
 assert.ok(calls.slice(2).every(([,s])=>s.includes("Distinguish REVIEW")));
 assert.ok(!JSON.stringify(r).includes(first));assert.ok(!JSON.stringify(r).includes(second));
});
test("all duplicate review quotes checked: fabricated, empty, malformed and future anchors are never removed to obtain pass",async()=>{
 for(const bad of [q(1,"PRIVATE_INVALID"),q(1,""),{turn:1,quote:second,extra:true},q(2,second)]){
  const l=lifecycle();l.review.patientEvidence=[q(1,first),q(1,second),bad];
  const r=await run(input,{l});assert.equal(r.integrated.lifecycle.status,"hold");
  assert.equal(r.evidenceDiagnostics.lifecycle.normalizationApplied,false);
  assert.ok(!JSON.stringify(r).includes("PRIVATE_INVALID"));
 }
});
test("assistant review evidence rejected even if exact, and too many otherwise valid references are not normalized",async()=>{
 const i={...input,turns:[...input.turns,{role:"agent",message:"Sure."}]};
 const l=lifecycle();l.review.patientEvidence=[q(1,first),q(1,second),q(2,"Sure.")];
 const r=await run(i,{l});assert.equal(r.integrated.lifecycle.status,"hold");
 assert.ok(r.evidenceDiagnostics.lifecycle.reviewIssues.includes("non_patient_review_reference"));
 l.review.patientEvidence=Array.from({length:5},()=>q(1,first));
 const x=await run(input,{l});assert.equal(x.integrated.lifecycle.status,"hold");
 assert.deepEqual(x.evidenceDiagnostics.lifecycle.reviewIssues,["reference_count"]);
});
test("event duplicate, bad literal and future anchors remain rejected; no event rewriting",async()=>{
 for(const [bad,code] of [[q(1,second),"duplicate_turn"],[q(1,"invented"),"literal_quote_mismatch"],[q(2,second),"turn_out_of_range"]]){
  const l=lifecycle();l.review.events[0].evidence.push(bad);
  const r=await run(input,{l});assert.equal(r.integrated.lifecycle.status,"hold");
  assert.ok(r.evidenceDiagnostics.lifecycle.eventIssues[code]>0);
  assert.equal(r.evidenceDiagnostics.lifecycle.normalizationApplied,true);
  assert.equal(r.links.length,0);
 }
});
test("review anchor consolidation never resolves whole-turn ambiguity",async()=>{
 const l=lifecycle();for(const v of l.review.events)v.evidence=[q(1,input.turns[0].message)];
 const r=await run(input,{l});
 assert.equal(r.status,"hold");assert.deepEqual(r.links.map(l=>l.status),["ambiguous","ambiguous"]);
 assert.equal(r.integrated.lifecycle.status,"grounded");
});
test("already-valid review references remain unchanged; multilingual literal checks preserve exact text",async()=>{
 const i={channel:"voice",complete:true,turns:[{role:"user",message:"โทรกลับเรื่องราคา และส่ง SMS เรื่องที่อยู่"}]};
 const t="โทรกลับเรื่องราคา",s="ส่ง SMS เรื่องที่อยู่";
 const l=raw([e(1,"follow_up","open",1,q(1,t)),e(2,"follow_up","open",1,q(1,s))],[q(1,t)]);
 const c=raw([p(1,"telephone_callback","request",1,q(1,t)),p(2,"sms_reply","request",1,q(1,s))],[q(1,s)]);
 const r=await run(i,{l,c});assert.equal(r.status,"candidate_only");
 for(const v of Object.values(r.evidenceDiagnostics))assert.equal(v.status,"review_valid");
 assert.ok(!JSON.stringify(r).includes(t));
 l.review.patientEvidence=[q(1,t),q(1,"โทรกลับเรื่องราคา!")];
 const held=await run(i,{l,c});assert.equal(held.integrated.lifecycle.status,"hold");
 assert.ok(held.evidenceDiagnostics.lifecycle.reviewIssues.includes("literal_quote_mismatch"));
});
test("malformed or insufficient envelopes and upstream outage cannot become grounded",async()=>{
 for(const [l,status] of [[{review:{state:"insufficient"}},"insufficient"],[{review:{state:"meaningful",patientEvidence:[q(1,first)],events:[],extra:true}},"invalid_response"]]){
  const r=await run(input,{l});assert.equal(r.integrated.lifecycle.status,"hold");assert.equal(r.evidenceDiagnostics.lifecycle.status,status);
 }
 const o=opts(input);o.classifyContact=()=>{throw Error("PRIVATE_PROVIDER");};
 const r=await createEvidenceRefinedRequestReview(o)(input);assert.equal(r.integrated.contact.status,"hold");
 assert.equal(r.evidenceDiagnostics.contact.status,"classifier_unavailable");assert.ok(!JSON.stringify(r).includes("PRIVATE_PROVIDER"));
});
test("incomplete positive urgency bypasses new evidence processing; independent safety remains visible",async()=>{
 const i={channel:"voice",complete:false,turns:[{role:"user",message:"This is a medical emergency."}]};
 const calls=[],r=await run(i,{signal:"present",calls});
 assert.equal(r.integrated.safetyReview.signal,"present");assert.equal(r.integrated.safetyReview.reviewRequired,true);
 assert.equal(r.status,"hold");assert.deepEqual(calls.map(x=>x[0]),["urgency"]);
 assert.equal(r.evidenceDiagnostics.lifecycle.status,"not_attempted");assert.equal(r.evidenceDiagnostics.contact.status,"not_attempted");
});
test("diagnostics are invocation-local when reviews overlap",async()=>{
 const o=opts(input),orig=o.classifyLifecycle;
 o.classifyLifecycle=async args=>{if(args.conversation.turns[0].text===input.turns[0].message){await new Promise(r=>setTimeout(r,10));return orig(args);}return {review:{state:"insufficient"}};};
 const review=createEvidenceRefinedRequestReview(o);
 const other={...input,turns:[{role:"user",message:"Hello."}]};
 const [a,b]=await Promise.all([review(input),review(other)]);
 assert.equal(a.evidenceDiagnostics.lifecycle.status,"review_duplicates_normalized");
 assert.equal(b.evidenceDiagnostics.lifecycle.status,"insufficient");
});
function mock(transform=x=>x){
 const fixtures=getBatch(2),schedule=fixtures.flatMap(f=>["urgency","baselineIntent","lifecycle","contact"].map(s=>({f,s})));
 let calls=0;
 return {count:()=>calls,fetch:async(url,options)=>{
  const {f,s}=schedule[calls++],body=JSON.parse(options.body),c=normalizeConversation(f.input),ref=(turn,quote=c.turns[turn-1].text)=>q(turn,quote);
  assert.equal(url,"https://api.openai.com/v1/chat/completions");assert.equal(options.redirect,"error");assert.equal(body.store,false);
  assert.deepEqual(JSON.parse(body.messages[1].content),c);assert.ok(!JSON.stringify(body).includes(f.id));
  assert.equal(body.messages[0].content.includes("Distinguish REVIEW"),["lifecycle","contact"].includes(s));
  let events=[],prefs=[],refs=[ref(1)];
  if(f.id==="R91-C01"){
   const a="Please have staff call me tomorrow about my estimate",b="please ask staff na i-send ang clinic address via SMS tomorrow.";
   refs=[ref(1,a),ref(1,b)];events=[e(1,"follow_up","open",1,refs[0]),e(2,"follow_up","open",1,refs[1])];
   prefs=[p(1,"telephone_callback","request",1,refs[0]),p(2,"sms_reply","request",1,refs[1])];
  }
  if(f.id==="R91-C02")events=[e(1,"reschedule","open",1,ref(1)),e(1,"reschedule","report_completed",2,ref(1),ref(2)),e(1,"reschedule","correct",3,ref(3))];
  if(f.id==="R91-C03"){events=[e(1,"follow_up","open",1,ref(1)),e(1,"follow_up","uncertain",3,ref(3))];prefs=[p(1,"telephone_callback","request",1,ref(1)),p(1,"telephone_callback","uncertain",3,ref(3))];}
  const absent={state:"absent"},sup={state:"supported",patientEvidence:[ref(1)],contextEvidence:[]};
  const outputs={urgency:{urgencySignal:{value:"not_indicated",evidence:[]}},baselineIntent:{review:{state:"meaningful",patientEvidence:[ref(1)],claims:{resolved:absent,outstandingIntent:sup,declined:absent,callbackRequested:prefs.length?sup:absent}}},lifecycle:raw(events,refs),contact:raw(prefs,refs)};
  const value=transform(outputs[s],f,s,calls);
  if(value instanceof Response)return value;
  return Response.json({model:s==="urgency"?"gpt-4o-mini-2024-07-18":BENCHMARK_MODEL,choices:[{index:0,finish_reason:"stop",message:{role:"assistant",content:JSON.stringify(value)}}],usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120}});
 }};
}
test("fixed refined runner retains original plan/labels/scope budgets and reports normalized grounded scopes",async()=>{
 for(const batch of [1,2]){
  const {evidenceRefinementVersion,...rest}=plan(batch);assert.deepEqual(rest,oldPlan(batch));assert.ok(evidenceRefinementVersion);
 }
 assert.throws(()=>parseArgs(["--live-synthetic","--batch","3"]));
 const m=mock(),r=await runBatch(2,{apiKey:"sk-PRIVATE_F92_TEST",enabled:true,fetchImpl:m.fetch});
 assert.equal(m.count(),12);assert.equal(r.actualRequests,12);assert.equal(r.summary.passed,3,JSON.stringify(r.cases));
 assert.deepEqual(r.summary.evidenceNormalization,{normalizedScopes:2,normalizedAndGroundedScopes:2,reviewIssueCounts:{duplicate_turn:2},eventIssueCounts:{}});
 assert.equal(r.summary.unexpectedCandidateLinks,0);
 assert.ok(!JSON.stringify(r).includes("sk-PRIVATE_F92_TEST"));
});
test("systemic rejection halts refined runner, unassessed scopes remain inconclusive",async()=>{
 const m=mock((v,f,s,n)=>n===3?new Response("PRIVATE_PROVIDER", {status:403}):v);
 const r=await runBatch(2,{apiKey:"sk-PRIVATE_F92_TEST",enabled:true,fetchImpl:m.fetch});
 assert.equal(m.count(),3);assert.equal(r.halted,true);assert.equal(r.summary.inconclusive,3);
 assert.equal(r.summary.evidenceNormalization.normalizedScopes,0);assert.equal(r.cases[0].axisScores.links,"unassessed");
 assert.ok(!JSON.stringify(r).includes("PRIVATE_PROVIDER"));
});
