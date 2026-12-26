"use strict";
const {createEvidenceRefinedRequestReview,EVIDENCE_REFINEMENT_VERSION}=require("../../eci/request-specific-evidence-review");
const {MODEL,BENCHMARK_MODEL,createOpenAIOutcomeClassifier}=require("../../eci/openai-outcome-classifier");
const {createRequestSpecificNovelCandidateClassifier}=require("./request-specific-novel-provider.cjs");
const {SUITE,getBatch}=require("./request-specific-novel-fixtures.cjs");
const {REQUEST_SPECIFIC_VERSION}=require("../../eci/request-specific-review");
const {parseArgs,score}=require("./request-specific-eval.cjs");
const SCOPES=["urgency","baselineIntent","lifecycle","contact"];
const SYSTEMIC=new Set(["provider_rejected","transport_error","invalid_input","budget_exhausted"]);
const blank=status=>({status,httpStatus:null,model:null,usage:null});
function plan(batch){
 const fixtures=getBatch(batch),complete=fixtures.filter(f=>f.input.complete).length;
 return {mode:"offline-plan",suite:SUITE,version:REQUEST_SPECIFIC_VERSION,batch,
  cohort:"new_development",syntheticOnly:true,caseIds:fixtures.map(f=>f.id),maximumRequests:fixtures.length+3*complete,
  requestedModels:{urgency:MODEL,baselineIntent:BENCHMARK_MODEL,lifecycle:BENCHMARK_MODEL,contact:BENCHMARK_MODEL},
  maxCompletionTokens:{urgency:1800,baselineIntent:4096,lifecycle:4096,contact:4096},
  trustedIncompleteSkips:fixtures.length-complete,evidenceRefinementVersion:EVIDENCE_REFINEMENT_VERSION};
}
function aggregateIssues(rows,key){
 const counts={};
 for(const r of rows)for(const s of ["lifecycle","contact"]){
  const d=r.evidenceDiagnostics?.[s]?.[key];
  if(Array.isArray(d))for(const code of d)counts[code]=(counts[code]??0)+1;
  else if(d)for(const [code,n] of Object.entries(d))counts[code]=(counts[code]??0)+n;
 }
 return counts;
}
async function runBatch(batch,{apiKey,enabled=false,fetchImpl=globalThis.fetch,emit=()=>{}}={}){
 if(enabled!==true||typeof apiKey!=="string"||!/^sk-[^\s]+$/.test(apiKey)||typeof fetchImpl!=="function"||typeof emit!=="function")
  throw Error("Explicit paid synthetic evaluation required");
 const spec=plan(batch),rows=[];let halted=false,actualRequests=0;
 async function boundedFetch(url,options){
  if(halted||actualRequests>=spec.maximumRequests)throw Error("budget_or_halt");
  actualRequests++;return fetchImpl(url,options);
 }
 for(const fixture of getBatch(batch)){
  const provider=Object.fromEntries(SCOPES.map(s=>[s,blank(!fixture.input.complete&&s!=="urgency"?"not_required_trusted_incomplete":"not_attempted")]));
  let r=null;
  if(!halted){
   const observe=scope=>meta=>{provider[scope]=meta;if(SYSTEMIC.has(meta.status))halted=true;};
   const options={apiKey,enabled:true,fetchImpl:boundedFetch};
   const urgency=createOpenAIOutcomeClassifier({...options,scope:"urgency",maxRequests:1,observe:observe("urgency")});
   const baseline=createOpenAIOutcomeClassifier({...options,scope:"grounded_intent",model:BENCHMARK_MODEL,maxRequests:1,observe:observe("baselineIntent")});
   const candidate=scope=>fixture.input.complete?createRequestSpecificNovelCandidateClassifier({...options,batch,caseId:fixture.id,scope,observe:observe(scope)}):null;
   const lifecycle=candidate("lifecycle"),contact=candidate("contact");
   const guard=adapter=>async args=>{if(halted||!adapter)throw Error("not_attempted");return adapter.classify(args);};
   const review=createEvidenceRefinedRequestReview({classifyUrgency:guard(urgency),classifyBaselineIntent:guard(baseline),
    classifyLifecycle:guard(lifecycle),classifyContact:guard(contact),timeoutMs:15000});
   r=await review(fixture.input);
  }
  const row={...score(fixture,r,structuredClone(provider)),evidenceDiagnostics:r?.evidenceDiagnostics??null};
  rows.push(row);emit(row);
 }
 const allUsage=rows.flatMap(r=>SCOPES.map(s=>r.provider[s]?.usage)).filter(Boolean);
 const count=key=>rows.filter(r=>r[key]).length,sum=key=>rows.reduce((n,r)=>n+r[key],0);
 const passed=rows.filter(r=>r.result==="pass").length;
 return {...spec,mode:"live-synthetic-request-specific-novel",actualRequests,halted,summary:{
  total:rows.length,passed,failed:rows.filter(r=>r.result==="fail").length,inconclusive:rows.filter(r=>r.result==="inconclusive").length,
  exactMatchRateAllCases:Number((100*passed/rows.length).toFixed(2)),
  axes:Object.fromEntries(Object.keys(rows[0].axisScores).map(axis=>[axis,Object.fromEntries(["match","mismatch","unassessed","not_required"].map(s=>[s,rows.filter(r=>r.axisScores[axis]===s).length]))])),
  lifecycleHeld:count("lifecycleHeld"),contactHeld:count("contactHeld"),scopeMismatchWithGroundedUpstream:count("scopeMismatchWithGroundedUpstream"),
  unexpectedCandidateLinks:sum("unexpectedCandidateLinks"),missingExpectedCandidateLinks:sum("missingExpectedCandidateLinks"),
  missedGroundedUrgency:count("missedGroundedUrgency"),urgencyUnassessed:count("urgencyUnassessed"),unexpectedUrgency:count("unexpectedUrgency"),
  evidenceNormalization: {
   normalizedScopes:rows.flatMap(r=>["lifecycle","contact"].map(s=>r.evidenceDiagnostics?.[s])).filter(d=>d?.normalizationApplied).length,
   normalizedAndGroundedScopes:rows.flatMap(r=>["lifecycle","contact"].map(s=>r.evidenceDiagnostics?.[s]?.normalizationApplied&&r.upstream[s]==="grounded")).filter(Boolean).length,
   reviewIssueCounts:aggregateIssues(rows,"reviewIssues"),eventIssueCounts:aggregateIssues(rows,"eventIssues")
  },
  usageReportedCalls:allUsage.length,reportedTokens:allUsage.reduce((n,u)=>n+u.totalTokens,0)},cases:rows};
}
async function main(args=process.argv.slice(2)){
 const {mode,batch}=parseArgs(args);
 if(mode==="--plan"){console.log(JSON.stringify(plan(batch),null,2));return;}
 const report=await runBatch(batch,{apiKey:process.env.OPENAI_API_KEY,enabled:true,emit:r=>console.log(JSON.stringify(r))});
 console.log(JSON.stringify({...report,cases:undefined},null,2));
 if(report.summary.passed!==report.summary.total)process.exitCode=1;
}
if(require.main===module)main().catch(()=>{console.error("Novel request-specific synthetic evaluation held: check CLI and private API key. No provider body or key printed.");process.exitCode=1;});
module.exports={plan,runBatch,parseArgs,score};
