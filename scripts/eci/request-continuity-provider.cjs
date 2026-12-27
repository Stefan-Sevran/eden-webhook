"use strict";
// Fixed request-specific synthetic registry. Keep the F8 transport untouched;
// this isolated adapter intentionally mirrors its bounded provider profile.
const {isDeepStrictEqual}=require("node:util");
const {BENCHMARK_MODEL}=require("../../eci/openai-outcome-classifier");
const {spanSchema,buildSpanCatalog}=require("../../eci/evidence-span-review");
const {normalizeConversation}=require("../../eci/conversation-outcome-interpreter");
const {getBatch}=require("./request-continuity-fixtures.cjs");
const {continuitySchema}=require("../../eci/request-continuity-review");
const ENDPOINT="https://api.openai.com/v1/chat/completions",MAX_RESPONSE=65536,MAX_CONTENT=32000;
const schemaFor=scope=>["lifecycle","contact"].includes(scope)?spanSchema(scope):scope==="association"?continuitySchema():null;
const plain=v=>v!==null&&typeof v==="object"&&!Array.isArray(v)&&Object.getPrototypeOf(v)===Object.prototype;
const exact=(v,keys)=>plain(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const positive=v=>Number.isSafeInteger(v)&&v>0&&v<=48;
function safeAssociation(value,catalog){
 // Never forward arbitrary object fields or hidden data. The patient
 // catalog is byte-for-byte identical to the registered synthetic input.
 if(!exact(value,["patientTurns","requests","preferences","eligible"])||
  !isDeepStrictEqual(value.patientTurns,catalog.input.turns.filter(t=>t.role==="patient"))||
  !Array.isArray(value.requests)||!Array.isArray(value.preferences)||!Array.isArray(value.eligible)||
  value.requests.length>16||value.preferences.length>16||value.eligible.length<1||value.eligible.length>8)return false;
 function records(list,type){
  const seen=new Set();
  return list.every(a=>{
   if(!exact(a,["id","revision",type,"state","anchor","atTurn"])||!positive(a.id)||seen.has(a.id)||!positive(a.revision)||
    !Number.isSafeInteger(a.atTurn)||typeof a[type]!=="string"||!/^[a-z_]{1,40}$/.test(a[type])||
    typeof a.state!=="string"||!/^[a-z_]{1,40}$/.test(a.state)||!exact(a.anchor,["startId","endId"])||
    !Number.isSafeInteger(a.anchor.startId)||!Number.isSafeInteger(a.anchor.endId)||a.anchor.startId>a.anchor.endId)return false;
   const first=catalog.byId.get(a.anchor.startId),last=catalog.byId.get(a.anchor.endId);
   if(!first||!last||first.role!=="patient"||last.role!=="patient"||first.turn!==a.atTurn||last.turn!==a.atTurn)return false;
   seen.add(a.id);return true;
  });
 }
 if(!records(value.requests,"kind")||!records(value.preferences,"mode"))return false;
 const used=new Set();
 return value.eligible.every(e=>{
  if(!exact(e,["preferenceId","preferenceRevision","compatibleRequests"])||used.has(e.preferenceId)||
   !value.preferences.some(p=>p.id===e.preferenceId&&p.revision===e.preferenceRevision&&p.state==="requested")||
   !Array.isArray(e.compatibleRequests)||!e.compatibleRequests.length||e.compatibleRequests.length>16)return false;
  used.add(e.preferenceId);const targets=new Set();
  return e.compatibleRequests.every(t=>{
   if(!exact(t,["requestId","requestRevision"])||targets.has(t.requestId)||!value.requests.some(r=>r.id===t.requestId&&r.revision===t.requestRevision&&r.state==="pending"))return false;
   targets.add(t.requestId);return true;
  });
 });
}
const integer=v=>Number.isSafeInteger(v)&&v>=0;
function usage(u){
 if(!integer(u?.prompt_tokens)||!integer(u?.completion_tokens)||!integer(u?.total_tokens)||u.total_tokens!==u.prompt_tokens+u.completion_tokens)return null;
 return {inputTokens:u.prompt_tokens,outputTokens:u.completion_tokens,totalTokens:u.total_tokens,
   ...(integer(u.completion_tokens_details?.reasoning_tokens)&&u.completion_tokens_details.reasoning_tokens<=u.completion_tokens?
   {reasoningTokens:u.completion_tokens_details.reasoning_tokens}:{})};
}
async function readBounded(response){
 if(!response.body)throw Error("invalid_response");
 const reader=response.body.getReader(),chunks=[];let size=0;
 try{for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>MAX_RESPONSE)throw Error("invalid_response");chunks.push(Buffer.from(value));}
  return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks)));
 }finally{try{await reader.cancel();}catch{}reader.releaseLock();}
}
function createContinuityClassifier({apiKey,enabled=false,batch,caseId,scope,fetchImpl=globalThis.fetch,observe=()=>{}}={}){
 const schema=schemaFor(scope),fixture=getBatch(batch).find(f=>f.id===caseId);
 if(enabled!==true||typeof apiKey!=="string"||!/^sk-[^\s]+$/.test(apiKey)||!schema||!fixture||
  !fixture.input.complete||typeof fetchImpl!=="function"||typeof observe!=="function")throw Error("Explicit fixed synthetic candidate required");
 const expected=normalizeConversation(fixture.input),catalog=buildSpanCatalog(expected);let sent=0;
 async function classify({system,schema:actual,conversation,referenceInput,signal}={}){
  const meta={status:"not_sent",httpStatus:null,model:null,usage:null};
  const fail=status=>{meta.status=status;throw Error(status);};
  try{
   if(sent)return fail("budget_exhausted");
   if(typeof system!=="string"||!system.trim()||Buffer.byteLength(system,"utf8")>12000||
    !isDeepStrictEqual(actual,schema)||(scope==="association"?(conversation!==undefined||!safeAssociation(referenceInput,catalog)):
    (!isDeepStrictEqual(conversation,expected)||!isDeepStrictEqual(referenceInput,catalog.input)))||
    !(signal instanceof AbortSignal)||signal.aborted)return fail("invalid_input");
   if(Buffer.byteLength(JSON.stringify(referenceInput),"utf8")>150000)return fail("invalid_input");
   const body=JSON.stringify({model:BENCHMARK_MODEL,store:false,reasoning_effort:"low",max_completion_tokens:4096,
    n:1,stream:false,response_format:{type:"json_schema",json_schema:{name:"eden_continuity_"+scope,strict:true,schema}},
    messages:[{role:"system",content:system},{role:"user",content:JSON.stringify(referenceInput)}]});
   sent++;let response;
   try{response=await fetchImpl(ENDPOINT,{method:"POST",redirect:"error",signal:AbortSignal.any([signal,AbortSignal.timeout(14000)]),
    headers:{Authorization:"Bearer "+apiKey,"Content-Type":"application/json",Accept:"application/json"},body});}catch{return fail("transport_error");}
   meta.httpStatus=Number.isInteger(response.status)&&response.status>=100&&response.status<=599?response.status:null;
   if(response.status!==200){try{await response.body?.cancel();}catch{}return fail("provider_rejected");}
   let data;try{data=await readBounded(response);}catch{return fail("invalid_response");}
   if(signal.aborted)return fail("transport_error");
   meta.usage=usage(data?.usage);
   if(typeof data?.model!=="string"||!new RegExp("^"+BENCHMARK_MODEL.replaceAll(".","\\.")+"(?:-\\d{4}-\\d{2}-\\d{2})?$").test(data.model))
    return fail("invalid_response");
   meta.model=data.model;
   if(!Array.isArray(data.choices)||data.choices.length!==1)return fail("invalid_response");
   const ch=data.choices[0],m=ch?.message;
   if(m?.refusal!=null&&m.refusal!=="")return fail("refused");
   if(ch?.finish_reason!=="stop")return fail("incomplete_response");
   if(ch.index!==0||m?.role!=="assistant"||(m.tool_calls!=null&&(!Array.isArray(m.tool_calls)||m.tool_calls.length))||
    m.function_call!=null||typeof m.content!=="string"||!m.content.trim()||Buffer.byteLength(m.content,"utf8")>MAX_CONTENT)return fail("invalid_response");
   meta.status="completed";return m.content;
  }finally{try{observe(Object.freeze({...meta}));}catch{}}
 }
 return {classify,requestCount:()=>sent};
}
module.exports={createContinuityClassifier};
