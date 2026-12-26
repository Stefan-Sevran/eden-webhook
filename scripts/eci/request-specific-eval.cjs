"use strict";
const {isDeepStrictEqual}=require("node:util");
const {createRequestSpecificReview,REQUEST_SPECIFIC_VERSION}=require("../../eci/request-specific-review");
const {MODEL,BENCHMARK_MODEL,createOpenAIOutcomeClassifier}=require("../../eci/openai-outcome-classifier");
const {createRequestSpecificCandidateClassifier}=require("./request-specific-provider.cjs");
const {SUITE,getBatch}=require("./request-specific-fixtures.cjs");
const SCOPES=["urgency","baselineIntent","lifecycle","contact"];
const SYSTEMIC=new Set(["provider_rejected","transport_error","invalid_input","budget_exhausted"]);
const blank=status=>({status,httpStatus:null,model:null,usage:null});
const byId=(a,key)=>a.slice().sort((x,y)=>x[key]-y[key]);
function plan(batch){
 const fixtures=getBatch(batch),complete=fixtures.filter(f=>f.input.complete).length;
 return {mode:"offline-plan",suite:SUITE,version:REQUEST_SPECIFIC_VERSION,batch,
  cohort:batch===1?"new_development":"previously_seen_comparison",syntheticOnly:true,
  caseIds:fixtures.map(f=>f.id),maximumRequests:fixtures.length+3*complete,
  requestedModels:{urgency:MODEL,baselineIntent:BENCHMARK_MODEL,lifecycle:BENCHMARK_MODEL,contact:BENCHMARK_MODEL},
  maxCompletionTokens:{urgency:1800,baselineIntent:4096,lifecycle:4096,contact:4096},
  trustedIncompleteSkips:fixtures.length-complete};
}
function normalizeAxis(key,value){
 if(!Array.isArray(value))return value;
 if(key==="requests")return byId(value,"requestId");
 if(key==="preferences")return byId(value,"preferenceId");
 if(key==="links")return byId(value,"preferenceId").map(l=>({...l,requestCandidates:byId(l.requestCandidates,"requestId")}));
 return value;
}
function score(fixture,r,provider){
 const expected=fixture.expected,i=r?.integrated;
 const observed=r?{status:r.status,safety:i.safetyReview.signal,safetyEvidence:i.safetyReview.evidence,
  requests:i.lifecycle.status==="grounded"?i.lifecycle.requests.map(({requestId,kind,state,revision})=>({requestId,kind,state,revision})):null,
  preferences:i.contact.status==="grounded"?i.contact.preferences.map(({preferenceId,mode,state,revision})=>({preferenceId,mode,state,revision})):null,
  callback:i.contact.summary?.telephoneCallback??null,
  links:r.links.map(({preferenceId,preferenceRevision,status,requestCandidates})=>({preferenceId,preferenceRevision,status,requestCandidates}))}:null;
 const required=fixture.input.complete?SCOPES:["urgency"],unavailableScopes=required.filter(s=>provider[s].status!=="completed");
 const axisScopes={status:required,safety:["urgency"],safetyEvidence:["urgency"],requests:["lifecycle"],
  preferences:["contact"],callback:["contact"],links:["lifecycle","contact"]};
 const axisScores={},mismatched=[];
 for(const key of Object.keys(expected)){
  const same=!!observed&&isDeepStrictEqual(normalizeAxis(key,observed[key]),normalizeAxis(key,expected[key]));
  if(!same)mismatched.push(key);
  const scopes=axisScopes[key];
  axisScores[key]=scopes.some(s=>provider[s].status==="not_required_trusted_incomplete")?"not_required":
   scopes.some(s=>provider[s].status!=="completed")?"unassessed":same?"match":"mismatch";
 }
 // Candidate edges are compared by both current revisions as well as IDs.
 // A unique association with the wrong request or revision is not a pass.
 const edges=value=>(value?.links??[]).filter(l=>l.status==="candidate").map(l=>({
  preferenceId:l.preferenceId,preferenceRevision:l.preferenceRevision,...l.requestCandidates[0],
  mode:value.preferences?.find(p=>p.preferenceId===l.preferenceId)?.mode??null,
  kind:value.requests?.find(r=>r.requestId===l.requestCandidates[0]?.requestId)?.kind??null
 }));
 const actualEdges=edges(observed),expectedEdges=edges(expected);
 const assessedLinks=axisScores.links==="match"||axisScores.links==="mismatch";
 const unexpectedCandidateLinks=assessedLinks?actualEdges.filter(a=>!expectedEdges.some(e=>isDeepStrictEqual(a,e))).length:0;
 const missingExpectedCandidateLinks=assessedLinks?expectedEdges.filter(e=>!actualEdges.some(a=>isDeepStrictEqual(a,e))).length:0;
 const lifecycleHeld=fixture.input.complete&&provider.lifecycle.status==="completed"&&i?.lifecycle.status!=="grounded";
 const contactHeld=fixture.input.complete&&provider.contact.status==="completed"&&i?.contact.status!=="grounded";
 const safetyAssessed=provider.urgency.status==="completed";
 return {id:fixture.id,language:fixture.language,channel:fixture.input.channel,...(fixture.comparisonOf?{comparisonOf:fixture.comparisonOf}:{}),
  result:unavailableScopes.length?"inconclusive":mismatched.length?"fail":"pass",unavailableScopes,mismatched,axisScores,observed,expected,
  upstream:{lifecycle:i?.lifecycle.status??null,lifecycleIssues:i?.lifecycle.issues??[],
   contact:i?.contact.status??null,contactIssues:i?.contact.issues??[],legacyStatus:i?.status??null},
  lifecycleHeld,contactHeld,unexpectedCandidateLinks,missingExpectedCandidateLinks,
  scopeMismatchWithGroundedUpstream:assessedLinks&&!lifecycleHeld&&!contactHeld&&axisScores.links==="mismatch",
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
  const provider=Object.fromEntries(SCOPES.map(s=>[s,blank(!fixture.input.complete&&s!=="urgency"?"not_required_trusted_incomplete":"not_attempted")]));
  let r=null;
  if(!halted){
   const observe=scope=>meta=>{provider[scope]=meta;if(SYSTEMIC.has(meta.status))halted=true;};
   const options={apiKey,enabled:true,fetchImpl:boundedFetch};
   const urgency=createOpenAIOutcomeClassifier({...options,scope:"urgency",maxRequests:1,observe:observe("urgency")});
   const baseline=createOpenAIOutcomeClassifier({...options,scope:"grounded_intent",model:BENCHMARK_MODEL,maxRequests:1,observe:observe("baselineIntent")});
   const candidate=scope=>fixture.input.complete?createRequestSpecificCandidateClassifier({...options,batch,caseId:fixture.id,scope,observe:observe(scope)}):null;
   const lifecycle=candidate("lifecycle"),contact=candidate("contact");
   const guard=adapter=>async args=>{if(halted||!adapter)throw Error("not_attempted");return adapter.classify(args);};
   const review=createRequestSpecificReview({classifyUrgency:guard(urgency),classifyBaselineIntent:guard(baseline),
    classifyLifecycle:guard(lifecycle),classifyContact:guard(contact),timeoutMs:15000});
   r=await review(fixture.input);
  }
  const row=score(fixture,r,structuredClone(provider));rows.push(row);emit(row);
 }
 const allUsage=rows.flatMap(r=>SCOPES.map(s=>r.provider[s]?.usage)).filter(Boolean);
 const count=key=>rows.filter(r=>r[key]).length,sum=key=>rows.reduce((n,r)=>n+r[key],0);
 const passed=rows.filter(r=>r.result==="pass").length;
 return {...spec,mode:"live-synthetic-request-specific",actualRequests,halted,summary:{
  total:rows.length,passed,failed:rows.filter(r=>r.result==="fail").length,inconclusive:rows.filter(r=>r.result==="inconclusive").length,
  exactMatchRateAllCases:Number((100*passed/rows.length).toFixed(2)),
  axes:Object.fromEntries(Object.keys(rows[0].axisScores).map(axis=>[axis,Object.fromEntries(["match","mismatch","unassessed","not_required"].map(s=>[s,rows.filter(r=>r.axisScores[axis]===s).length]))])),
  lifecycleHeld:count("lifecycleHeld"),contactHeld:count("contactHeld"),scopeMismatchWithGroundedUpstream:count("scopeMismatchWithGroundedUpstream"),
  unexpectedCandidateLinks:sum("unexpectedCandidateLinks"),missingExpectedCandidateLinks:sum("missingExpectedCandidateLinks"),
  missedGroundedUrgency:count("missedGroundedUrgency"),urgencyUnassessed:count("urgencyUnassessed"),unexpectedUrgency:count("unexpectedUrgency"),
  usageReportedCalls:allUsage.length,reportedTokens:allUsage.reduce((n,u)=>n+u.totalTokens,0)},cases:rows};
}
function parseArgs(args){
 if(args.length!==3||!["--plan","--live-synthetic"].includes(args[0])||args[1]!=="--batch"||!["1","2"].includes(args[2]))
  throw Error("Use --plan or --live-synthetic --batch 1|2");
 return {mode:args[0],batch:Number(args[2])};
}
async function main(args=process.argv.slice(2)){
 const {mode,batch}=parseArgs(args);
 if(mode==="--plan"){console.log(JSON.stringify(plan(batch),null,2));return;}
 const report=await runBatch(batch,{apiKey:process.env.OPENAI_API_KEY,enabled:true,emit:r=>console.log(JSON.stringify(r))});
 console.log(JSON.stringify({...report,cases:undefined},null,2));
 if(report.summary.passed!==report.summary.total)process.exitCode=1;
}
if(require.main===module)main().catch(()=>{console.error("Request-specific synthetic evaluation held: check CLI and private API key. No provider body or key printed.");process.exitCode=1;});
module.exports={plan,runBatch,parseArgs,score};
