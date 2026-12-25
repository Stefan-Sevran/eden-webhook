"use strict";
const {E164,AGENT_ID,voiceIdentity}=require("./voice-routing");
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Explicit server-side configuration; never populate from webhook clinic IDs.
function createVoiceLifecycleDispatch({routes=[],lifecycle,extractVerifiedProviderSid,observeFacts}){
 const ingress=new Map(),agents=new Map();
 for(const r of routes){
 if(!r||![r.accountId,r.locationId].every(v=>typeof v==="string"&&uuid.test(v))||
 ![r.ingressNumber,r.aiNumber].every(v=>typeof v==="string"&&E164.test(v))||
 typeof r.agentId!=="string"||!AGENT_ID.test(r.agentId))throw Error("Invalid lifecycle route");
 const key=r.agentId+"|"+r.aiNumber;
 if(ingress.has(r.ingressNumber)||agents.has(key))throw Error("Ambiguous lifecycle route");
 const route=Object.freeze({...r});ingress.set(r.ingressNumber,route);agents.set(key,route);
 }
 async function twilioEvent(event){
 const route=ingress.get(event?.body?.To);
 if(!route||route.aiNumber!==event.aiNumber)return {status:"hold"};
 if(event.path==="/voice/inbound")return lifecycle.inbound(event.body,route);
 if(event.path==="/voice/staff-result")return observeFacts?observeFacts(event,route):{status:"ignored"};
 if(event.path==="/voice/ai-result"){
 const result=await lifecycle.aiResult(event.body,route);
 if(observeFacts)await observeFacts(event,route);
 return result;
 }
 return {status:"hold"};
 }
 async function elevenEvent(data,verifiedRoute){
 const identity=voiceIdentity(data);
 if(!identity||!verifiedRoute)return {status:"hold"};
 const route=agents.get(identity.agentId+"|"+identity.calledNumber);
 if(!route||route.accountId!==verifiedRoute.account_id||route.locationId!==verifiedRoute.location?.id)return {status:"hold"};
 // No guessed provider field: enable only after verifying real payload semantics.
 if(typeof extractVerifiedProviderSid!=="function")return {status:"hold",reason:"provider_identity_unverified"};
 const sid=extractVerifiedProviderSid(data);
 return lifecycle.conversation(data,sid,route);
 }
 return {twilioEvent,elevenEvent};
}
module.exports={createVoiceLifecycleDispatch};
