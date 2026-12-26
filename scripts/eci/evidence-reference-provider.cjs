"use strict";
// Fixed request-specific synthetic registry. Keep the F8 transport untouched;
// this isolated adapter intentionally mirrors its bounded provider profile.
const {isDeepStrictEqual}=require("node:util");
const {BENCHMARK_MODEL}=require("../../eci/openai-outcome-classifier");
const {referenceSchema,buildCatalog}=require("../../eci/evidence-reference-review");
const {normalizeConversation}=require("../../eci/conversation-outcome-interpreter");
const {getBatch:originalBatch}=require("./conversational-decision-fixtures.cjs");
function getBatch(batch){return originalBatch(batch).filter(f=>f.id===(batch===1?"D101-003":"D101-007"));}
const ENDPOINT="https://api.openai.com/v1/chat/completions",MAX_RESPONSE=65536,MAX_CONTENT=32000;
const schemaFor=scope=>["lifecycle","contact"].includes(scope)?referenceSchema(scope):null;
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
function createReferenceCandidateClassifier({apiKey,enabled=false,batch,caseId,scope,fetchImpl=globalThis.fetch,observe=()=>{}}={}){
 const schema=schemaFor(scope),fixture=getBatch(batch).find(f=>f.id===caseId);
 if(enabled!==true||typeof apiKey!=="string"||!/^sk-[^\s]+$/.test(apiKey)||!schema||!fixture||
  !fixture.input.complete||typeof fetchImpl!=="function"||typeof observe!=="function")throw Error("Explicit fixed synthetic candidate required");
 const expected=normalizeConversation(fixture.input),catalog=buildCatalog(expected).input;let sent=0;
 async function classify({system,schema:actual,conversation,referenceInput,signal}={}){
  const meta={status:"not_sent",httpStatus:null,model:null,usage:null};
  const fail=status=>{meta.status=status;throw Error(status);};
  try{
   if(sent)return fail("budget_exhausted");
   if(typeof system!=="string"||!system.trim()||Buffer.byteLength(system,"utf8")>12000||
    !isDeepStrictEqual(actual,schema)||!isDeepStrictEqual(conversation,expected)||!isDeepStrictEqual(referenceInput,catalog)||
    !(signal instanceof AbortSignal)||signal.aborted)return fail("invalid_input");
   const body=JSON.stringify({model:BENCHMARK_MODEL,store:false,reasoning_effort:"low",max_completion_tokens:4096,
    n:1,stream:false,response_format:{type:"json_schema",json_schema:{name:"eden_evidence_reference_"+scope,strict:true,schema}},
    messages:[{role:"system",content:system},{role:"user",content:JSON.stringify(catalog)}]});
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
module.exports={createReferenceCandidateClassifier,getBatch};
