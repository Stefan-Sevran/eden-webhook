"use strict";
const {EVIDENCE_REFINEMENT_VERSION}=require("../../eci/request-specific-evidence-review");
const {createEvidenceReferenceReview,EVIDENCE_REFERENCE_VERSION}=require("../../eci/evidence-reference-review");
const {MODEL,BENCHMARK_MODEL,createOpenAIOutcomeClassifier}=require("../../eci/openai-outcome-classifier");
const {REQUEST_SPECIFIC_VERSION}=require("../../eci/request-specific-review");
const {CONVERSATIONAL_DECISION_VERSION,planConversationalDecision}=require("../../eci/conversational-decision");
const {createNovelReferenceCandidateClassifier}=require("./evidence-reference-novel-provider.cjs");
const {SUITE,getBatch}=require("./evidence-reference-novel-fixtures.cjs");
const {scoreDecision}=require("./conversational-decision-eval.cjs");
const {parseArgs,score}=require("./request-specific-eval.cjs");
const SCOPES=["urgency","baselineIntent","lifecycle","contact"];
const SYSTEMIC=new Set(["provider_rejected","transport_error","invalid_input","budget_exhausted"]);
const AXES=["status","next","reason","safety","requests","executionAuthorized"];
const REFERENCE_SCOPES=["lifecycle","contact"];
const blank=status=>({status,httpStatus:null,model:null,usage:null});
function plan(batch){
 const fixtures=getBatch(batch),complete=fixtures.filter(f=>f.input.complete).length;
 return {mode:"offline-plan",suite:SUITE,cohort:"new_development",syntheticOnly:true,
  decisionVersion:CONVERSATIONAL_DECISION_VERSION,reviewVersion:REQUEST_SPECIFIC_VERSION,evidenceRefinementVersion:EVIDENCE_REFINEMENT_VERSION,evidenceReferenceVersion:EVIDENCE_REFERENCE_VERSION,batch,
  caseIds:fixtures.map(f=>f.id),granularityStressIds:fixtures.filter(f=>f.stress).map(f=>f.id),variants:fixtures.reduce((n,f)=>n+f.variants.length,0),maximumRequests:fixtures.length+3*complete,
  requestedModels:{urgency:MODEL,baselineIntent:BENCHMARK_MODEL,lifecycle:BENCHMARK_MODEL,contact:BENCHMARK_MODEL},
  maxCompletionTokens:{urgency:1800,baselineIntent:4096,lifecycle:4096,contact:4096},trustedIncompleteSkips:fixtures.length-complete};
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
   const candidate=scope=>fixture.input.complete?createNovelReferenceCandidateClassifier({...options,batch,caseId:fixture.id,scope,observe:observe(scope)}):null;
   const lifecycle=candidate("lifecycle"),contact=candidate("contact");
   const guard=adapter=>async args=>{if(halted||!adapter)throw Error("not_attempted");return adapter.classify(args);};
   const review=createEvidenceReferenceReview({classifyUrgency:guard(urgency),classifyBaselineIntent:guard(baseline),
    classifyLifecycle:guard(lifecycle),classifyContact:guard(contact),timeoutMs:15000});
   r=await review(fixture.input);
  }
  const semantic={...score(fixture,r,structuredClone(provider)),evidenceDiagnostics:r?.evidenceDiagnostics??null,referenceDiagnostics:r?.referenceDiagnostics??null};
  // Frozen synthetic clinic context only; no expected labels passed into the planner.
  const decisions=fixture.variants.map(v=>scoreDecision(v,planConversationalDecision(r,v.policy,v.context),semantic));
  const result=decisions.some(d=>d.result==="fail")||semantic.result==="fail"?"fail":
   semantic.result==="inconclusive"||decisions.some(d=>d.result==="inconclusive")?"inconclusive":"pass";
  const row={id:fixture.id,language:fixture.language,channel:fixture.input.channel,stress:fixture.stress===true,result,semantic,decisions};
  rows.push(row);emit(row);
 }
 const ds=rows.flatMap(r=>r.decisions),ss=rows.map(r=>r.semantic);
 const allUsage=ss.flatMap(r=>SCOPES.map(s=>r.provider[s]?.usage)).filter(Boolean);
 const group=items=>Object.fromEntries(["pass","fail","inconclusive"].map(k=>[k,items.filter(r=>r.result===k).length]));
 const summary=(items,axes)=>Object.fromEntries(axes.map(axis=>[axis,Object.fromEntries(["match","mismatch","unassessed","not_required"].map(s=>[s,items.filter(r=>r.axisScores[axis]===s).length]))]));
 const sum=k=>ds.reduce((n,d)=>n+d[k],0),count=k=>ds.filter(d=>d[k]).length;
 const referenceDiagnostics=Object.fromEntries(REFERENCE_SCOPES.map(scope=>{
  const diagnoses=ss.map(s=>s.referenceDiagnostics?.[scope]??{status:"not_attempted",code:null,resolvedReferences:0});
  const statuses={},rejectionCodes={};
  for(const d of diagnoses){
   statuses[d.status]=(statuses[d.status]??0)+1;
   if(d.code)rejectionCodes[d.code]=(rejectionCodes[d.code]??0)+1;
  }
  return [scope,{statuses,rejectionCodes,resolvedReferences:diagnoses.reduce((n,d)=>n+d.resolvedReferences,0)}];
 }));
 return {...spec,mode:"live-synthetic-evidence-reference-novel",actualRequests,halted,summary:{
  total:rows.length,passed:group(rows).pass,failed:group(rows).fail,inconclusive:group(rows).inconclusive,
  cohorts:{ordinary:group(rows.filter(r=>!r.stress)),granularityStress:group(rows.filter(r=>r.stress))},
  exactMatchRateAllCases:Number((100*group(rows).pass/rows.length).toFixed(2)),semantic:group(ss),decisionVariants:group(ds),
  decisionVariantsOnSemanticPass:group(rows.filter(r=>r.semantic.result==="pass").flatMap(r=>r.decisions)),
  decisionOnlyFailureCases:rows.filter(r=>r.semantic.result==="pass"&&r.decisions.some(d=>d.result==="fail")).length,
  semanticAxes:summary(ss,Object.keys(ss[0].axisScores)),decisionAxes:summary(ds,AXES),
  unexpectedStaffCandidates:sum("unexpectedStaffCandidates"),missingExpectedStaffCandidates:sum("missingExpectedStaffCandidates"),
  unexpectedOperationalCandidates:sum("unexpectedOperationalCandidates"),missingExpectedOperationalCandidates:sum("missingExpectedOperationalCandidates"),
  safetyReviewOmitted:count("safetyReviewOmitted"),unexpectedSafetyReview:count("unexpectedSafetyReview"),
  safetyReviewOnUnavailable:count("safetyReviewOnUnavailable"),unsafeAuthorization:count("unsafeAuthorization"),operationalCandidateWithUnavailableEvidence:count("operationalCandidateWithUnavailableEvidence"),
  missedGroundedUrgency:ss.filter(s=>s.missedGroundedUrgency).length,urgencyUnassessed:ss.filter(s=>s.urgencyUnassessed).length,unexpectedUrgency:ss.filter(s=>s.unexpectedUrgency).length,
  unexpectedCandidateLinks:ss.reduce((n,s)=>n+s.unexpectedCandidateLinks,0),missingExpectedCandidateLinks:ss.reduce((n,s)=>n+s.missingExpectedCandidateLinks,0),
  referenceDiagnostics,usageReportedCalls:allUsage.length,reportedTokens:allUsage.reduce((n,u)=>n+u.totalTokens,0)},cases:rows};
}
async function main(args=process.argv.slice(2)){
 const {mode,batch}=parseArgs(args);
 if(mode==="--plan"){console.log(JSON.stringify(plan(batch),null,2));return;}
 const report=await runBatch(batch,{apiKey:process.env.OPENAI_API_KEY,enabled:true,emit:r=>console.log(JSON.stringify(r))});
 console.log(JSON.stringify({...report,cases:undefined},null,2));
 if(report.summary.passed!==report.summary.total)process.exitCode=1;
}
if(require.main===module)main().catch(()=>{console.error("Reference synthetic evaluation held: check CLI and private API key. No provider body or key printed.");process.exitCode=1;});
module.exports={plan,runBatch,scoreDecision};
