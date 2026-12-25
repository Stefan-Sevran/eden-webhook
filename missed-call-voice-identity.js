"use strict";
const {E164,voiceIdentity}=require("./voice-routing");
const callSid=/^CA[0-9a-f]{32}$/i;
const accountSid=/^AC[0-9a-f]{32}$/i;
// Only call after authenticating Twilio ingress. The root SID is the
// inbound Twilio leg, not an inferred upstream carrier call identifier.
function inboundCallIdentity(body,expectedAccountSid){
 if(!accountSid.test(expectedAccountSid||"")||body?.AccountSid!==expectedAccountSid||
 typeof body.CallSid!=="string"||!callSid.test(body.CallSid)||
 typeof body.From!=="string"||!E164.test(body.From)||
 typeof body.To!=="string"||!E164.test(body.To))return null;
 return {accountSid:expectedAccountSid,rootCallSid:body.CallSid,caller:body.From,ingressNumber:body.To};
}
// Only call after authenticating the Twilio dial-result webhook.
function aiLegIdentity(body,root){
 const incoming=inboundCallIdentity(body,root?.accountSid);
 if(!incoming||incoming.rootCallSid!==root.rootCallSid||incoming.caller!==root.caller||
 incoming.ingressNumber!==root.ingressNumber||typeof body.DialCallSid!=="string"||
 !callSid.test(body.DialCallSid)||body.DialCallSid===root.rootCallSid)return null;
 return {...root,aiCallSid:body.DialCallSid};
}
// providerCallSid must be extracted from verified provider metadata,
// never from patient text, model output or a phone-number-only match.
// binding must be retrieved from trusted tenant-scoped storage.
function correlateVoiceConversation({data,providerCallSid,binding}={}){
 const identity=voiceIdentity(data);
 if(!identity||!binding||!callSid.test(binding.rootCallSid||"")||
 !callSid.test(binding.aiCallSid||"")||providerCallSid!==binding.aiCallSid||
 identity.agentId!==binding.agentId||identity.calledNumber!==binding.aiNumber||
 !identity.caller||identity.caller!==binding.caller||
 (binding.conversationId&&binding.conversationId!==identity.conversationId))return null;
 return {rootCallSid:binding.rootCallSid,aiCallSid:binding.aiCallSid,
 conversationId:identity.conversationId,caller:identity.caller};
}
module.exports={inboundCallIdentity,aiLegIdentity,correlateVoiceConversation};
