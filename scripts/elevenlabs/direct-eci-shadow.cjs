"use strict";
// Local, post-call only. No listener, provider mutation, lifecycle writes,
// booking/SMS/notification adapters, or writeback to the voice agent.
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {isDeepStrictEqual:same}=require("node:util");
const {createInterface}=require("node:readline/promises");
const {extractElevenLabsTwilioIdentity}=require("../../missed-call-elevenlabs-identity");
const {directBindingCurrent,directBindingParams}=require("../../missed-call-direct-binding");
const {assertLabScope}=require("./direct-durable-events.cjs");
const {getResource}=require("./inspect.cjs");
const {getNumber,routing,studioBaseline,loadBackup}=require("./direct-preflight.cjs");
const {normalizeConversation}=require("../../eci/conversation-outcome-interpreter");
const {createEvidenceSpanReview,buildSpanCatalog,EVIDENCE_SPAN_VERSION}=require("../../eci/evidence-span-review");
const {planConversationalDecision}=require("../../eci/conversational-decision");
const {MODEL,BENCHMARK_MODEL,createOpenAIOutcomeClassifier}=require("../../eci/openai-outcome-classifier");
const {createVoiceShadowCandidateClassifier}=require("../eci/voice-shadow-provider.cjs");
const {VERSION:INTERRUPTION_VERSION,projectInterruptions,interruptionInstruction,citesWithheld}=require("../eci/voice-interruption-projection.cjs");
const VERSION="eci-direct-voice-shadow-v1",SCOPES=["urgency","baselineIntent","lifecycle","contact"];
const LAB=/^lab-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const valid=(v,re)=>typeof v==="string"&&re.test(v);
const hold=reason=>{throw Error(reason);};
const base=(interruptionAware=false)=>({mode:"post-call-shadow",version:interruptionAware?INTERRUPTION_VERSION:VERSION,localLabOnly:true,syntheticOnly:true,
 executionAuthorized:false,executionPerformed:false,transcriptPersistedByRunner:false,transcriptLogged:false});
