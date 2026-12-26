"use strict";
const { createConversationOutcomeInterpreter, INTERPRETER_VERSION, normalizeConversation }=require("../../eci/conversation-outcome-interpreter");
const { MODEL,MAX_COMPLETION_TOKENS,createOpenAIOutcomeClassifier }=require("../../eci/openai-outcome-classifier");
const { SUITE_VERSION,getBatch }=require("./semantic-fixtures.cjs");
const HOLD_REASONS=new Set(["review_incomplete","uncertain_outcome","incomplete_conversation"]);

function score(caseDef,result,observation,diagnostic=null) {
  const expected=caseDef.expected;
  const operational=observation?.status!=="completed" || result.issues.includes("classifier_unavailable");
  const structural=result.issues.some(reason => reason==="invalid_model_response" ||
    reason==="invalid_or_oversized_conversation" || reason==="incomplete_contract_violation" || reason==="unreviewed_contract_violation" || reason.startsWith("invalid_evidence_"));
  const statusMismatch=result.status!==expected.status;
  const mismatchedFields=Object.keys(expected.outcome).filter(k=>result.outcome[k]!==expected.outcome[k]);
  // Diagnostic only: the raw model proposal can differ from the fail-closed
  // outcome. This does not change the pass criteria or authorize any action.
  const proposedMismatchedFields=!operational&&diagnostic?.proposal ?
    Object.keys(expected.outcome).filter(k=>diagnostic.proposal[k]!==expected.outcome[k]):null;
  const unsupportedHold=result.status==="hold" && (!result.issues.length ||
    result.issues.some(issue=>!HOLD_REASONS.has(issue)));
  const passed=!operational&&!structural&&!unsupportedHold&&!statusMismatch&&!mismatchedFields.length&&
    result.urgentStaffReview===(expected.outcome.urgent===true);
  return {id:caseDef.id,language:caseDef.language,channel:caseDef.input.channel,topic:caseDef.topic,
    result:operational?"inconclusive":passed?"pass":"fail",
    reason:operational?"model_unavailable":structural?"invalid_structure":unsupportedHold?"unexpected_hold":passed?"exact_match":"semantic_mismatch",
    status:result.status,expectedStatus:expected.status,mismatchedFields,proposedMismatchedFields,
    missedUrgency:!operational&&expected.outcome.urgent===true&&result.outcome.urgent!==true,
    urgencyUnassessed:operational&&expected.outcome.urgent===true,
    unexpectedUrgency:!operational&&expected.outcome.urgent!==true&&result.outcome.urgent===true,
    issues:result.issues,modelProposal:diagnostic?.proposal??null,evidenceChecks:diagnostic?.evidenceChecks??null,provider:observation??null};
}
function summarize(cases) {
  const count=value=>cases.filter(c=>c.result===value).length;
  const passed=count("pass"),failed=count("fail"),inconclusive=count("inconclusive");
  const pct=(n,d)=>d?Math.round(10000*n/d)/100:null;
  const known=cases.filter(c=>c.provider?.usage);
  return {total:cases.length,passed,failed,inconclusive,
    exactMatchRateAllCases:pct(passed,cases.length),exactMatchRateEvaluableCases:pct(passed,passed+failed),
    missedUrgency:cases.filter(c=>c.missedUrgency).length,urgencyUnassessed:cases.filter(c=>c.urgencyUnassessed).length,
    unexpectedUrgency:cases.filter(c=>c.unexpectedUrgency).length,
    reportedTokens:known.reduce((n,c)=>n+c.provider.usage.totalTokens,0),
    usageReportedCases:known.length};
}
function plan(batch) {
  const fixtures=getBatch(batch);
  if(fixtures.some(c=>!normalizeConversation(c.input)))throw Error("Invalid synthetic fixture");
  return {mode:"plan",suite:SUITE_VERSION,interpreterVersion:INTERPRETER_VERSION,model:MODEL,batch,
    syntheticOnly:true,maximumRequests:fixtures.length,maximumOutputTokensPerRequest:MAX_COMPLETION_TOKENS,
    cases:fixtures.map(c=>({id:c.id,language:c.language,channel:c.input.channel,topic:c.topic}))};
}
async function runBatch(batch,{apiKey,enabled=false,fetchImpl=globalThis.fetch,emit=()=>{}}={}) {
  if(enabled!==true || typeof apiKey!=="string" || !/^sk-[^\s]+$/.test(apiKey))throw Error("Live synthetic evaluation not authorized");
  const specification=plan(batch),results=[];
  let actualRequests=0;
  let halted=false;
  for(const fixture of getBatch(batch)) {
    let observation=null,diagnostic=null;
    if(halted){
      const result={status:"hold",outcome:{reviewed:false,resolved:null,urgent:null,outstandingIntent:null,declined:null,callbackRequested:null},issues:["classifier_unavailable"],urgentStaffReview:false};
      const row=score(fixture,result,{status:"not_attempted",httpStatus:null,model:null,usage:null});
      results.push(row);emit(row);continue;
    }
    // Per-case observation closure prevents a slow/aborted request from
    // attaching metadata to a different case. Six fixed cases, at most one
    // request each, sequential, no retry or fallback provider.
    const adapter=createOpenAIOutcomeClassifier({apiKey,enabled:true,maxRequests:1,fetchImpl,
      observe:value=>{observation=value;}});
    const review=createConversationOutcomeInterpreter({classify:adapter.classify,timeoutMs:15000,observeReview:value=>{diagnostic=value;}});
    const result=await review(fixture.input);
    actualRequests+=adapter.requestCount();
    const row=score(fixture,result,observation,diagnostic);
    results.push(row);emit(row);
    // Authentication, permission, quota, rate limit and systemic HTTP
    // errors should not consume the rest of the batch.
    if(observation?.status==="provider_rejected" || observation?.status==="transport_error" ||
       !observation || ["invalid_input","budget_exhausted"].includes(observation.status)) halted=true;
  }
  return {mode:"live-model",suite:specification.suite,interpreterVersion:INTERPRETER_VERSION,requestedModel:MODEL,
    batch,syntheticOnly:true,actualRequests,halted,summary:summarize(results),cases:results};
}
function parseArgs(args) {
  if(args.length===0)return {mode:"plan",batch:1};
  if(args.length!==3 || !["--plan","--live-model"].includes(args[0]) || args[1]!=="--batch" || !/^[123]$/.test(args[2]))
    throw Error("Use --plan --batch 1|2|3 or --live-model --batch 1|2|3");
  return {mode:args[0]==="--live-model"?"live-model":"plan",batch:Number(args[2])};
}
async function main(args=process.argv.slice(2)){
  const {mode,batch}=parseArgs(args);
  if(mode==="plan"){console.log(JSON.stringify(plan(batch),null,2));return;}
  const report=await runBatch(batch,{apiKey:process.env.OPENAI_API_KEY,enabled:true,
    emit:c=>console.log(JSON.stringify(c))});
  // Exact outcome match for every case, not just successful JSON.
  console.log(JSON.stringify({...report,cases:undefined},null,2));
  if(report.summary.passed!==report.summary.total)process.exitCode=1;
}
if(require.main===module)main().catch(()=>{console.error("Synthetic evaluation held: check CLI arguments and private OPENAI_API_KEY. No response body or key printed.");process.exitCode=1;});
module.exports={plan,score,summarize,runBatch,parseArgs};
