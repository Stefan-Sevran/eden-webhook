"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {once}=require("node:events"),{createHmac}=require("node:crypto");
const {PGlite}=require("@electric-sql/pglite");
const twilio=require("twilio");
const {prepareLab,openLab,initializeLabDatabase,readLabScope,reportLab}=require("../scripts/elevenlabs/direct-durable-lab.cjs");
const {createDurableDirectTestServer}=require("../scripts/elevenlabs/direct-durable-events.cjs");
const config={enabled:true,durableEnabled:true,publicUrl:"https://voice-lab.clinicnet.live",accountSid:"AC"+"a".repeat(32),
 ingressNumber:"+12025550101",callerNumber:"+12025550102",agentId:"agent_testagent00001",
 apiKey:"fixture_api_key",authToken:"fixture_twilio_token",elevenSecret:"fixture_eleven_secret"};
const sid=(prefix,n)=>prefix+n.toString(16).padStart(32,"0");
const form=(n=1,patch={})=>({AccountSid:config.accountSid,CallSid:sid("CA",n),Direction:"inbound",From:config.callerNumber,To:config.ingressNumber,...patch});
const payload=(n=1,phonePatch={},dataPatch={})=>({agent_id:config.agentId,conversation_id:"conv_fixture000"+n,
 transcript:[{message:"PRIVATE_FIXTURE_TRANSCRIPT"}],metadata:{phone_call:{type:"twilio",direction:"inbound",agent_number:config.ingressNumber,
 external_number:config.callerNumber,call_sid:sid("CA",n),stream_sid:sid("MZ",n),...phonePatch}},...dataPatch});
