"use strict";
// Uses the actual persistent PGlite lab. No provider or model requests.
const test=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {prepareLab,openLab}=require("../scripts/elevenlabs/direct-durable-lab.cjs");
const {createDirectIdentityStore}=require("../missed-call-direct-identity");
const {execute,readBinding,unused}=require("../scripts/elevenlabs/direct-eci-shadow.cjs");
const sid=(prefix,n)=>prefix+n.toString(16).padStart(32,"0");
test("real prepared database: the shadow plan requires canonical authenticated direct identity, persists across reopen and fails after sticky contradiction",async t=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),"eden-voice-shadow-db-"));
 t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
 const config={accountSid:sid("AC",1),numberSid:sid("PN",2),ingressNumber:"+12025550101",callerNumber:"+12025550102",agentId:"agent_shadowfixture",
  publicUrl:"https://voice-lab.clinicnet.live"};
 const studio="https://webhooks.twilio.com/v1/Accounts/"+config.accountSid+"/Flows/"+sid("FW",3);
 const backup={accountSid:config.accountSid,numberSid:config.numberSid,ingressNumber:config.ingressNumber,agentId:config.agentId,routing:{
  voice_url:studio,voice_fallback_url:studio,status_callback:studio,voice_method:"POST",voice_fallback_method:"POST",status_callback_method:"POST",
  voice_application_sid:null,trunk_sid:null,voice_receive_mode:"voice",voice_caller_id_lookup:false}};
 const {lab:name}=await prepareLab(config,{home});
 let lab=await openLab(name,config,{home});
 try{
  const make=()=>createDirectIdentityStore({db:lab.db,route:lab.scope,enabled:true});
  const options=()=>({config,backup,lab,name,home,fetchImpl:()=>{throw Error("offline only");}});
  await assert.rejects(execute("plan",options()),/verified_binding/);
  const body={AccountSid:config.accountSid,CallSid:sid("CA",4),From:config.callerNumber,To:config.ingressNumber,Direction:"inbound"};
  const c=await make().claimAuthenticatedInbound(body);assert.equal(c.status,"claimed");
  assert.equal((await make().completeRegistration(body,c.claimId,{status:"registered",callSid:body.CallSid,
   twiml:'<Response><Connect><Stream url="wss://api.elevenlabs.io/test"/></Connect></Response>'})).status,"registered");
  await assert.rejects(execute("plan",options()),/verified_binding/);
  const post={agent_id:config.agentId,conversation_id:"conv_shadowfixture",metadata:{phone_call:{type:"twilio",direction:"inbound",
   call_sid:body.CallSid,stream_sid:sid("MZ",5),agent_number:config.ingressNumber,external_number:config.callerNumber}}};
  assert.equal((await make().observeAuthenticatedPostCall(post)).status,"matched_observation");
  assert.equal((await execute("plan",options())).correlationVerified,true);
  await lab.close();lab=await openLab(name,config,{home});
  assert.equal((await readBinding(lab.db,lab.scope,config)).conversationId,post.conversation_id);
  assert.equal(unused(name,home),true);
  assert.equal((await execute("plan",options())).actualRequests,0);
  const wrong=structuredClone(post);wrong.metadata.phone_call.stream_sid=sid("MZ",6);
  assert.equal((await make().observeAuthenticatedPostCall(wrong)).reason,"conflicting_observation");
  await assert.rejects(execute("plan",options()),/verified_binding/);
 }finally{await lab.close();}
});
