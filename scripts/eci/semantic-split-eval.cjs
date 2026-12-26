"use strict";
const {createSplitConversationOutcomeInterpreter,SPLIT_VERSION}=require("../../eci/conversation-outcome-interpreter");
const {MODEL,MAX_COMPLETION_TOKENS,createOpenAIOutcomeClassifier}=require("../../eci/openai-outcome-classifier");
const {getBatch}=require("./semantic-fixtures.cjs");
const {plan:baselinePlan,score,summarize,parseArgs}=require("./semantic-eval.cjs");
const haltStatus = status => !status || ["provider_rejected","transport_error","invalid_input","budget_exhausted"].includes(status);
const unavailable={status:"not_attempted",httpStatus:null,model:null,usage:null};
function plan(batch) {
  const base=baselinePlan(batch);
  return {...base,interpreterVersion:SPLIT_VERSION,maximumRequests:base.maximumRequests*2,
    maximumOutputTokensPerRequest:MAX_COMPLETION_TOKENS,scopes:["urgency","intent"]};
}
function aggregate(urgent,intent) {
  const usageList=[urgent,intent].map(r=>r?.usage).filter(Boolean);
  const usage=usageList.length ? Object.fromEntries(["inputTokens","outputTokens","totalTokens"]
    .map(k=>[k,usageList.reduce((n,u)=>n+u[k],0)])):null;
  return {status:urgent.status==="completed"&&intent.status==="completed"?"completed":"split_unavailable",
    httpStatus:null,model:urgent.model===intent.model?urgent.model:null,usage,
    usageReportedCalls:usageList.length,scopes:{urgency:urgent,intent}};
}
function absentResult() {
  return {status:"hold",outcome:{reviewed:false,resolved:null,urgent:null,outstandingIntent:null,declined:null,callbackRequested:null},
    issues:["classifier_unavailable"],urgentStaffReview:false};
}
async function runBatch(batch,{apiKey,enabled=false,fetchImpl=globalThis.fetch,emit=()=>{}}={}) {
  if(enabled!==true || typeof apiKey!=="string" || !/^sk-[^\s]+$/.test(apiKey))
    throw Error("Live split synthetic evaluation not authorized");
  const spec=plan(batch),results=[];
  let halted=false,actualRequests=0;
  for(const fixture of getBatch(batch)) {
    let urgent=unavailable,intent=unavailable,diagnostic=null;
    let result=absentResult();
    if(!halted) {
      const safety=createOpenAIOutcomeClassifier({apiKey,enabled:true,maxRequests:1,scope:"urgency",fetchImpl,
        observe:o=>{urgent=o;}});
      const requests=createOpenAIOutcomeClassifier({apiKey,enabled:true,maxRequests:1,scope:"intent",fetchImpl,
        observe:o=>{intent=o;}});
      const review=createSplitConversationOutcomeInterpreter({classifyUrgency:safety.classify,classifyIntent:requests.classify,
        timeoutMs:15000,observeReview:d=>{diagnostic=d;}});
      result=await review(fixture.input);
      actualRequests+=safety.requestCount()+requests.requestCount();
      // A failed urgency request does not start intent; systemic failures
      // halt the remaining cases. A refusal is case-specific, no retry.
      if(haltStatus(urgent.status) || (urgent.status==="completed"&&
        (intent.status==="not_attempted"||haltStatus(intent.status)))) halted=true;
    }
    const row=score(fixture,result,aggregate(urgent,intent),diagnostic);
    // Overall outcome may be inconclusive if intent failed, but a completed
    // independent urgency observation can still be assessed. Keep all cases
    // in denominator and do not relabel a hold as pass.
    const assessed=urgent.status==="completed";
    row.missedUrgency=assessed&&fixture.expected.outcome.urgent===true&&result.outcome.urgent!==true;
    row.urgencyUnassessed=!assessed&&fixture.expected.outcome.urgent===true;
    row.unexpectedUrgency=assessed&&fixture.expected.outcome.urgent!==true&&result.outcome.urgent===true;
    row.urgencySignal=diagnostic?.urgencySignal??null;
    row.urgencyEvidenceCheck=diagnostic?.urgencyEvidenceCheck??null;
    results.push(row);emit(row);
  }
  return {mode:"live-model-split",suite:spec.suite,interpreterVersion:SPLIT_VERSION,requestedModel:MODEL,batch,
    syntheticOnly:true,actualRequests,halted,summary:{...summarize(results),
      usageReportedCalls:results.reduce((n,r)=>n+r.provider.usageReportedCalls,0)},cases:results};
}
async function main(args=process.argv.slice(2)){
  const {mode,batch}=parseArgs(args);
  if(mode==="plan"){console.log(JSON.stringify(plan(batch),null,2));return;}
  const report=await runBatch(batch,{apiKey:process.env.OPENAI_API_KEY,enabled:true,emit:c=>console.log(JSON.stringify(c))});
  console.log(JSON.stringify({...report,cases:undefined},null,2));
  if(report.summary.passed!==report.summary.total)process.exitCode=1;
}
if(require.main===module)main().catch(()=>{console.error("Synthetic split evaluation held: check CLI arguments and private OPENAI_API_KEY. No response body or key printed.");process.exitCode=1;});
module.exports={plan,runBatch};
