"use strict";
const {prepareLab,openLab,reportLab}=require("./direct-durable-lab.cjs");
const {createDurableDirectTestServer}=require("./direct-durable-events.cjs");

function configFromEnv(env=process.env){
 return {enabled:env.EDEN_DIRECT_TEST_ENABLED==="true",durableEnabled:env.EDEN_DIRECT_DURABLE_LAB_ENABLED==="true",
   publicUrl:env.EDEN_DIRECT_PUBLIC_URL,accountSid:env.TWILIO_ACCOUNT_SID,authToken:env.TWILIO_AUTH_TOKEN,
   agentId:env.EDEN_DIRECT_AGENT_ID,callerNumber:env.EDEN_DIRECT_CALLER,ingressNumber:env.EDEN_DIRECT_INGRESS,
   apiKey:env.ELEVENLABS_API_KEY,elevenSecret:env.EDEN_DIRECT_WEBHOOK_SECRET};
}
async function main(args=process.argv.slice(2)){
 const config=configFromEnv(),[mode,name]=args;
 if(mode==="prepare"&&args.length===1)return console.log(JSON.stringify(await prepareLab(config),null,2));
 if(!["serve","report"].includes(mode)||args.length!==2)throw Error("Expected prepare, serve LAB_NAME, or report LAB_NAME");
 if(mode==="serve"&&(config.enabled!==true||config.durableEnabled!==true))throw Error("Explicit durable lab enable required");
 const lab=await openLab(name,config);
 if(mode==="report"){try{console.log(JSON.stringify(await reportLab(lab.db,lab.scope),null,2));}finally{await lab.close();}return;}
 let server;
 try{
   const port=Number(process.env.PORT||8789);
   if(!Number.isInteger(port)||port<1024||port>65535)throw Error("Invalid test port");
   server=createDurableDirectTestServer(config,lab);
   await new Promise((resolve,reject)=>{server.once("error",reject);server.listen(port,"127.0.0.1",resolve);});
 }catch(e){await lab.close();throw e;}
 console.log("Durable direct test server listening on loopback; one root per prepared lab");
 let stopping=false;
 const stop=async()=>{
   if(stopping)return;stopping=true;
   try{
     await new Promise((resolve,reject)=>server.close(e=>e?reject(e):resolve()));
     await lab.close();
     console.log("Durable lab closed; correlation remains in private local storage");
   }catch{console.error("Lab close not confirmed; keep private lock and investigate");process.exitCode=1;}
 };
 process.once("SIGINT",stop);process.once("SIGTERM",stop);
}
if(require.main===module){
 process.umask(0o077);
 main().catch(()=>{console.error("Durable lab held: check exact scope, private prepared storage, credentials and process lock");process.exitCode=1;});
}
module.exports={configFromEnv};
