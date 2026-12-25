"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {extractElevenLabsTwilioIdentity:extract,extractVerifiedProviderSid:sid}=require("../missed-call-elevenlabs-identity");
const fixture=()=>({agent_id:"agent_fixture123",conversation_id:"conv_fixture123",metadata:{phone_call:{type:"twilio",direction:"inbound",call_sid:"CA"+"a".repeat(32),stream_sid:"MZ"+"b".repeat(32),agent_number:"+16625550101",external_number:"+66800000000",call_result:"answered"}}});
test("verified API shape yields exact identifiers",()=>{const d=fixture();assert.deepEqual(extract(d),{callSid:d.metadata.phone_call.call_sid,streamSid:d.metadata.phone_call.stream_sid,agentId:d.agent_id,conversationId:d.conversation_id,caller:"+66800000000",calledNumber:"+16625550101"});assert.equal(sid(d),d.metadata.phone_call.call_sid);});
for(const [name,mutate] of [
 ["missing metadata",d=>delete d.metadata],
 ["non Twilio",d=>d.metadata.phone_call.type="sip"],
 ["outbound",d=>d.metadata.phone_call.direction="outbound"],
 ["missing call SID",d=>delete d.metadata.phone_call.call_sid],
 ["invalid SID",d=>d.metadata.phone_call.call_sid="CA123"],
 ["wrong SID type",d=>d.metadata.phone_call.call_sid=["CA"+"a".repeat(32)]],
 ["missing stream SID",d=>delete d.metadata.phone_call.stream_sid],
 ["invalid caller",d=>d.metadata.phone_call.external_number="anonymous"],
 ["invalid destination",d=>d.metadata.phone_call.agent_number="123"],
 ["invalid agent",d=>d.agent_id=null],
 ["invalid conversation",d=>d.conversation_id="unknown"],
 ["conflicting caller",d=>d.conversation_initiation_client_data={dynamic_variables:{system__caller_id:"+66800000001"}}],
 ["conflicting destination",d=>d.conversation_initiation_client_data={dynamic_variables:{system__called_number:"+16625550102"}}],
 ["no fallback to client supplied SID",d=>{delete d.metadata.phone_call.call_sid;d.conversation_initiation_client_data={dynamic_variables:{system__call_sid:"CA"+"a".repeat(32)}};}]
])test(name,()=>{const d=fixture();mutate(d);assert.equal(extract(d),null);assert.equal(sid(d),null);});
test("matching client numbers do not prevent extraction",()=>{const d=fixture();d.conversation_initiation_client_data={dynamic_variables:{system__caller_id:"+66800000000",system__called_number:"+16625550101"}};assert.equal(sid(d),d.metadata.phone_call.call_sid);});
test("null input fails closed",()=>assert.equal(sid(null),null));
