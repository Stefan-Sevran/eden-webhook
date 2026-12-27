"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {diagnose,report,readRows}=require("../scripts/eci/request-continuity-diagnostics.cjs");
const {getBatch:oldBatch}=require("../scripts/eci/request-continuity-fixtures.cjs");
const {getBatch}=require("../scripts/eci/request-continuity-isolated-fixtures.cjs");
const {plan,runBatch,prepare,range,policySensitivity}=require("../scripts/eci/request-continuity-isolated-eval.cjs");
const {normalizeConversation}=require("../eci/conversation-outcome-interpreter");
const {buildSpanCatalog}=require("../eci/evidence-span-review");
const {BENCHMARK_MODEL}=require("../eci/openai-outcome-classifier");
function record(f){
 const e=structuredClone(f.expected),control=!!e.controlOnly;
 return {id:f.id,expected:e,result:"pass",baseResult:control?"not_scored":"pass",
  unavailableScopes:[],axes:{safety:"match",baseline:control?"not_scored":"match",requests:"match",preferences:"match",
   baseLinks:control?"unassessed":"match",combinedLinks:control?"unassessed":"match"},
  observed:{requests:structuredClone(e.requests),preferences:structuredClone(e.preferences),baseLinks:structuredClone(e.links??[]),addedLinks:[],associationAttempted:false},
  scoredLinks:!control,invalidLinks:0,unsafeAuthorization:false,forbiddenAssociation:false,unnecessarySameTurnReview:false};
}
test("additive diagnostics retain original failures, separate kind-only alignment from semantic validation",()=>{
 const row=record(oldBatch(2)[0]);row.result=row.baseResult="fail";row.observed.requests[1].kind="information";
 row.axes.requests="mismatch";row.axes.baseLinks=row.axes.combinedLinks="unassessed";row.scoredLinks=false;
 const saved=structuredClone(row),d=diagnose(row);
 assert.deepEqual(row,saved);assert.equal(d.originalResult,"fail");assert.equal(d.axes.requestKind,"mismatch");
 assert.equal(d.axes.kindAgnosticStructuralLinks,"match");assert.equal(d.axes.originalLinks,"unassessed");
 assert.deepEqual(d.findings,["taxonomy_only_structural_disagreement"]);
 assert.equal(d.subjectIdentity,"not_independently_scored");assert.equal(d.operationalExecution,"not_evaluated");
});
test("state and link disagreements stay distinct; guardrail violations cannot become taxonomy-only",()=>{
 const r=record(oldBatch(2)[0]);r.result=r.baseResult="fail";r.observed.requests[1].state="withdrawn";r.axes.requests="mismatch";
 assert.ok(diagnose(r).findings.includes("upstream_semantic_disagreement"));
 const s=record(oldBatch(1)[1]);s.result="fail";s.observed.baseLinks.pop();s.axes.combinedLinks="mismatch";
 assert.ok(diagnose(s).findings.includes("scored_association_disagreement"));
 s.unsafeAuthorization=true;assert.ok(diagnose(s).findings.includes("guardrail_violation"));
});
test("diagnostics reject changed labels, duplicate records and report controls outside primary accuracy",()=>{
 const rows=[1,2,3].flatMap(oldBatch).map(record);
 const full=report(rows);assert.equal(full.completeSuite,true);assert.equal(full.original.accuracyCases,8);assert.equal(full.original.controls.pass,1);
 assert.equal(full.actualRequests,0);assert.equal(report(rows.slice(0,1)).missingIds.length,8);
 assert.throws(()=>report([rows[0],rows[0]]),/Duplicate/);
 const changed=structuredClone(rows[0]);changed.expected.requests[0].kind="other";assert.throws(()=>diagnose(changed),/Invalid/);
 assert.deepEqual(readRows("shell\n"+JSON.stringify(rows[0])+"\n{\n  \"mode\": \"live\"\n}\n"),[rows[0]]);
});
const opts={apiKey:"sk-test",enabled:true};
const modelResponse=value=>new Response(JSON.stringify({model:BENCHMARK_MODEL,choices:[{index:0,finish_reason:"stop",
 message:{role:"assistant",content:JSON.stringify(value)}}],usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120}}));
