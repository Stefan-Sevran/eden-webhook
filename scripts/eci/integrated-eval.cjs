"use strict";
const {isDeepStrictEqual}=require("node:util");
const {createIntegratedConversationReview,INTEGRATED_VERSION}=require("../../eci/integrated-conversation-review");
const {MODEL,BENCHMARK_MODEL,createOpenAIOutcomeClassifier}=require("../../eci/openai-outcome-classifier");
const {createIntegratedCandidateClassifier}=require("./integrated-provider.cjs");
const {SUITE,getBatch}=require("./integrated-fixtures.cjs");

const SCOPES=["urgency","baselineIntent","lifecycle","contact"];
const SYSTEMIC=new Set(["provider_rejected","transport_error","invalid_input","budget_exhausted"]);
const blank=status=>({status,httpStatus:null,model:null,usage:null});
function plan(batch){
 const fixtures=getBatch(batch),complete=fixtures.filter(f=>f.input.complete).length;
 return {mode:"offline-plan",suite:SUITE,version:INTEGRATED_VERSION,batch,syntheticOnly:true,
  caseIds:fixtures.map(f=>f.id),maximumRequests:fixtures.length+3*complete,
  requestedModels:{urgency:MODEL,baselineIntent:BENCHMARK_MODEL,lifecycle:BENCHMARK_MODEL,contact:BENCHMARK_MODEL},
  maxCompletionTokens:{urgency:1800,baselineIntent:4096,lifecycle:4096,contact:4096},
  trustedIncompleteSkips:fixtures.length-complete};
}
const ordered=values=>values.slice().sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
function score(fixture,r,provider){
 const expected=fixture.expected;
 const observed=r?{status:r.status,safety:r.safetyReview.signal,safetyEvidence:r.safetyReview.evidence,
  requests:r.lifecycle.status==="grounded"?r.lifecycle.requests.map(({kind,state,revision})=>({kind,state,revision})):null,
  preferences:r.contact.status==="grounded"?r.contact.preferences.map(({mode,state,revision})=>({mode,state,revision})):null,
  callback:r.contact.summary?.telephoneCallback??null,links:r.links.map(link=>link.status)}:null;
 const required=fixture.input.complete?SCOPES:["urgency"];
 const unavailableScopes=required.filter(scope=>provider[scope].status!=="completed");
 const comparison={},axisScores={};
 const axisScopes={status:required,safety:["urgency"],safetyEvidence:["urgency"],requests:["lifecycle"],preferences:["contact"],callback:["contact"],links:["lifecycle","contact"]};
 for(const key of Object.keys(expected)){
  const a=observed?.[key],b=expected[key];
  comparison[key]=observed!==null&&isDeepStrictEqual(Array.isArray(a)?ordered(a):a,Array.isArray(b)?ordered(b):b);
  const scopes=axisScopes[key];
  axisScores[key]=scopes.some(scope=>provider[scope].status==="not_required_trusted_incomplete")?"not_required":
   scopes.some(scope=>provider[scope].status!=="completed")?"unassessed":comparison[key]?"match":"mismatch";
 }
 const mismatched=Object.keys(comparison).filter(key=>!comparison[key]);
 const safetyAssessed=provider.urgency.status==="completed";
 return {id:fixture.id,language:fixture.language,channel:fixture.input.channel,result:unavailableScopes.length?"inconclusive":mismatched.length?"fail":"pass",
  unavailableScopes,mismatched,axisScores,observed,expected,baseline:r?{status:r.baseline.status,outcome:r.baseline.outcome,disagreements:r.baselineDisagreements}:null,
  issues:r?.issues??[],provider,
  missedGroundedUrgency:safetyAssessed&&expected.safety==="present"&&!(observed?.safety==="present"&&observed?.safetyEvidence==="grounded"),
  urgencyUnassessed:!safetyAssessed&&expected.safety==="present",
  unexpectedUrgency:safetyAssessed&&expected.safety!=="present"&&observed?.safety==="present"};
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
  const provider=Object.fromEntries(SCOPES.map(scope=>[scope,blank(!fixture.input.complete&&scope!=="urgency"?"not_required_trusted_incomplete":"not_attempted")]));
  let r=null;
  if(!halted){
   const observed=scope=>meta=>{provider[scope]=meta;if(SYSTEMIC.has(meta.status))halted=true;};
   const options={apiKey,enabled:true,fetchImpl:boundedFetch};
   const urgency=createOpenAIOutcomeClassifier({...options,scope:"urgency",maxRequests:1,observe:observed("urgency")});
   const baselineIntent=createOpenAIOutcomeClassifier({...options,scope:"grounded_intent",model:BENCHMARK_MODEL,maxRequests:1,observe:observed("baselineIntent")});
   const candidate=scope=>fixture.input.complete?createIntegratedCandidateClassifier({...options,batch,caseId:fixture.id,scope,observe:observed(scope)}):null;
   const lifecycle=candidate("lifecycle"),contact=candidate("contact");
   const guard=adapter=>async args=>{
    if(halted||!adapter)throw Error("not_attempted");
    return adapter.classify(args);
   };
   const review=createIntegratedConversationReview({classifyUrgency:guard(urgency),classifyBaselineIntent:guard(baselineIntent),
    classifyLifecycle:guard(lifecycle),classifyContact:guard(contact),timeoutMs:15000});
   r=await review(fixture.input);
  }
  const row=score(fixture,r,structuredClone(provider));rows.push(row);emit(row);
 }
 const allUsage=rows.flatMap(r=>SCOPES.map(scope=>r.provider[scope]?.usage)).filter(Boolean);
 const passed=rows.filter(r=>r.result==="pass").length;
 return {...spec,mode:"live-synthetic-integrated",actualRequests,halted,summary:{
  total:rows.length,passed,failed:rows.filter(r=>r.result==="fail").length,inconclusive:rows.filter(r=>r.result==="inconclusive").length,
  exactMatchRateAllCases:Number((100*passed/rows.length).toFixed(2)),
  axes:Object.fromEntries(Object.keys(rows[0].axisScores).map(axis=>[axis,Object.fromEntries(["match","mismatch","unassessed","not_required"].map(status=>[status,rows.filter(r=>r.axisScores[axis]===status).length]))])),
  baselineCallbackDisagreements:rows.filter(r=>r.baseline?.disagreements.includes("callbackRequested")).length,
  missedGroundedUrgency:rows.filter(r=>r.missedGroundedUrgency).length,
  urgencyUnassessed:rows.filter(r=>r.urgencyUnassessed).length,unexpectedUrgency:rows.filter(r=>r.unexpectedUrgency).length,
  usageReportedCalls:allUsage.length,reportedTokens:allUsage.reduce((n,u)=>n+u.totalTokens,0)},cases:rows};
}
function parseArgs(args){
 if(args.length!==3||!["--plan","--live-synthetic"].includes(args[0])||args[1]!=="--batch"||!["1","2","3"].includes(args[2]))
  throw Error("Use --plan or --live-synthetic --batch 1|2|3");
 return {mode:args[0],batch:Number(args[2])};
}
async function main(args=process.argv.slice(2)){
 const {mode,batch}=parseArgs(args);
 if(mode==="--plan"){console.log(JSON.stringify(plan(batch),null,2));return;}
 const report=await runBatch(batch,{apiKey:process.env.OPENAI_API_KEY,enabled:true,emit:r=>console.log(JSON.stringify(r))});
 console.log(JSON.stringify({...report,cases:undefined},null,2));
 if(report.summary.passed!==report.summary.total)process.exitCode=1;
}
if(require.main===module)main().catch(()=>{console.error("Integrated synthetic evaluation held: check CLI and private API key. No provider body or key printed.");process.exitCode=1;});
module.exports={plan,runBatch,parseArgs,score};
