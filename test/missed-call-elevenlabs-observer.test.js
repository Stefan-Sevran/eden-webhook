"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {createHmac}=require("node:crypto");
const {createObserver}=require("../scripts/eleven-webhook-observer.cjs");
test("signed observation is isolated and scoped",async t=>{
 const secret="synthetic-secret",agentId="agent_fixture123",caller="+66800000000",calledNumber="+16625550101",logs=[];
 const server=createObserver({secret,agentId,caller,calledNumber,emit:x=>logs.push(JSON.parse(x))});
 await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
 try{
 const event={type:"post_call_transcription",data:{agent_id:agentId,conversation_id:"conv_fixture123",transcript:[{message:"PRIVATE FIXTURE"}],metadata:{phone_call:{type:"twilio",direction:"inbound",call_sid:"CA"+"a".repeat(32),stream_sid:"MZ"+"b".repeat(32),external_number:caller,agent_number:calledNumber}}}};
 async function send(e=event,{bad=false,old=false}={}){
 const body=JSON.stringify(e),ts=Math.floor(Date.now()/1000)-(old?3600:0);
 const sig=createHmac("sha256",secret).update(ts+"."+body).digest("hex");
 return (await fetch("http://127.0.0.1:"+server.address().port+"/eleven-observe",{method:"POST",headers:{"elevenlabs-signature":"t="+ts+",v0="+(bad?"0".repeat(64):sig)},body})).status;
 }
 await t.test("invalid signature",async()=>{assert.equal(await send(event,{bad:true}),403);assert.equal(logs.length,0);});
 await t.test("expired signature",async()=>{assert.equal(await send(event,{old:true}),403);assert.equal(logs.length,0);});
 await t.test("other agent ignored",async()=>{const e=structuredClone(event);e.data.agent_id="agent_other123";assert.equal(await send(e),200);assert.equal(logs.length,0);});
 await t.test("other caller ignored",async()=>{const e=structuredClone(event);e.data.metadata.phone_call.external_number="+66800000001";assert.equal(await send(e),200);assert.equal(logs.length,0);});
 await t.test("signed event logs only identity",async()=>{assert.equal(await send(),200);assert.equal(logs[0].identityValid,true);assert.equal(logs[0].delivery,"first");assert.ok(!JSON.stringify(logs).includes("PRIVATE FIXTURE"));assert.ok(!JSON.stringify(logs).includes(caller));});
 await t.test("duplicate recognized",async()=>{assert.equal(await send(),200);assert.equal(logs.at(-1).delivery,"duplicate");});
 await t.test("changed payload recognized",async()=>{const e=structuredClone(event);delete e.data.metadata.phone_call.stream_sid;assert.equal(await send(e),200);assert.equal(logs.at(-1).delivery,"changed_payload");assert.equal(logs.at(-1).identityValid,false);});
 }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});
