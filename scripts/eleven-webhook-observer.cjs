"use strict";
const http=require("node:http");
const {createHash}=require("node:crypto");
const {hasValidElevenSignature}=require("../eleven-signature");
const {extractElevenLabsTwilioIdentity}=require("../missed-call-elevenlabs-identity");
function createObserver({secret,agentId,caller,calledNumber,emit=console.log}={}){
 if(!secret||!/^agent_[a-zA-Z0-9_-]{8,100}$/.test(agentId||"")||
 !/^\+[1-9][0-9]{7,14}$/.test(caller||"")||!/^\+[1-9][0-9]{7,14}$/.test(calledNumber||""))throw Error("Missing test observer configuration");
 const seen=new Map();
 return http.createServer((req,res)=>{
 const reply=status=>{res.writeHead(status,{"Cache-Control":"no-store"});res.end();};
 if(req.method!=="POST"||req.url!=="/eleven-observe")return reply(404);
 let size=0,chunks=[];
 req.on("error",()=>{});
 req.on("data",chunk=>{size+=chunk.length;if(size>2*1024*1024){chunks=[];reply(413);req.destroy();}else chunks.push(chunk);});
 req.on("end",()=>{
 if(size>2*1024*1024)return;
 const raw=Buffer.concat(chunks),header=req.headers["elevenlabs-signature"];
 if(typeof header!=="string"||!/^t=\d+,\s*v0=[a-f0-9]{64}$/i.test(header)||!hasValidElevenSignature(raw,header,secret))return reply(403);
 let event;try{event=JSON.parse(raw);}catch{return reply(400);}
 if(event?.type!=="post_call_transcription")return reply(200);
 const d=event.data,p=d?.metadata?.phone_call;
 if(d?.agent_id!==agentId||p?.external_number!==caller||p?.agent_number!==calledNumber)return reply(200);
 const identity=extractElevenLabsTwilioIdentity(d);
 const digest=createHash("sha256").update(raw).digest("hex");
 const key=typeof d.conversation_id==="string"?d.conversation_id:"";
 if(!/^conv_[a-zA-Z0-9_-]{8,115}$/.test(key))return reply(200);
 const prior=seen.get(key);
 if(!prior&&seen.size>=100)return reply(503);
 if(!prior)seen.set(key,digest);
 emit(JSON.stringify({signatureVerified:true,eventType:event.type,conversationId:key,agentId,
 metadataPath:"data.metadata.phone_call",phoneCallKeys:Object.keys(p).sort(),
 providerType:p.type==="twilio"?"twilio":"other",direction:p.direction==="inbound"?"inbound":"other",
 identityValid:!!identity,callSid:identity?.callSid??null,streamSid:identity?.streamSid??null,
 delivery:!prior?"first":prior===digest?"duplicate":"changed_payload"}));
 return reply(200);
 });
 });
}
if(require.main===module){
 const server=createObserver({secret:process.env.ELEVEN_OBSERVER_SECRET,agentId:process.env.ELEVEN_OBSERVER_AGENT_ID,caller:process.env.ELEVEN_OBSERVER_CALLER,calledNumber:process.env.ELEVEN_OBSERVER_CALLED});
 server.listen(Number(process.env.PORT||8787),"127.0.0.1",()=>console.log("Test observer listening on loopback"));
}
module.exports={createObserver};
