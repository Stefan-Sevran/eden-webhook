"use strict";
const {E164,AGENT_ID}=require("./voice-routing");
const matches=(v,re)=>typeof v==="string"&&re.test(v);
// Shape verified via conversation GET. Webhook shape and leg semantics
// still require live verification. This function does not authenticate data.
function extractElevenLabsTwilioIdentity(data){
 const p=data?.metadata?.phone_call;
 if(!p||typeof p!=="object"||Array.isArray(p)||p.type!=="twilio"||p.direction!=="inbound"||
 !matches(p.call_sid,/^CA[0-9a-f]{32}$/)||
 !matches(p.stream_sid,/^MZ[0-9a-f]{32}$/)||
 !matches(p.agent_number,E164)||!matches(p.external_number,E164)||
 !matches(data.agent_id,AGENT_ID)||!matches(data.conversation_id,/^conv_[a-zA-Z0-9_-]{8,115}$/))return null;
 const v=data.conversation_initiation_client_data?.dynamic_variables;
 if(v&&((Object.hasOwn(v,"system__called_number")&&v.system__called_number!==p.agent_number)||
 (Object.hasOwn(v,"system__caller_id")&&v.system__caller_id!==p.external_number)))return null;
 return {callSid:p.call_sid,streamSid:p.stream_sid,agentId:data.agent_id,conversationId:data.conversation_id,caller:p.external_number,calledNumber:p.agent_number};
}
function extractVerifiedProviderSid(data){
 return extractElevenLabsTwilioIdentity(data)?.callSid??null;
}
module.exports={extractElevenLabsTwilioIdentity,extractVerifiedProviderSid};