const xml='<Response><Connect><Stream url="wss://api.elevenlabs.io/stream"><Parameter name="session" value="PRIVATE_FIXTURE_SESSION"/></Stream></Connect></Response>';
const signTwilio=(params,url=config.publicUrl+"/direct-test-inbound")=>twilio.getExpectedTwilioSignature(config.authToken,url,params);
const signEleven=(raw,t=Math.floor(Date.now()/1000))=>"t="+t+",v0="+createHmac("sha256",config.elevenSecret).update(String(t)+".").update(raw).digest("hex");
async function start(db,scope,fetchImpl){
 const logs=[];
 const server=createDurableDirectTestServer(config,{db,scope,fetchImpl,emit:e=>logs.push(e)});
 server.listen(0,"127.0.0.1");await once(server,"listening");
 const base="http://127.0.0.1:"+server.address().port;
 return {logs,close:()=>new Promise((resolve,reject)=>server.close(e=>e?reject(e):resolve())),
   inbound:(params=form(),{signature=signTwilio(params),body=new URLSearchParams(params).toString(),headers={}}={})=>
     fetch(base+"/direct-test-inbound",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded","X-Twilio-Signature":signature,...headers},body}),
   post:(data=payload(),{raw=JSON.stringify({type:"post_call_transcription",data}),signature=signEleven(raw)}={})=>
     fetch(base+"/direct-test-post-call",{method:"POST",headers:{"Content-Type":"application/json","ElevenLabs-Signature":signature},body:raw})};
}
async function localFixture(){
 const db=new PGlite();
 try{await initializeLabDatabase(db,config);await db.exec("set role service_role");return {db,scope:await readLabScope(db,config)};}
 catch(e){await db.close();throw e;}
}
const checkNoSecrets=logs=>{
 const s=JSON.stringify(logs);
 for(const v of [config.ingressNumber,config.callerNumber,config.apiKey,config.authToken,config.elevenSecret,"PRIVATE_FIXTURE_SESSION","PRIVATE_FIXTURE_TRANSCRIPT"])
   assert.ok(!s.includes(v));
};

test("durable HTTP lab: exact signed events, one root, restart and shared evidence",async t=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),"eden-durable-http-"));
 let lab,server,calls=0;
 try{
   const prepared=await prepareLab(config,{home});
   assert.equal(prepared.liveTestAuthorized,false);
   const name=prepared.lab;
   await t.test("private prepared run, strict scope and exclusive database ownership",async()=>{
     await assert.rejects(openLab("../other",config,{home}));
     await assert.rejects(openLab(name,{...config,callerNumber:"+12025550103"},{home}),/scope/);
     lab=await openLab(name,config,{home});
     await assert.rejects(openLab(name,config,{home}),e=>e.code==="EEXIST");
     assert.equal((await reportLab(lab.db,lab.scope)).attemptCount,0);
     assert.throws(()=>createDurableDirectTestServer({...config,durableEnabled:false},lab),/enable/);
   });
   let providerRelease,providerStarted,providerAssertionError;
   const started=new Promise(r=>{providerStarted=r;});
   const release=new Promise(r=>{providerRelease=r;});
   server=await start(lab.db,lab.scope,async(url,options)=>{
     calls++;
     providerStarted();
     try{
     assert.equal(url,"https://api.elevenlabs.io/v1/convai/twilio/register-call");
     assert.deepEqual(JSON.parse(options.body),{agent_id:config.agentId,from_number:config.callerNumber,to_number:config.ingressNumber,direction:"inbound"});
     const {rows}=await lab.db.query("select registration_state from public.clinic_missed_call_direct_identity");
     assert.deepEqual(rows,[{registration_state:"claimed"}]); // DB before provider POST
     }catch(e){providerAssertionError=e;throw e;}
     await release;return Response.json(xml);
   });
   await t.test("real Twilio SDK rejects unsigned, altered, wrong URL and scope without a database claim",async()=>{
     assert.equal((await server.inbound(form(),{signature:""})).status,403);
     assert.equal((await server.inbound(form(1,{From:"+12025550103"}),{signature:signTwilio(form())})).status,403);
     assert.equal((await server.inbound(form(),{signature:signTwilio(form(),"https://wrong.example/direct-test-inbound"),headers:{"X-Forwarded-Host":"wrong.example"}})).status,403);
     assert.equal((await server.inbound(form(1,{AccountSid:sid("AC",3)}))).status,403);
     assert.equal((await server.inbound(form(1,{To:"+12025550103"}))).status,403);
     for(const patch of [{From:"+12025550103"},{Direction:"outbound-dial"},{ParentCallSid:sid("CA",2)}])
       assert.match(await (await server.inbound(form(1,patch))).text(),/<Hangup\/>/);
     assert.equal(calls,0);assert.equal((await reportLab(lab.db,lab.scope)).attemptCount,0);
   });
   await t.test("unsigned, tampered and stale ElevenLabs HMACs cannot write; unmatched signed event holds",async()=>{
     const raw=JSON.stringify({type:"post_call_transcription",data:payload()});
     assert.equal((await server.post(payload(),{signature:""})).status,403);
     assert.equal((await server.post(payload(),{raw:raw+" ",signature:signEleven(raw)})).status,403);
     assert.equal((await server.post(payload(),{signature:signEleven(raw,Math.floor(Date.now()/1000)-7200)})).status,403);
     assert.equal((await server.post(payload(1,{}, {agent_id:"agent_wrong12345"}))).status,200);
     assert.equal((await server.post()).status,200);
     assert.equal(server.logs.at(-1).reason,"no_matching_registration");
     assert.equal((await reportLab(lab.db,lab.scope)).attemptCount,0);
   });
   await t.test("provider starts only after durable claim; early authenticated event waits for completion",async()=>{
     const first=server.inbound();
     let duplicate,early;
     try{
       await started;assert.equal(calls,1);assert.equal((await reportLab(lab.db,lab.scope)).registrationState,"claimed");
       duplicate=server.inbound();early=server.post();
     }finally{providerRelease();}
     const response=await first;if(providerAssertionError)throw providerAssertionError;assert.equal(response.status,200);assert.equal(await response.text(),xml);
     const repeated=await duplicate;assert.equal(repeated.status,200);await repeated.text(); // no second provider request
     assert.equal((await early).status,200);assert.equal(calls,1);
     const report=await reportLab(lab.db,lab.scope);
     assert.equal(report.registrationState,"registered");assert.equal(report.correlationVerified,true);
     assert.equal(report.sharedLifecycleVerified,true);assert.equal(report.aiChildLegPresent,false);assert.equal(report.smsDecision,"skip");
     assert.match(await (await server.inbound()).text(),/<Hangup\/>/);
     assert.match(await (await server.inbound(form(2))).text(),/<Hangup\/>/);
     assert.equal(calls,1);checkNoSecrets(server.logs);
     const r=await lab.db.query("select * from public.clinic_missed_call_direct_identity");
     assert.ok(!JSON.stringify(r.rows).includes("PRIVATE_FIXTURE_SESSION"));assert.ok(!JSON.stringify(r.rows).includes("PRIVATE_FIXTURE_TRANSCRIPT"));
   });
   await t.test("normal server and database restart preserves match, rejects all new registrations",async()=>{
     await server.close();server=null;await lab.close();lab=null;
     lab=await openLab(name,config,{home});
     server=await start(lab.db,lab.scope,async()=>{calls++;throw Error("unexpected provider call");});
     assert.equal((await reportLab(lab.db,lab.scope)).correlationVerified,true);
     assert.match(await (await server.inbound(form(2))).text(),/<Hangup\/>/);
     assert.equal(calls,1);assert.equal((await reportLab(lab.db,lab.scope)).attemptCount,1);
     await server.close();server=null;
     server=await start(lab.db,lab.scope,async()=>{calls++;throw Error("unexpected provider call");});
     assert.match(await (await server.inbound()).text(),/<Hangup\/>/);
     assert.equal(calls,1);
     assert.equal((await server.post()).status,200);assert.equal(server.logs.at(-1).replay,true);
     assert.equal((await server.post(payload(1,{agent_number:"+12025550103"}))).status,200);
     assert.equal((await reportLab(lab.db,lab.scope)).correlationVerified,true);
     assert.equal((await server.post(payload(1,{stream_sid:sid("MZ",77)}))).status,200);
     assert.equal((await reportLab(lab.db,lab.scope)).identityConflict,true);
     assert.equal((await reportLab(lab.db,lab.scope)).correlationVerified,false);
     await server.post();assert.equal(server.logs.at(-1).reason,"conflicting_observation");checkNoSecrets(server.logs);
   });
 }finally{if(server)await server.close();if(lab)await lab.close();fs.rmSync(home,{recursive:true,force:true});}
});
test("database claim failure blocks provider and signed post-call returns non-success on database outage",async()=>{
 const {db,scope}=await localFixture();let server,calls=0;
 try{
   const broken={query:async()=>{throw Error("PRIVATE_FIXTURE_DB_ERROR");}};
   server=await start(broken,scope,async()=>{calls++;return Response.json(xml);});
   assert.match(await (await server.inbound()).text(),/<Hangup\/>/);
   assert.equal(calls,0);assert.equal((await server.post()).status,503);
   assert.equal((await reportLab(db,scope)).attemptCount,0);
   checkNoSecrets(server.logs);assert.ok(!JSON.stringify(server.logs).includes("PRIVATE_FIXTURE_DB_ERROR"));
 }finally{if(server)await server.close();await db.close();}
});
test("provider acceptance with failed durable completion never returns stream XML or retries",async()=>{
 const {db,scope}=await localFixture();let server,calls=0;
 try{
   const broken={query:async(sql,params)=>{if(sql.includes("set registration_state="))throw Error("write failed");return db.query(sql,params);}};
   server=await start(broken,scope,async()=>{calls++;return Response.json(xml);});
   assert.match(await (await server.inbound()).text(),/<Hangup\/>/);
   assert.match(await (await server.inbound()).text(),/<Hangup\/>/);assert.equal(calls,1);
   assert.equal((await reportLab(db,scope)).registrationState,"claimed");
   await server.close();server=await start(db,scope,async()=>{calls++;return Response.json(xml);});
   assert.match(await (await server.inbound()).text(),/<Hangup\/>/);
   assert.equal((await server.post()).status,200);
   assert.equal((await reportLab(db,scope)).correlationVerified,false);assert.equal(calls,1);
 }finally{if(server)await server.close();await db.close();}
});
for(const [label,transport,state] of [
 ["provider rejection",async()=>new Response(null,{status:401}),"rejected"],
 ["ambiguous timeout",async()=>{throw Error("private provider detail");},"unknown"],
 ["unexpected stream",async()=>Response.json("<Response><Dial>bad</Dial></Response>"),"unknown"]
])test(label+" remains durably non-retryable",async()=>{
 const {db,scope}=await localFixture();let server,calls=0;
 try{
   server=await start(db,scope,async()=>{calls++;return transport();});
   assert.match(await (await server.inbound()).text(),/<Hangup\/>/);
   assert.match(await (await server.inbound()).text(),/<Hangup\/>/);
   assert.equal(calls,1);assert.equal((await reportLab(db,scope)).registrationState,state);
   assert.equal((await server.post()).status,200);
   assert.equal((await reportLab(db,scope)).correlationVerified,false);
   checkNoSecrets(server.logs);
 }finally{if(server)await server.close();await db.close();}
});