function scopedBackup(config,backup){
 if(!backup?.routing||backup.accountSid!==config.accountSid||backup.ingressNumber!==config.ingressNumber||
  backup.agentId!==config.agentId||!valid(backup.numberSid,/^PN[0-9a-f]{32}$/i)||
  (config.numberSid&&config.numberSid!==backup.numberSid)||!studioBaseline(backup.routing,config.accountSid))
  hold("backup_scope_or_baseline");
}
async function readBinding(db,scope,config){
 assertLabScope(config,scope);
 const r=await db.query("select lifecycle_id,root_call_sid,direct_identity_id,conversation_id,stream_sid from public.clinic_missed_call_verified_direct_bindings where account_id=$1 and location_id=$2 and twilio_account_sid=$3 and ingress_number=$4 and agent_id=$5 and caller=$6",
  [scope.accountId,scope.locationId,scope.twilioAccountSid,scope.ingressNumber,scope.agentId,scope.callerNumber]);
 if(r.rows.length!==1)hold("verified_binding_required");
 const b=r.rows[0],i={accountId:scope.accountId,locationId:scope.locationId,twilioAccountSid:scope.twilioAccountSid,
  callSid:b.root_call_sid,conversationId:b.conversation_id,directIdentityId:b.direct_identity_id,streamSid:b.stream_sid,
  caller:scope.callerNumber,agentId:scope.agentId,aiNumber:scope.ingressNumber,aiCallSid:null,connectionMode:"direct"};
 if(!valid(b.lifecycle_id,UUID)||!valid(i.callSid,/^CA[0-9a-f]{32}$/)||!directBindingParams(i)||!await directBindingCurrent(db,i))
  hold("verified_binding_required");
 return Object.freeze(i);
}
async function routingRestored(config,backup,fetchImpl){
 const n=await getNumber(config,fetchImpl,backup.numberSid);
 if(n.capabilities?.voice!==true||!same(routing(n),backup.routing))hold("original_routing_not_verified");
}
function transcriptInput(data,i,{completeConfirmed=false}={}){
 const p=extractElevenLabsTwilioIdentity(data);
 if(!p||p.callSid!==i.callSid||p.streamSid!==i.streamSid||p.conversationId!==i.conversationId||
  p.agentId!==i.agentId||p.caller!==i.caller||p.calledNumber!==i.aiNumber)hold("provider_binding_mismatch");
 if(data.status!=="done"||!Array.isArray(data.transcript)||!data.transcript.length||data.transcript.length>120)
  hold("completed_transcript_required");
 // No summaries, tool results or silent turn dropping. Reject anything this
 // simple spoken-history adapter cannot represent faithfully.
 let interrupted=false,last=-1;
 const turns=data.transcript.map(t=>{
  if(!t||!["user","agent"].includes(t.role)||typeof t.message!=="string"||!t.message.trim()||
   (t.agent_id!=null&&t.agent_id!==i.agentId)||
   ["tool_calls","tool_results","contextual_update","contextual_updates","tool_call","tool_result"].some(k=>
    t[k]!=null&&(!Array.isArray(t[k])||t[k].length>0)))hold("unsupported_transcript_turn");
  if(t.time_in_call_secs!=null){
   if(!Number.isFinite(t.time_in_call_secs)||t.time_in_call_secs<0||t.time_in_call_secs<last)hold("transcript_order_invalid");
   last=t.time_in_call_secs;
  }
  if(t.interrupted!=null&&typeof t.interrupted!=="boolean")hold("unsupported_transcript_turn");
  if(t.interrupted===true)interrupted=true;
  return Object.freeze({role:t.role,message:t.message});
 });
 for(const role of ["user","agent"]){
  const count=data[role+"_message_count"];
  if(count!=null&&(!Number.isSafeInteger(count)||count!==turns.filter(t=>t.role===role).length))hold("transcript_count_mismatch");
 }
 // Provider done is processing state, not proof of a complete conversation.
 // Explicit human attestation is required; interrupted agent text could be
 // generated but not heard, so keep such history partial for safety only.
 const input=Object.freeze({channel:"voice",complete:completeConfirmed===true&&!interrupted,turns:Object.freeze(turns)});
 const normalized=normalizeConversation(input);
 if(!normalized)hold("invalid_or_oversized_transcript");
 if(input.complete)buildSpanCatalog(normalized); // fail before authorization/budget
 return input;
}
const blank=status=>({status,httpStatus:null,model:null,usage:null});
async function reviewSnapshot(input,options={}){return reviewProjectedSnapshot(input,options);}
async function reviewProjectedSnapshot(input,{apiKey,syntheticConfirmed=false,fetchImpl=globalThis.fetch}={},projection=null){
 const normalized=normalizeConversation(input);
 if(syntheticConfirmed!==true||!normalized||input.channel!=="voice"||typeof apiKey!=="string"||!/^sk-[^\s]+$/.test(apiKey))hold("review_credentials_or_input");
 const maximumRequests=input.complete?4:1,provider=Object.fromEntries(SCOPES.map(s=>[s,blank(!input.complete&&s!=="urgency"?"not_required_trusted_incomplete":"not_attempted")]));
 let actualRequests=0,halted=false;
 async function boundedFetch(url,options){
  if(halted||actualRequests>=maximumRequests||url!=="https://api.openai.com/v1/chat/completions"||options.method!=="POST")
   hold("budget_or_transport");
  actualRequests++;return fetchImpl(url,options);
 }
 const options={apiKey,enabled:true,fetchImpl:boundedFetch};
 const observe=scope=>meta=>{provider[scope]=meta;if(meta.status!=="completed")halted=true;};
 const urgency=createOpenAIOutcomeClassifier({...options,scope:"urgency",maxRequests:1,observe:observe("urgency")});
 const baseline=createOpenAIOutcomeClassifier({...options,scope:"grounded_intent",model:BENCHMARK_MODEL,maxRequests:1,observe:observe("baselineIntent")});
 const candidate=scope=>input.complete?createVoiceShadowCandidateClassifier({...options,syntheticConfirmed:true,input,scope,observe:observe(scope)}):null;
 const masked=projection?.withheld.length>0;
 const rejectedScopes=[];
 const catalog=masked&&input.complete?buildSpanCatalog(normalized):null;
 const guard=(scope,adapter)=>async args=>{
  if(halted||!adapter||!same(args.conversation,normalized))hold("snapshot_or_halt");
  const raw=await adapter.classify(masked?{...args,system:args.system+interruptionInstruction(projection)}:args);
  if(masked&&citesWithheld(raw,projection,catalog)){
   rejectedScopes.push(scope);
   hold("withheld_speech_not_evidence");
  }
  return raw;
 };
 const review=await createEvidenceSpanReview({classifyUrgency:guard("urgency",urgency),classifyBaselineIntent:guard("baselineIntent",baseline),
  classifyLifecycle:guard("lifecycle",candidate("lifecycle")),classifyContact:guard("contact",candidate("contact")),timeoutMs:15000})(input);
 const {integrated:i}=review;
 // Never turn a projected patient history into a complete delivery history
 // for the decision planner. Safety keeps priority, even on partial history.
 const safe=masked?{...i.safetyReview,coverage:"partial_history"}:i.safetyReview;
 const decisionInput=masked?{...review,integrated:{...i,safetyReview:safe}}:review;
 // Only synthetic policy comparisons. No invented ready booking context,
 // clinic configuration or permissions; no transcript/evidence quotes.
 const previews=["answer_only","staff_confirmed","auto_booking"].map(bookingMode=>({
  syntheticPolicy:{bookingMode,selfRescheduling:false},
  decision:planConversationalDecision(decisionInput,{bookingMode,selfRescheduling:false},[])
 }));
 return {...base(!!projection),evidenceSpanVersion:EVIDENCE_SPAN_VERSION,completeHistory:projection?projection.completeHistory:input.complete,turnCount:input.turns.length,
  ...(projection?{patientHistoryComplete:projection.patientHistoryComplete,reviewInputComplete:input.complete,
   assistantDelivery:masked?"unverified_interrupted":"no_reported_assistant_interruption",
   withheldAssistantTurns:projection.withheld.length,interruptedPatientTurns:projection.patientInterruptions.length,
   provisionalObservations:masked&&input.complete,withheldEvidenceRejectedScopes:[...rejectedScopes].sort()}:{}),
  maximumRequests,actualRequests,halted,provider,
  semantic:{status:masked?"hold":review.status,issues:masked?[...review.issues,"assistant_delivery_unverified"]:review.issues,safety:safe,
   ...(masked?{observationStatus:review.status}:{}),
   baselineStatus:i.baseline.status,baselineDisagreements:i.baselineDisagreements,
   lifecycleStatus:i.lifecycle.status,contactStatus:i.contact.status,
   requests:review.requests,links:review.links,telephoneCallback:i.contact.summary?.telephoneCallback??null,
   references:review.referenceDiagnostics},
  previews,accuracyMeasured:false};
}
function privateDir(name,home=os.homedir()){
 if(!valid(name,LAB))hold("prepared_lab_name_required");
 const real=fs.realpathSync(home),root=path.join(real,".eden-voice-lab"),dir=path.join(root,name);
 for(const p of [root,dir]){
  const s=fs.lstatSync(p);
  if(!s.isDirectory()||s.isSymbolicLink()||(s.mode&0o077)||fs.existsSync(path.join(p,".git"))||
   (typeof process.getuid==="function"&&s.uid!==process.getuid()))hold("private_lab_required");
 }
 const lock=fs.lstatSync(path.join(dir,"active.lock"));
 if(!lock.isFile()||lock.isSymbolicLink()||lock.nlink!==1||(lock.mode&0o077)||
  (typeof process.getuid==="function"&&lock.uid!==process.getuid()))hold("lab_lock_required");
 return dir;
}
// Durable one-shot marker. Never auto-delete on failure or retry. Contains
// no transcript, identifiers, key, provider body, or decision.
function budgetFile(name,home){return path.join(privateDir(name,home),"eci-shadow-attempt-v1.json");}
function unused(name,home){
 const file=budgetFile(name,home);
 try{fs.lstatSync(file);return false;}catch(e){if(e.code==="ENOENT")return true;throw e;}
}
function claim(name,home){
 const fd=fs.openSync(budgetFile(name,home),"wx",0o600);
 try{fs.writeFileSync(fd,JSON.stringify({version:VERSION,claimed:true})+"\n");fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
 // File contents and directory entry must be durable before provider POST.
 const dd=fs.openSync(privateDir(name,home),"r");try{fs.fsyncSync(dd);}finally{fs.closeSync(dd);}
}
async function execute(mode,options){return executeVariant(mode,options,false);}
async function executeInterruption(mode,options){return executeVariant(mode,options,true);}
async function executeVariant(mode,{config,backup,lab,name,home,apiKey,enabled=false,confirm=async()=>null,fetchImpl=globalThis.fetch}={},interruptionAware){
 if(!["plan","review"].includes(mode)||!lab?.db||!lab.scope||!valid(name,LAB))hold("invalid_shadow_command");
 scopedBackup(config,backup);
 const binding=await readBinding(lab.db,lab.scope,config);
 if(!unused(name,home))hold("shadow_budget_already_claimed");
 if(mode==="plan")return {...base(interruptionAware),mode:"offline-plan",correlationVerified:true,backupScopeVerified:true,routingRestoredVerified:false,
  maximumRequests:4,actualRequests:0,providerReads:0,liveReviewAuthorized:false};
 if(enabled!==true||typeof apiKey!=="string"||!/^sk-[^\s]+$/.test(apiKey))hold("explicit_shadow_enable_required");
 await routingRestored(config,backup,fetchImpl);
 // Consent is required before even retrieving the transcript. Operator must
 // have checked it in ElevenLabs; only fictional dialogue and no personal data.
 const choice=await confirm();
 if(!["REVIEW COMPLETE SYNTHETIC","REVIEW PARTIAL SYNTHETIC"].includes(choice))return {...base(interruptionAware),cancelled:true,actualRequests:0};
 const data=await getResource("conversations",binding.conversationId,{key:config.apiKey,fetchImpl});
 const attestation={completeConfirmed:choice==="REVIEW COMPLETE SYNTHETIC"};
 const input=transcriptInput(data,binding,attestation);
 const projection=interruptionAware?projectInterruptions(input,data,attestation):null;
 if(!await directBindingCurrent(lab.db,binding))hold("binding_changed");
 await routingRestored(config,backup,fetchImpl);
 if(!await directBindingCurrent(lab.db,binding))hold("binding_changed");
 claim(name,home);
 const result=await reviewProjectedSnapshot(projection?.input??input,{apiKey,syntheticConfirmed:true,fetchImpl},projection);
 // Discard the model report if a later check cannot confirm the same binding.
 if(!await directBindingCurrent(lab.db,binding))hold("binding_changed_after_review");
 return {...result,correlationVerified:true,routingRestoredVerified:true,providerReads:{twilio:2,elevenlabs:1}};
}
async function main(args=process.argv.slice(2),interruptionAware=false){
 const enableKey=interruptionAware?"EDEN_DIRECT_ECI_INTERRUPTION_SHADOW_ENABLED":"EDEN_DIRECT_ECI_SHADOW_ENABLED";
 const [flag,name,backupName]=args;
 if(args.length!==3||!["--plan","--live-synthetic"].includes(flag)||!valid(name,LAB)||!backupName)hold("expected_lab_and_backup");
 const mode=flag==="--plan"?"plan":"review";
 if(mode==="review"&&(!process.stdin.isTTY||process.env[enableKey]!=="true"))hold("interactive_shadow_opt_in_required");
 const {configFromEnv}=require("./direct-durable-test-server.cjs");
 const config={...configFromEnv(),numberSid:process.env.TWILIO_TEST_NUMBER_SID||undefined};
 const backup=loadBackup(backupName);
 const {openLab}=require("./direct-durable-lab.cjs");
 const lab=await openLab(name,config);let rl;
 try{
  const result=await executeVariant(mode,{config,backup,lab,name,apiKey:process.env.OPENAI_API_KEY,
   enabled:process.env[enableKey]==="true",
   confirm:async()=>{
    rl=createInterface({input:process.stdin,output:process.stdout,terminal:true});
    return rl.question(interruptionAware?
     "Review the dedicated fictional call privately in ElevenLabs; no personal/real patient data. Only if all patient speech is represented, type REVIEW COMPLETE SYNTHETIC; otherwise type REVIEW PARTIAL SYNTHETIC. Interrupted assistant speech will be withheld. Authorizes up to four OpenAI requests: ":
     "Confirm the dedicated synthetic call; no personal/real patient data. Review the transcript in ElevenLabs first. Type REVIEW COMPLETE SYNTHETIC or REVIEW PARTIAL SYNTHETIC to authorize up to four OpenAI requests: ");
   }},interruptionAware);
  console.log(JSON.stringify(result,null,2));
  if(result.halted||result.cancelled)process.exitCode=1;
 }finally{rl?.close();await lab.close();}
}
if(require.main===module){
 process.umask(0o077);
 main().catch(()=>{console.error("Shadow review held. Check private lab, restored routing, synthetic transcript, credentials and one-shot budget. Do not clear the marker or retry an uncertain review.");process.exitCode=1;});
}
module.exports={execute,executeInterruption,main,transcriptInput,readBinding,reviewSnapshot,claim,unused};
