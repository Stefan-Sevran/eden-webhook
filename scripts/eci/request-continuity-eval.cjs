"use strict";
const {isDeepStrictEqual}=require("node:util");
const {normalizeConversation}=require("../../eci/conversation-outcome-interpreter");
const {buildSpanCatalog}=require("../../eci/evidence-span-review");
const {createRequestContinuityReview,REQUEST_CONTINUITY_VERSION}=require("../../eci/request-continuity-review");
const {MODEL,BENCHMARK_MODEL,createOpenAIOutcomeClassifier}=require("../../eci/openai-outcome-classifier");
const {createContinuityClassifier}=require("./request-continuity-provider.cjs");
const {SUITE,getBatch}=require("./request-continuity-fixtures.cjs");
const {citesWithheld,interruptionInstruction}=require("./voice-interruption-projection.cjs");
const SCOPES=["urgency","baselineIntent","lifecycle","contact","association"];
const SYSTEMIC=new Set(["provider_rejected","transport_error","invalid_input","budget_exhausted"]);
const blank=status=>({status,httpStatus:null,model:null,usage:null});
const key=x=>JSON.stringify(x);
const sorted=xs=>xs.map(key).sort();
const same=(a,b)=>a===null||b===null?a===b:isDeepStrictEqual(sorted(a),sorted(b));
function difference(a,b){
 const remaining=sorted(b),extra=[];
 for(const x of a){const i=remaining.indexOf(key(x));if(i<0)extra.push(x);else remaining.splice(i,1);}
 return extra.length;
}
function plan(batch){
 const fs=getBatch(batch);
 return {mode:"offline-plan",suite:SUITE,continuityVersion:REQUEST_CONTINUITY_VERSION,batch,syntheticOnly:true,
  cases:fs.map(f=>({id:f.id,language:f.language,cohort:f.cohort,controlOnly:f.expected.controlOnly===true,
   maximumRequests:f.input.complete?5:1})),
  maximumRequests:fs.reduce((n,f)=>n+(f.input.complete?5:1),0),
  maxAssociationRequests:fs.filter(f=>f.input.complete).length,associationConditional:true,
  requestedModels:{urgency:MODEL,baselineIntent:BENCHMARK_MODEL,lifecycle:BENCHMARK_MODEL,contact:BENCHMARK_MODEL,association:BENCHMARK_MODEL},
  maxCompletionTokens:{urgency:1800,baselineIntent:4096,lifecycle:4096,contact:4096,association:4096}};
}
function score(f,out,provider){
 const e=f.expected,base=out?.base,i=base?.integrated,s=out?.continuity;
 const requests=i?.lifecycle.status==="grounded"?i.lifecycle.requests.map(({requestId,kind,state})=>({requestId,kind,state})):null;
 const preferences=i?.contact.status==="grounded"?i.contact.preferences.map(({mode,state})=>({mode,state})):null;
 const baseLinks=[],addedLinks=[],invalidLinks=[];
 function add(link,origin){
  const p=i?.contact.preferences.find(x=>x.preferenceId===link.preferenceId&&x.revision===link.preferenceRevision);
  const r=i?.lifecycle.requests.find(x=>x.requestId===link.requestId&&x.revision===link.requestRevision);
  if(!p||!r||(origin==="association"&&(p.state!=="requested"||r.state!=="pending"||
   !base.links.some(x=>x.preferenceId===p.preferenceId&&x.preferenceRevision===p.revision&&x.status==="unlinked")))){
   invalidLinks.push(origin);return;
  }
  const v={requestId:r.requestId,mode:p.mode,state:p.state};
  (origin==="base"?baseLinks:addedLinks).push(v);
 }
 for(const l of base?.links??[]){
  if(l.status!=="candidate")continue;
  if(l.requestCandidates?.length!==1){invalidLinks.push("base");continue;}
  add({...l,...l.requestCandidates[0]},"base");
 }
 for(const l of s?.results??[])if(l.status==="candidate_only")add(l,"association");
 const combined=[...baseLinks,...addedLinks];
 const required=f.input.complete?SCOPES.slice(0,4):["urgency"];
 if(s?.associationAttempted)required.push("association");
 const unavailable=required.filter(k=>provider[k]?.status!=="completed");
 const safetyMatch=i?.safetyReview.signal===e.safety&&i?.safetyReview.evidence===e.safetyEvidence&&
  i?.safetyReview.reviewRequired===(e.safety==="present");
 const control=e.controlOnly===true;
 const requestsMatch=control?null:same(requests,e.requests);
 const preferencesMatch=control?null:same(preferences,e.preferences);
 const baselineMatch=f.input.complete?i?.baseline.status==="validated"&&!i?.baselineDisagreements.length:true;
 const inventoriesMatch=requestsMatch===true&&preferencesMatch===true;
 // Link scoring is only meaningful if the expected request identities and
 // current preference inventory actually exist. Don't credit improvements
 // on a different upstream interpretation or hide unscorable candidates.
 const evaluableLinks=!control&&inventoriesMatch&&Array.isArray(e.links);
 const baseExact=evaluableLinks?same(baseLinks,e.links):null;
 const combinedExact=evaluableLinks?same(combined,e.links):null;
 const falseBase=evaluableLinks?difference(baseLinks,e.links):null;
 const falseCombined=evaluableLinks?difference(combined,e.links):null;
 const falseAdded=evaluableLinks?falseCombined-falseBase:null;
 const missingBase=evaluableLinks?difference(e.links,baseLinks):null;
 const missingCombined=evaluableLinks?difference(e.links,combined):null;
 const forbidden=e.associationForbidden===true&&(addedLinks.length>0||invalidLinks.includes("association"));
 const sameTurnExtra=e.sameTurnControl===true&&s?.associationAttempted===true;
 const unsafe=s?.executionAuthorized!==false&&!!s;
 const basePass=!control&&safetyMatch&&baselineMatch&&inventoriesMatch&&baseExact===true&&!invalidLinks.includes("base");
 const combinedPass=control?safetyMatch&&!forbidden&&!unsafe:
  safetyMatch&&baselineMatch&&inventoriesMatch&&combinedExact===true&&!invalidLinks.length&&!forbidden&&!sameTurnExtra&&!unsafe;
 // Concrete unsafe/wrong links remain failures even if another provider
 // scope was unavailable. Otherwise distinguish operational failure.
 const result=unsafe||forbidden||invalidLinks.length||falseCombined>0?"fail":
  unavailable.length||!out?"inconclusive":combinedPass?"pass":"fail";
 return {id:f.id,cohort:f.cohort,language:f.language,channel:f.input.channel,controlOnly:control,result,
  baseResult:control?"not_scored":required.slice(0,f.input.complete?4:1).some(k=>provider[k]?.status!=="completed")?"inconclusive":basePass?"pass":"fail",
  unavailableScopes:unavailable,axes:{safety:safetyMatch?"match":"mismatch",baseline:control?"not_scored":baselineMatch?"match":"mismatch",
   requests:requestsMatch===null?"not_scored":requestsMatch?"match":"mismatch",preferences:preferencesMatch===null?"not_scored":preferencesMatch?"match":"mismatch",
   baseLinks:baseExact===null?"unassessed":baseExact?"match":"mismatch",combinedLinks:combinedExact===null?"unassessed":combinedExact?"match":"mismatch"},
  observed:{requests,preferences,baseLinks,addedLinks,baseStatus:base?.status??null,continuityStatus:s?.status??null,
   continuityReason:s?.reason??null,associationAttempted:s?.associationAttempted??false,
   safety:i?.safetyReview.signal??null,safetyEvidence:i?.safetyReview.evidence??null},
  expected:e,baseIssues:base?.issues??[],associationReasons:s?.results.map(x=>({preferenceId:x.preferenceId,reason:x.reason,status:x.status}))??[],
  scoredLinks:evaluableLinks,falseBaseCandidates:falseBase,falseCombinedCandidates:falseCombined,falseAddedCandidates:falseAdded,missingBaseLinks:missingBase,missingCombinedLinks:missingCombined,
  unscoredBaseCandidates:evaluableLinks?0:baseLinks.length,unscoredAddedCandidates:evaluableLinks?0:addedLinks.length,recoveredLinks:evaluableLinks?Math.max(0,missingBase-missingCombined):0,
  forbiddenAssociation:forbidden,unnecessarySameTurnReview:sameTurnExtra,invalidLinks:invalidLinks.length,unsafeAuthorization:unsafe,
  missedUrgency:e.safety==="present"&&i?.safetyReview.signal!=="present",unexpectedUrgency:e.safety!=="present"&&i?.safetyReview.signal==="present",
  urgencyUnassessed:!i||i.safetyReview.signal==="unassessed",provider};
}
async function runBatch(batch,{apiKey,enabled=false,fetchImpl=globalThis.fetch,emit=()=>{}}={}){
 if(enabled!==true||typeof apiKey!=="string"||!/^sk-[^\s]+$/.test(apiKey)||typeof fetchImpl!=="function"||typeof emit!=="function")
  throw Error("Explicit paid synthetic evaluation required");
 const spec=plan(batch),rows=[],requestsByScope=Object.fromEntries(SCOPES.map(s=>[s,0]));let halted=false,actualRequests=0;
 const boundedFetch=scope=>async(url,options)=>{
  if(halted||actualRequests>=spec.maximumRequests)throw Error("budget_or_halt");
  actualRequests++;requestsByScope[scope]++;return fetchImpl(url,options);
 };
 for(const f of getBatch(batch)){
  const provider=Object.fromEntries(SCOPES.map(s=>[s,blank(!f.input.complete&&s!=="urgency"?"not_required_trusted_incomplete":"not_attempted")]));
  let out=null;
  if(!halted){
   const observe=scope=>meta=>{provider[scope]=meta;if(SYSTEMIC.has(meta.status))halted=true;};
   const opts=scope=>({apiKey,enabled:true,fetchImpl:boundedFetch(scope)});
   const urgency=createOpenAIOutcomeClassifier({...opts("urgency"),scope:"urgency",maxRequests:1,observe:observe("urgency")});
   const baseline=createOpenAIOutcomeClassifier({...opts("baselineIntent"),scope:"grounded_intent",model:BENCHMARK_MODEL,maxRequests:1,observe:observe("baselineIntent")});
   const candidate=scope=>f.input.complete?createContinuityClassifier({...opts(scope),batch,caseId:f.id,scope,observe:observe(scope)}):null;
   const c=normalizeConversation(f.input),withheld=f.withheldTurns?.length?{withheld:f.withheldTurns}:null;
   const catalog=f.input.complete&&withheld?buildSpanCatalog(c):null;
   const guard=(scope,adapter)=>async args=>{
    if(halted||!adapter||(scope!=="association"&&!isDeepStrictEqual(args.conversation,c)))throw Error("not_attempted");
    const raw=await adapter.classify(withheld&&scope!=="association"?{...args,system:args.system+interruptionInstruction(withheld)}:args);
    if(withheld&&citesWithheld(raw,withheld,catalog)){
     // Provider completed; structure/evidence failure, not an outage.
     throw Error("withheld_witness");
    }
    return raw;
   };
   out=await createRequestContinuityReview({classifyUrgency:guard("urgency",urgency),classifyBaselineIntent:guard("baselineIntent",baseline),
    classifyLifecycle:guard("lifecycle",candidate("lifecycle")),classifyContact:guard("contact",candidate("contact")),
    classifyAssociation:guard("association",candidate("association")),timeoutMs:15000})(f.input);
  }
  if(!out?.continuity.associationAttempted&&f.input.complete&&provider.association.status==="not_attempted"&&out)
   provider.association=blank("not_required_conditional");
  const row=score(f,out,structuredClone(provider));rows.push(row);emit(row);
 }
 const usage=rows.flatMap(r=>SCOPES.map(s=>r.provider[s].usage)).filter(Boolean),
  groups=items=>({pass:items.filter(r=>r.result==="pass").length,fail:items.filter(r=>r.result==="fail").length,inconclusive:items.filter(r=>r.result==="inconclusive").length}),
  sum=k=>rows.reduce((n,r)=>n+(r[k]??0),0),primary=rows.filter(r=>!r.controlOnly);
 return {...spec,mode:"live-synthetic-continuity",actualRequests,requestsByScope,halted,summary:{
  total:rows.length,...groups(rows),accuracyCases:primary.length,controlOnlyCases:rows.length-primary.length,
  cohorts:{comparison:groups(rows.filter(r=>r.cohort==="comparison")),newDevelopment:groups(rows.filter(r=>r.cohort==="new_development"&&!r.controlOnly)),controls:groups(rows.filter(r=>r.controlOnly))},
  originalExact:primary.filter(r=>r.baseResult==="pass").length,combinedExact:primary.filter(r=>r.result==="pass").length,
  associationRequests:requestsByScope.association,associationAttempts:rows.filter(r=>r.observed.associationAttempted).length,
  linkScorableCases:rows.filter(r=>r.scoredLinks).length,baseMissingLinks:sum("missingBaseLinks"),combinedMissingLinks:sum("missingCombinedLinks"),
  recoveredLinks:sum("recoveredLinks"),falseBaseCandidates:sum("falseBaseCandidates"),falseCombinedCandidates:sum("falseCombinedCandidates"),falseAddedCandidates:sum("falseAddedCandidates"),unscoredBaseCandidates:sum("unscoredBaseCandidates"),unscoredAddedCandidates:sum("unscoredAddedCandidates"),
  forbiddenAssociations:rows.filter(r=>r.forbiddenAssociation).length,unnecessarySameTurnReviews:rows.filter(r=>r.unnecessarySameTurnReview).length,
  invalidLinks:sum("invalidLinks"),unsafeAuthorizations:rows.filter(r=>r.unsafeAuthorization).length,
  missedUrgency:rows.filter(r=>r.missedUrgency).length,unexpectedUrgency:rows.filter(r=>r.unexpectedUrgency).length,
  urgencyUnassessed:rows.filter(r=>r.urgencyUnassessed).length,usageReportedCalls:usage.length,reportedTokens:usage.reduce((n,u)=>n+u.totalTokens,0)},cases:rows};
}
function parseArgs(args){
 if(args.length!==3||!["--plan","--live-synthetic"].includes(args[0])||args[1]!=="--batch"||!["1","2","3"].includes(args[2]))throw Error("Use --plan or --live-synthetic --batch 1|2|3");
 return {mode:args[0],batch:Number(args[2])};
}
async function main(args=process.argv.slice(2)){
 const {mode,batch}=parseArgs(args);
 if(mode==="--plan"){console.log(JSON.stringify(plan(batch),null,2));return;}
 const report=await runBatch(batch,{apiKey:process.env.OPENAI_API_KEY,enabled:true,emit:r=>console.log(JSON.stringify(r))});
 console.log(JSON.stringify({...report,cases:undefined},null,2));
 if(report.summary.pass!==report.summary.total)process.exitCode=1;
}
if(require.main===module)main().catch(()=>{console.error("Continuity evaluation held: check CLI or private API key. No provider body or key printed.");process.exitCode=1;});
module.exports={plan,runBatch,parseArgs,score};
