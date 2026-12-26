"use strict";
const { isDeepStrictEqual } = require("node:util");
const { outcomeSchema } = require("./conversation-outcome-interpreter");

const MODEL = "gpt-4o-mini"; // same baseline used by Messenger's semantic classifiers
const ENDPOINT = "https://api.openai.com/v1/chat/completions";
const MAX_COMPLETION_TOKENS = 1800;
const MAX_RESPONSE_BYTES = 65536;
const BENCHMARK_MODEL = "gpt-6.1-terra";
const MODEL_PROFILES = Object.freeze({
  [MODEL]: Object.freeze({responseModel:/^gpt-4o-mini(?:-\d{4}-\d{2}-\d{2})?$/, maxCompletionTokens:MAX_COMPLETION_TOKENS, temperature:0}),
  [BENCHMARK_MODEL]: Object.freeze({responseModel:/^gpt-6\.1-terra(?:-\d{4}-\d{2}-\d{2})?$/, maxCompletionTokens:4096, reasoningEffort:"low"})
});
function modelProfile(model,scope) {
  if(typeof model!=="string" || !Object.hasOwn(MODEL_PROFILES,model) ||
      (model!==MODEL && scope!=="grounded_intent")) throw Error("Unsupported synthetic model or scope");
  return MODEL_PROFILES[model];
}
const integer = v => Number.isSafeInteger(v) && v >= 0;
async function boundedJson(response) {
  if (!response.body) throw Error("invalid_response");
  const reader = response.body.getReader(), chunks = [];
  let bytes = 0;
  try {
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw Error("invalid_response");
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks)));
  } finally { try { await reader.cancel(); } catch {} reader.releaseLock(); }
}
function readUsage(data) {
  const u = data?.usage;
  if (!integer(u?.prompt_tokens) || !integer(u?.completion_tokens) || !integer(u?.total_tokens) ||
      u.total_tokens !== u.prompt_tokens + u.completion_tokens) return null;
  return { inputTokens:u.prompt_tokens, outputTokens:u.completion_tokens, totalTokens:u.total_tokens };
}
function safeConversation(c) {
  if (!c || typeof c.complete !== "boolean" || !Array.isArray(c.turns) || !c.turns.length || c.turns.length > 120)
    throw Error("invalid_input");
  let bytes=0;
  const turns = c.turns.map((t,i) => {
    if (!t || t.turn !== i+1 || !["patient","assistant"].includes(t.role) || typeof t.text !== "string" || !t.text.trim())
      throw Error("invalid_input");
    const size=Buffer.byteLength(t.text,"utf8");bytes+=size;
    if(size>6000||bytes>32000)throw Error("invalid_input");
    return {turn:t.turn,role:t.role,text:t.text};
  });
  if (!turns.some(t=>t.role==="patient")) throw Error("invalid_input");
  return {complete:c.complete,turns};
}

// Explicit opt-in, one request per classification, no automatic retry.
// The only live caller in this milestone is the fixed synthetic evaluation
// runner. Do not connect this to real patient transcripts in this phase.
function createOpenAIOutcomeClassifier({apiKey, enabled=false, maxRequests=6, scope="combined", model=MODEL, fetchImpl=globalThis.fetch, observe=()=>{}}={}) {
  if (enabled !== true || typeof apiKey !== "string" || !/^sk-[^\s]+$/.test(apiKey) ||
      !Number.isInteger(maxRequests) || maxRequests<1 || maxRequests>6 ||
      !["combined","intent","urgency","grounded_intent"].includes(scope) || typeof fetchImpl!=="function" || typeof observe!=="function") throw Error("Explicit synthetic model access required");
  const profile=modelProfile(model,scope);
  let sent=0;
  async function classify({system,schema,conversation,signal}={}) {
    let meta={status:"not_sent",httpStatus:null,model:null,usage:null};
    const fail=status=>{meta.status=status;throw Error(status);};
    try {
      if (sent>=maxRequests) return fail("budget_exhausted");
      if (typeof system!=="string" || !system.trim() || Buffer.byteLength(system,"utf8")>12000 ||
          !isDeepStrictEqual(schema,outcomeSchema(scope)) || !(signal instanceof AbortSignal) || signal.aborted)
        return fail("invalid_input");
      let safe;
      try {safe=safeConversation(conversation);} catch {return fail("invalid_input");}
      const body=JSON.stringify({model,store:false,...(profile.reasoningEffort?{reasoning_effort:profile.reasoningEffort}:{temperature:profile.temperature}),max_completion_tokens:profile.maxCompletionTokens,
        n:1,stream:false,response_format:{type:"json_schema",json_schema:{name:scope==="combined"?"eden_semantic_outcome":"eden_semantic_"+scope,strict:true,schema:outcomeSchema(scope)}},
        messages:[{role:"system",content:system},{role:"user",content:JSON.stringify(safe)}]});
      sent++;
      let response;
      try {
        response=await fetchImpl(ENDPOINT,{method:"POST",redirect:"error",signal:AbortSignal.any([signal,AbortSignal.timeout(14000)]),
          headers:{Authorization:"Bearer "+apiKey,"Content-Type":"application/json",Accept:"application/json"},body});
      } catch { return fail("transport_error"); }
      meta.httpStatus=Number.isInteger(response.status)&&response.status>=100&&response.status<=599?response.status:null;
      if (response.status!==200) {try{await response.body?.cancel();}catch{}return fail("provider_rejected");}
      let data;
      try {data=await boundedJson(response);} catch {return fail("invalid_response");}
      if(signal.aborted)return fail("transport_error");
      meta.usage=readUsage(data);
      if (typeof data?.model !== "string" || !profile.responseModel.test(data.model)) return fail("invalid_response");
      meta.model=data.model;
      if(profile.reasoningEffort && meta.usage) {
        const reasoning=data.usage.completion_tokens_details?.reasoning_tokens;
        if(integer(reasoning)&&reasoning<=meta.usage.outputTokens)meta.usage.reasoningTokens=reasoning;
      }
      if(!Array.isArray(data.choices)||data.choices.length!==1)return fail("invalid_response");
      const choice=data.choices[0], message=choice?.message;
      if(message?.refusal!=null && message.refusal!=="")return fail("refused");
      if(choice?.finish_reason!=="stop")return fail("incomplete_response");
      if(choice.index!==0 || message?.role!=="assistant" || (message.tool_calls!=null && (!Array.isArray(message.tool_calls)||message.tool_calls.length!==0)) || message.function_call!=null ||
          typeof message.content!=="string" || !message.content.trim() || Buffer.byteLength(message.content,"utf8")>16000)
        return fail("invalid_response");
      meta.status="completed";
      return message.content;
    } finally { try{observe(Object.freeze({...meta}));}catch{} }
  }
  return {classify,requestCount:()=>sent};
}
module.exports={MODEL,BENCHMARK_MODEL,MAX_COMPLETION_TOKENS,modelProfile,createOpenAIOutcomeClassifier};
