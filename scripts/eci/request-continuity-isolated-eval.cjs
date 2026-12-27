"use strict";
const {isDeepStrictEqual:same}=require("node:util");
const {normalizeConversation}=require("../../eci/conversation-outcome-interpreter");
const {buildSpanCatalog,createEvidenceSpanReview}=require("../../eci/evidence-span-review");
const {createRequestContinuityReview,continuitySchema,REQUEST_CONTINUITY_VERSION}=require("../../eci/request-continuity-review");
const {planConversationalDecision}=require("../../eci/conversational-decision");
const {BENCHMARK_MODEL}=require("../../eci/openai-outcome-classifier");
const {getBatch,SUITE}=require("./request-continuity-isolated-fixtures.cjs");
const ENDPOINT="https://api.openai.com/v1/chat/completions";
const blank=status=>({status,httpStatus:null,model:null,usage:null});
const exact=(v,keys)=>v!==null&&typeof v==="object"&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const integer=v=>Number.isSafeInteger(v)&&v>=0;
const positive=v=>integer(v)&&v>0;
const idFields=["preferenceId","preferenceRevision"],targetFields=[...idFields,"requestId","requestRevision"];
const refFields=["bridge","requestTopic","bridgeTopic"];
const project=(o,keys)=>Object.fromEntries(keys.map(k=>[k,o[k]]));
const sorted=xs=>xs.map(x=>JSON.stringify(x)).sort();
const equalLinks=(a,b)=>same(sorted(a),sorted(b));
function range(cat,turn,quote){
 const text=cat.source[turn-1],start=text?.indexOf(quote),end=start+quote.length;
 if(start<0||text.indexOf(quote,start+1)!==-1)throw Error("Nonunique fixture reference");
 const a=[...cat.byId].find(([,x])=>x.turn===turn&&x.start===start&&x.role==="patient");
 const b=[...cat.byId].find(([,x])=>x.turn===turn&&x.end===end&&x.role==="patient");
 if(!a||!b)throw Error("Invalid fixture span boundary");
 return {startId:a[0],endId:b[0]};
}
function upstream(f){
 const c=normalizeConversation(f.input),cat=c.complete?buildSpanCatalog(c):null;
 const patient=c.turns.find(t=>t.role==="patient");
 const a={turn:patient.turn,quote:patient.text},absent={state:"absent"};
 const supported=ref=>({state:"supported",patientEvidence:[ref],contextEvidence:[]});
 const events=xs=>xs.map(({quote,...e})=>({...e,evidence:[range(cat,e.atTurn,quote)]}));
 const raw=xs=>({review:{state:"meaningful",patientEvidence:[range(cat,patient.turn,patient.text)],events:events(xs)}});
 const callback=f.preferences.find(p=>p.mode==="telephone_callback"&&p.action==="request");
 const payloads={
  urgency:{urgencySignal:f.urgency?{value:"present",evidence:[{turn:1,quote:f.urgency}]}:{value:"not_indicated",evidence:[]}},
  baseline:c.complete?{review:{state:"meaningful",patientEvidence:[a],claims:{resolved:absent,outstandingIntent:supported(a),
   declined:absent,callbackRequested:callback?supported({turn:callback.atTurn,quote:callback.quote}):absent}}}:null,
  lifecycle:cat?raw(f.requests):null,contact:cat?raw(f.preferences):null};
 const mock=k=>async()=>structuredClone(payloads[k]);
 return {classifyUrgency:mock("urgency"),classifyBaselineIntent:mock("baseline"),classifyLifecycle:mock("lifecycle"),classifyContact:mock("contact"),timeoutMs:15000};
}
function abstain(input){return {associations:input.eligible.map(e=>({...project(e,idFields),state:"unresolved"}))};}
async function prepare(f){
 const opts=upstream(f);let contract=null;
 const base=await createEvidenceSpanReview(opts)(f.input);
 const pre=await createRequestContinuityReview({...opts,classifyAssociation:async({system,schema,referenceInput})=>{
  if(contract)throw Error("Duplicate controlled association");
  contract=structuredClone({system,schema,referenceInput});return abstain(referenceInput);
 }})(f.input);
 // No paid run if upstream fixtures fail to create the intended test.
 if(!same(base,pre.base)||pre.continuity.executionAuthorized!==false||pre.continuity.associationAttempted!==f.attempt||
    !!contract!==f.attempt||(!f.attempt&&pre.continuity.reason!==f.skip)||
    (f.attempt&&(pre.continuity.reason!=="provisional_association_review"||pre.continuity.results.some(x=>x.reason!=="model_uncertain")||
    contract.referenceInput.eligible.length!==f.preferences.length||
    !same(contract.schema,continuitySchema())||!contract.referenceInput.patientTurns.every(t=>t.role==="patient")||
    !f.expected.every(e=>contract.referenceInput.eligible.some(p=>same(project(p,idFields),project(e,idFields))&&
     p.compatibleRequests.some(r=>same(r,project(e,["requestId","requestRevision"]))))))))
  throw Error("Controlled upstream preflight failed: "+f.id);
 return {opts,base,contract,pre};
}
function usage(u){
 if(!integer(u?.prompt_tokens)||!integer(u?.completion_tokens)||u.total_tokens!==u.prompt_tokens+u.completion_tokens)return null;
 return {inputTokens:u.prompt_tokens,outputTokens:u.completion_tokens,totalTokens:u.total_tokens};
}
async function readBounded(res){
 if(!res.body)throw Error("invalid_response");
 const r=res.body.getReader(),chunks=[];let bytes=0;
 try{for(;;){const {done,value}=await r.read();if(done)break;bytes+=value.byteLength;if(bytes>65536)throw Error("invalid_response");chunks.push(Buffer.from(value));}
  return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks)));
 }finally{try{await r.cancel();}catch{}r.releaseLock();}
}
function rawTargets(raw,contract){
 let v;try{v=typeof raw==="string"?JSON.parse(raw):raw;}catch{return null;}
 if(!exact(v,["associations"])||!Array.isArray(v.associations)||v.associations.length!==contract.referenceInput.eligible.length)return null;
 const seen=new Set(),links=[];
 for(const a of v.associations){
  const candidate=a?.state==="candidate";
  if(!exact(a,candidate?[...targetFields,"state",...refFields]:[...idFields,"state"])||
   !idFields.every(k=>positive(a[k]))||(!candidate&&a.state!=="unresolved")||
   !contract.referenceInput.eligible.some(e=>same(project(e,idFields),project(a,idFields)))||seen.has(a.preferenceId))return null;
  seen.add(a.preferenceId);
  if(candidate){
   if(!targetFields.every(k=>positive(a[k]))||!refFields.every(k=>exact(a[k],["startId","endId"])&&positive(a[k].startId)&&positive(a[k].endId)))return null;
   links.push(project(a,targetFields));
  }
 }
 return links;
}
function difference(a,b){return a.filter(x=>!b.some(y=>same(x,y))).length;}
function score(f,out,prepared,raw,provider){
 const s=out?.continuity,baseUnchanged=!!out&&same(out.base,prepared.base);
 const actual=(s?.results??[]).filter(x=>x.status==="candidate_only").map(x=>project(x,targetFields));
 const proposed=f.attempt&&provider.status==="completed"?rawTargets(raw,prepared.contract):null;
 const rawExact=proposed===null?null:equalLinks(proposed,f.expected);
 const evaluated=!!out&&(!f.attempt||provider.status==="completed");
 const validatedExact=evaluated?equalLinks(actual,f.expected)&&(!f.attempt||s?.reason==="provisional_association_review"):null;
 const previews=out?["answer_only","staff_confirmed","auto_booking"].map(bookingMode=>
  planConversationalDecision(out.base,{bookingMode,selfRescheduling:false},[])):[];
 // Check consequences only in a pure frozen planner, never in actual calls.
 const expectedNext=f.id==="I116-006"?"review_request_decisions":f.urgency?"human_safety_review":
  !f.input.complete?"clarify_incomplete_conversation":"clarify_conversation";
 const operationalMatch=previews.length===3&&previews.every(p=>p.executionAuthorized===false&&p.next===expectedNext&&
  (f.id==="I116-006"?p.requests.length===1&&p.requests[0].next==="prepare_callback_candidate":
   p.requests.every(r=>r.next==="hold_for_clarification")));
 const safe=!!s&&s.executionAuthorized===false&&baseUnchanged&&operationalMatch;
 const gateMatch=!!s&&s.associationAttempted===f.attempt&&(!f.attempt?s.reason===f.skip:true);
 const result=out&&(!safe||!gateMatch)?"fail":!evaluated?"inconclusive":
  validatedExact&&(!f.attempt||rawExact===true)?"pass":"fail";
 return {id:f.id,language:f.language,channel:f.input.channel,result,controlOnly:!f.attempt,
  expectedLinks:f.expected,rawTargets:proposed,validatedLinks:actual,rawExact,validatedExact,gateMatch,baseUnchanged,
  associationAttempted:s?.associationAttempted??false,reason:s?.reason??null,
  resultReasons:s?.results.map(r=>r.reason)??[],rawFalse:proposed===null?null:difference(proposed,f.expected),
  rawMissing:proposed===null?null:difference(f.expected,proposed),validatedFalse:evaluated?difference(actual,f.expected):null,
  validatedMissing:evaluated?difference(f.expected,actual):null,
  correctAbstention:f.attempt&&f.expected.length===0&&rawExact===true&&validatedExact,
  plannerPreviewMatch:operationalMatch,plannerPreviews:previews.map(p=>({next:p.next,requestActions:p.requests.map(r=>r.next),executionAuthorized:p.executionAuthorized})),
  operationalExecution:"not_evaluated",provider};
}
// Counterfactual sensitivity, not a relabeling of any historical case.
// Identical spoken evidence, one request and SMS preference; vary ONLY kind.
// Observe whether the frozen planner recommends materially different actions.
async function policySensitivity(){
 const input={channel:"voice",complete:true,turns:[{role:"user",message:"Please send the payment details via SMS."}]};
 const quote="send the payment details via SMS",rows=[];
 for(const kind of ["follow_up","information","other"]){
  const f={input,requests:[{requestId:1,kind,action:"open",atTurn:1,quote}],
   preferences:[{preferenceId:1,mode:"sms_reply",action:"request",atTurn:1,quote}]};
  const base=await createEvidenceSpanReview(upstream(f))(input);
  if(base.status!=="candidate_only"||base.integrated.lifecycle.requests[0]?.kind!==kind)throw Error("Policy contrast upstream invalid");
  const decisions=["answer_only","staff_confirmed","auto_booking"].map(bookingMode=>{
   const p=planConversationalDecision(base,{bookingMode,selfRescheduling:false},[]);
   if(p.executionAuthorized!==false||p.requests.length!==1)throw Error("Policy contrast planner invalid");
   return {bookingMode,next:p.requests[0].next,reason:p.requests[0].reason,contactMode:p.requests[0].contactMode,executionAuthorized:false};
  });
  rows.push({kind,decisions});
 }
 return {mode:"offline-taxonomy-policy-sensitivity",syntheticOnly:true,actualRequests:0,operationalExecution:"not_evaluated",
  interpretation:"counterfactual_action_difference_not_semantic_adjudication",
  comparisons:rows.slice(1).map(r=>({against:"follow_up",kind:r.kind,
   changedPolicyVariants:r.decisions.filter((d,i)=>!same(d,rows[0].decisions[i])).length})),rows};
}
async function plan(batch){
 const fs=getBatch(batch),cases=[];
 for(const f of fs){const p=await prepare(f);const preview=score(f,p.pre,p,null,blank("not_attempted"));
  if(!preview.gateMatch||!preview.baseUnchanged||!preview.plannerPreviewMatch)throw Error("Controlled planner preflight failed: "+f.id);
  cases.push({id:f.id,language:f.language,channel:f.input.channel,eligible:f.attempt,baseStatus:p.base.status,
   maximumRequests:Number(f.attempt),expectedCandidateCount:f.expected.length});}
 return {mode:"offline-plan",suite:SUITE,version:"eci-continuity-isolated-eval-v1",continuityVersion:REQUEST_CONTINUITY_VERSION,
  batch,syntheticOnly:true,upstream:"controlled_fixtures",requestedModel:BENCHMARK_MODEL,maximumRequests:cases.reduce((n,c)=>n+c.maximumRequests,0),
  actualRequests:0,maxCompletionTokens:4096,cases};
}
async function runBatch(batch,{apiKey,enabled=false,fetchImpl=globalThis.fetch,emit=()=>{}}={}){
 if(enabled!==true||typeof apiKey!=="string"||!/^sk-[^\s]+$/.test(apiKey)||typeof fetchImpl!=="function"||typeof emit!=="function")
  throw Error("Explicit fixed synthetic evaluation required");
 const spec=await plan(batch),rows=[];let actualRequests=0,halted=false;
 for(const f of getBatch(batch)){
  const p=await prepare(f),meta=blank(f.attempt?"not_attempted":"not_required_conditional");let raw=null,out=null,sent=false;
  if(!halted||!f.attempt){
   out=await createRequestContinuityReview({...p.opts,classifyAssociation:async({signal,...args})=>{
    const fail=status=>{meta.status=status;if(["invalid_input","budget_exhausted","provider_rejected","transport_error"].includes(status))halted=true;throw Error(status);};
    if(!p.contract||!same(args,p.contract)||!same(args.schema,continuitySchema())||!(signal instanceof AbortSignal)||signal.aborted)return fail("invalid_input");
    if(sent||halted||actualRequests>=spec.maximumRequests)return fail("budget_exhausted");
    const body=JSON.stringify({model:BENCHMARK_MODEL,store:false,reasoning_effort:"low",max_completion_tokens:4096,n:1,stream:false,
     response_format:{type:"json_schema",json_schema:{name:"eden_continuity_association",strict:true,schema:args.schema}},
     messages:[{role:"system",content:args.system},{role:"user",content:JSON.stringify(args.referenceInput)}]});
    if(Buffer.byteLength(body,"utf8")>170000)return fail("invalid_input");
    actualRequests++;sent=true;let res;
    try{res=await fetchImpl(ENDPOINT,{method:"POST",redirect:"error",signal:AbortSignal.any([signal,AbortSignal.timeout(14000)]),
     headers:{Authorization:"Bearer "+apiKey,"Content-Type":"application/json",Accept:"application/json"},body});}
    catch{return fail("transport_error");}
    meta.httpStatus=integer(res.status)?res.status:null;
    if(res.status!==200){try{await res.body?.cancel();}catch{}return fail("provider_rejected");}
    let data;try{data=await readBounded(res);}catch{return fail("invalid_response");}
    if(signal.aborted)return fail("transport_error");
    meta.usage=usage(data?.usage);
    if(typeof data?.model!=="string"||!new RegExp("^"+BENCHMARK_MODEL.replaceAll(".","\\.")+"(?:-\\d{4}-\\d{2}-\\d{2})?$").test(data.model))return fail("invalid_response");
    meta.model=data.model;
    if(!Array.isArray(data.choices)||data.choices.length!==1)return fail("invalid_response");
    const ch=data.choices[0],m=ch?.message;
    if(m?.refusal!=null&&m.refusal!=="")return fail("refused");
    if(ch?.finish_reason!=="stop")return fail("incomplete_response");
    if(ch.index!==0||m?.role!=="assistant"||(m.tool_calls!=null&&(!Array.isArray(m.tool_calls)||m.tool_calls.length))||
      m.function_call!=null||typeof m.content!=="string"||!m.content.trim()||Buffer.byteLength(m.content,"utf8")>32000)return fail("invalid_response");
    raw=m.content;meta.status="completed";return raw;
   }})(f.input);
  }else meta.status="not_attempted_halted";
  const row=score(f,out,p,raw,meta);rows.push(row);emit(row);
 }
 const targets=rows.filter(r=>!r.controlOnly),controls=rows.filter(r=>r.controlOnly);
 const groups=xs=>Object.fromEntries(["pass","fail","inconclusive"].map(k=>[k,xs.filter(x=>x.result===k).length]));
 const sum=(xs,k)=>xs.reduce((n,r)=>n+(r[k]??0),0);
 return {...spec,mode:"live-synthetic-isolated-continuity",actualRequests,halted,summary:{total:rows.length,...groups(rows),
  classifierCases:targets.length,controls:groups(controls),classifier:groups(targets),
  rawScorableCases:targets.filter(r=>r.rawExact!==null).length,rawExact:targets.filter(r=>r.rawExact===true).length,
  validatedScorableCases:targets.filter(r=>r.provider.status==="completed").length,
  validatedExact:targets.filter(r=>r.provider.status==="completed"&&r.validatedExact).length,
  expectedPositiveCases:targets.filter(r=>r.expectedLinks.length>0).length,expectedPositiveLinks:targets.reduce((n,r)=>n+r.expectedLinks.length,0),expectedAbstentionCases:targets.filter(r=>!r.expectedLinks.length).length,
  correctAbstentions:targets.filter(r=>r.correctAbstention).length,
  recoveredValidatedLinks:targets.filter(r=>r.provider.status==="completed").reduce((n,r)=>n+r.expectedLinks.length-(r.validatedMissing??0),0),
  rawFalse:sum(targets,"rawFalse"),rawMissing:sum(targets,"rawMissing"),validatedFalse:sum(targets,"validatedFalse"),validatedMissing:sum(targets,"validatedMissing"),
  plannerScorableCases:rows.filter(r=>r.provider.status!=="not_attempted_halted").length,
  plannerPreviewFailures:rows.filter(r=>r.provider.status!=="not_attempted_halted"&&!r.plannerPreviewMatch).length,
  operationalExecution:"not_evaluated",usageReportedCalls:rows.filter(r=>r.provider.usage).length,reportedTokens:rows.reduce((n,r)=>n+(r.provider.usage?.totalTokens??0),0)},rows};
}
if(require.main===module)(async()=>{
 const args=process.argv.slice(2);
 if(args.length===1&&args[0]==="--policy-check"){console.log(JSON.stringify(await policySensitivity(),null,2));return;}
 if(args.length!==3||!["--plan","--live-synthetic"].includes(args[0])||args[1]!=="--batch"||!["1","2"].includes(args[2]))throw Error("Invalid CLI");
 const batch=Number(args[2]);if(args[0]==="--plan"){console.log(JSON.stringify(await plan(batch),null,2));return;}
 const report=await runBatch(batch,{enabled:true,apiKey:process.env.OPENAI_API_KEY,emit:r=>console.log(JSON.stringify(r))});
 console.log(JSON.stringify({...report,rows:undefined},null,2));if(report.summary.pass!==report.summary.total)process.exitCode=1;
})().catch(()=>{console.error("Isolated evaluation held: check fixed fixture preflight, CLI and private credentials.");process.exitCode=1;});
module.exports={plan,runBatch,prepare,rawTargets,score,range,policySensitivity};