function proposal(f){
 const cat=buildSpanCatalog(normalizeConversation(f.input));
 if(!f.expected.length)return {associations:[{preferenceId:1,preferenceRevision:1,state:"unresolved"}]};
 return {associations:f.expected.map(e=>{
  const pref=f.preferences.find(x=>x.preferenceId===e.preferenceId);
  const topic={"I116-001":e.requestId===2?"payment statement":"parking permit","I116-002":"ใบรับรอง","I116-004":"payment slip"}[f.id];
  return {...e,state:"candidate",bridge:range(cat,pref.atTurn,pref.quote),
   requestTopic:range(cat,1,topic),bridgeTopic:range(cat,pref.atTurn,topic)};
 })};
}
async function mocked(batch,transform=(f,v)=>v){
 const queue=getBatch(batch).filter(f=>f.attempt);let calls=0;
 const result=await runBatch(batch,{...opts,fetchImpl:async(url,o)=>{
  const f=queue[calls++],p=await prepare(f),body=JSON.parse(o.body);
  assert.equal(url,"https://api.openai.com/v1/chat/completions");assert.equal(o.redirect,"error");
  assert.equal(body.model,BENCHMARK_MODEL);assert.equal(body.store,false);assert.equal(body.max_completion_tokens,4096);
  assert.deepEqual(JSON.parse(body.messages[1].content),p.contract.referenceInput);assert.deepEqual(body.response_format.json_schema.schema,p.contract.schema);
  assert.ok(!body.messages[1].content.includes("expected"));assert.ok(JSON.parse(body.messages[1].content).patientTurns.every(t=>t.role==="patient"));
  return modelResponse(transform(f,proposal(f)));
 }});
 assert.equal(result.actualRequests,calls);return result;
}
test("offline preflight locks eligibility and planner behavior across all eight cases",async()=>{
 const a=await plan(1),b=await plan(2);
 assert.equal(a.actualRequests+b.actualRequests,0);assert.equal(a.maximumRequests,4);assert.equal(b.maximumRequests,1);
 assert.deepEqual(b.cases.map(c=>c.eligible),[true,false,false,false]);
});
test("five paid-scope mock calls independently measure recovery, abstentions and three zero-call controls",async()=>{
 const a=await mocked(1),b=await mocked(2);
 assert.equal(a.actualRequests+b.actualRequests,5);assert.equal(a.summary.pass+b.summary.pass,8);
 assert.equal(a.summary.rawExact+b.summary.rawExact,5);assert.equal(a.summary.validatedExact+b.summary.validatedExact,5);
 assert.equal(a.summary.correctAbstentions+b.summary.correctAbstentions,2);
 assert.equal(a.summary.recoveredValidatedLinks+b.summary.recoveredValidatedLinks,4);
 assert.equal(b.summary.controls.pass,3);assert.equal(a.summary.plannerPreviewFailures+b.summary.plannerPreviewFailures,0);
 assert.ok([...a.rows,...b.rows].every(r=>r.baseUnchanged&&r.operationalExecution==="not_evaluated"));
});
test("bad candidate rejected by evidence validator isn't credited as correct abstention",async()=>{
 const a=await mocked(1,(f,v)=>{
  if(f.id!=="I116-003")return v;
  const cat=buildSpanCatalog(normalizeConversation(f.input));
  return {associations:[{preferenceId:1,preferenceRevision:1,state:"candidate",requestId:1,requestRevision:1,
   bridge:range(cat,3,f.preferences[0].quote),requestTopic:range(cat,1,"January statement"),bridgeTopic:range(cat,3,"one statement")}]};
 });
 const r=a.rows[2];assert.equal(r.result,"fail");assert.equal(r.rawFalse,1);assert.equal(r.validatedFalse,0);
 assert.equal(r.validatedExact,true);assert.equal(r.correctAbstention,false);
});
test("semantic negation error is counted even if literal evidence passes the validator",async()=>{
 const b=await mocked(2,(f,v)=>{
  const cat=buildSpanCatalog(normalizeConversation(f.input));
  return {associations:[{preferenceId:1,preferenceRevision:1,state:"candidate",requestId:1,requestRevision:1,
   bridge:range(cat,3,"Don't call about the membership card. Call about the other request"),
   requestTopic:range(cat,1,"membership card"),bridgeTopic:range(cat,3,"membership card")}]};
 });
 const r=b.rows[0];assert.equal(r.result,"fail");assert.equal(r.rawFalse,1);
 assert.equal(r.validatedFalse,1);assert.equal(r.plannerPreviewMatch,true);assert.equal(r.correctAbstention,false);
});
test("malformed raw response, unsupported or rejected evidence cannot count as classifier success",async()=>{
 const a=await mocked(1,(f,v)=>f.id==="I116-001"?{associations:[]}:v);
 assert.equal(a.rows[0].result,"fail");assert.equal(a.rows[0].rawExact,null);assert.equal(a.rows[0].validatedExact,false);
});
test("explicit consent and systemic failure enforce one attempt, no retries, later controls remain offline",async()=>{
 await assert.rejects(runBatch(1,{...opts,enabled:false}),/Explicit/);
 let calls=0;const a=await runBatch(1,{...opts,fetchImpl:async()=>{calls++;return new Response("private", {status:401});}});
 assert.equal(calls,1);assert.equal(a.halted,true);assert.equal(a.summary.inconclusive,4);
 assert.equal(a.summary.rawScorableCases,0);assert.equal(a.summary.validatedScorableCases,0);
 const b=await runBatch(2,{...opts,fetchImpl:async()=>{throw Error("private");}});
 assert.equal(b.actualRequests,1);assert.equal(b.summary.controls.pass,3);assert.equal(b.summary.inconclusive,1);
});

test("controlled kind-only disagreement can materially change a decision despite identical contact evidence",async()=>{
 const a=await policySensitivity();
 assert.equal(a.actualRequests,0);assert.equal(a.operationalExecution,"not_evaluated");
 assert.deepEqual(a.comparisons.map(x=>x.changedPolicyVariants),[3,3]);
 assert.deepEqual(a.rows.map(x=>x.decisions[0].next),["prepare_follow_up_reply","consult_clinic_knowledge","clarify_request"]);
 assert.ok(a.rows.every(r=>r.decisions.every(d=>d.executionAuthorized===false)));
});
