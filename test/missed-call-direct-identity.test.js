"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {PGlite}=require("@electric-sql/pglite");
const {readFileSync}=require("node:fs"),{join}=require("node:path");
const {createDirectIdentityStore}=require("../missed-call-direct-identity");
const A="00000000-0000-4000-8000-000000000001",L="00000000-0000-4000-8000-000000000002";
const B="00000000-0000-4000-8000-000000000003",M="00000000-0000-4000-8000-000000000004";
const sid=(prefix,n)=>prefix+n.toString(16).padStart(32,"0");
const route={accountId:A,locationId:L,twilioAccountSid:sid("AC",1),ingressNumber:"+12025550101",agentId:"agent_test123456"};
const inbound=(n,patch={})=>({AccountSid:route.twilioAccountSid,CallSid:sid("CA",n),From:"+12025550102",To:route.ingressNumber,Direction:"inbound",...patch});
const post=(n,patch={},dataPatch={})=>({agent_id:route.agentId,conversation_id:"conv_test000"+n,
 metadata:{phone_call:{type:"twilio",direction:"inbound",call_sid:sid("CA",n),stream_sid:sid("MZ",n),
 agent_number:route.ingressNumber,external_number:inbound(n).From,...patch}},...dataPatch});
const twiml='<Response><Connect><Stream url="wss://api.elevenlabs.io/test"/></Connect></Response>';
const out=(n,status="registered",xml=twiml)=>({callSid:sid("CA",n),status,twiml:xml});
const schema=readFileSync(join(__dirname,"../sql/clinic-missed-call-direct-identity.sql"),"utf8");

test("durable direct call identity (isolated database)",async t=>{
 const db=new PGlite();
 try {
   await db.exec("create role anon; create role authenticated; create role service_role bypassrls; create table clinic_locations(id uuid not null,account_id uuid not null,unique(id,account_id));");
   await db.query("insert into clinic_locations values ($1,$2),($3,$4)",[L,A,M,B]);
   await db.exec(schema);
   const make=(patch={})=>createDirectIdentityStore({db,enabled:true,route:{...route,...patch}});
   const store=make(),claim=n=>store.claimAuthenticatedInbound(inbound(n));
   const register=async n=>{
     const c=await claim(n);assert.equal(c.status,"claimed");
     assert.equal((await store.completeRegistration(inbound(n),c.claimId,out(n))).status,"registered");
   };
   await t.test("default off and invalid configuration",async()=>{
     assert.equal((await createDirectIdentityStore().claimAuthenticatedInbound(inbound(1))).reason,"disabled");
     assert.throws(()=>createDirectIdentityStore({db,enabled:true,route:{...route,agentId:"invalid"}}));
   });
   await t.test("only authenticated-route root calls can claim; wrong provider, destination, direction, child and tenant hold",async()=>{
     for(const patch of [{AccountSid:sid("AC",2)},{To:"+12025550103"},{Direction:"outbound-dial"},{ParentCallSid:sid("CA",99)},{From:"anonymous"}])
       assert.equal((await store.claimAuthenticatedInbound(inbound(1,patch))).status,"hold");
     assert.equal((await make({accountId:B}).claimAuthenticatedInbound(inbound(1))).status,"hold");
   });
   await t.test("parallel claims and fresh store cannot issue a second registration",async()=>{
     const attempts=await Promise.all([claim(1),make().claimAuthenticatedInbound(inbound(1)),claim(1)]);
     assert.equal(attempts.filter(x=>x.status==="claimed").length,1);
     assert.equal((await make().claimAuthenticatedInbound(inbound(1))).status,"hold");
     assert.equal((await store.observeAuthenticatedPostCall(post(1))).status,"hold");
     const winner=attempts.find(x=>x.status==="claimed");
     assert.equal((await make().completeRegistration(inbound(1),winner.claimId,out(1))).status,"registered");
     assert.equal((await store.completeRegistration(inbound(1),winner.claimId,out(1,"unknown"))).status,"hold");
   });
   await t.test("direct root binds exact stream and conversation, survives a new store and schema rerun",async()=>{
     assert.equal((await store.observeAuthenticatedPostCall(post(1))).status,"matched_observation");
     assert.equal((await make().observeAuthenticatedPostCall(post(1))).replay,true);
     await db.exec(schema);
     assert.deepEqual(await make().readCorrelation(sid("CA",1)),{status:"matched_observation",callSid:sid("CA",1),streamSid:sid("MZ",1),conversationId:"conv_test0001"});
   });
   await t.test("unknown, rejected, crash-before-completion and malformed success never bind or retry",async()=>{
     for(const [n,status,xml] of [[2,"unknown",twiml],[3,"rejected",twiml],[4,"registered","<Response><Dial>bad</Dial></Response>"]]){
       const c=await claim(n);assert.equal(c.status,"claimed");
       assert.equal((await store.completeRegistration(inbound(n),c.claimId,out(n,status,xml))).status,n===4?"unknown":status);
       assert.equal((await make().claimAuthenticatedInbound(inbound(n))).status,"hold");
       assert.equal((await store.observeAuthenticatedPostCall(post(n))).status,"hold");
     }
     await claim(5);
     assert.equal((await make().claimAuthenticatedInbound(inbound(5))).status,"hold");
     assert.equal((await make().readCorrelation(sid("CA",5))).status,"hold");
   });
   await t.test("identity mismatch and wrong claim cannot bind or mutate existing evidence",async()=>{
     for(const data of [post(1,{external_number:"+12025550109"}),post(1,{agent_number:"+12025550109"}),post(1,{}, {agent_id:"agent_wrong12345"}),post(1,{type:"sip"}),post(1,{call_sid:sid("CA",99)})])
       assert.equal((await store.observeAuthenticatedPostCall(data)).status,"hold");
     const other=make({accountId:B,locationId:M});
     assert.equal((await other.observeAuthenticatedPostCall(post(1))).status,"hold");
     assert.equal((await other.readCorrelation(sid("CA",1))).status,"hold");
     assert.equal((await other.claimAuthenticatedInbound(inbound(1))).status,"hold");
     assert.equal((await make({twilioAccountSid:sid("AC",2)}).observeAuthenticatedPostCall(post(1))).status,"hold");
     const c=await claim(6);
     assert.equal((await store.completeRegistration(inbound(6),L,out(6))).status,"hold");
     assert.equal((await store.completeRegistration(inbound(6,{From:"+12025550109"}),c.claimId,out(6))).status,"hold");
     assert.equal((await store.completeRegistration(inbound(6),c.claimId,out(7))).status,"hold");
     assert.equal((await store.completeRegistration(inbound(6),c.claimId,out(6))).status,"registered");
     assert.equal((await store.readCorrelation(sid("CA",1))).status,"matched_observation");
   });
   await t.test("contradiction is sticky across store recreation",async()=>{
     await register(7);await store.observeAuthenticatedPostCall(post(7));
     assert.equal((await store.observeAuthenticatedPostCall(post(7,{stream_sid:sid("MZ",77)}))).reason,"conflicting_observation");
     assert.equal((await make().observeAuthenticatedPostCall(post(7))).reason,"conflicting_observation");
     assert.equal((await make().readCorrelation(sid("CA",7))).reason,"conflicting_observation");
   });
   await t.test("reused conversation or stream invalidates both bindings in same scope",async()=>{
     await register(8);await register(9);await register(10);
     await store.observeAuthenticatedPostCall(post(8));
     assert.equal((await store.observeAuthenticatedPostCall(post(9,{}, {conversation_id:"conv_test0008"}))).reason,"conflicting_observation");
     assert.equal((await store.readCorrelation(sid("CA",8))).reason,"conflicting_observation");
     await store.observeAuthenticatedPostCall(post(10));
     await register(11);
     assert.equal((await store.observeAuthenticatedPostCall(post(11,{stream_sid:sid("MZ",10)}))).reason,"conflicting_observation");
     assert.equal((await store.readCorrelation(sid("CA",10))).reason,"conflicting_observation");
   });
   await t.test("cross-tenant duplicate holds claimant without poisoning original scope",async()=>{
     const other=make({accountId:B,locationId:M});
     const c=await other.claimAuthenticatedInbound(inbound(12));
     assert.equal((await other.completeRegistration(inbound(12),c.claimId,out(12))).status,"registered");
     assert.equal((await other.observeAuthenticatedPostCall(post(12,{stream_sid:sid("MZ",1)}))).reason,"conflicting_observation");
     assert.equal((await store.readCorrelation(sid("CA",1))).status,"matched_observation");
   });
   await t.test("unprivileged roles cannot read, insert or invoke identity binding; backend can",async()=>{
     for(const role of ["anon","authenticated"]){
       await db.exec("set role "+role);
       try{
         await assert.rejects(db.query("select * from public.clinic_missed_call_direct_identity"),e=>e.code==="42501");
         await assert.rejects(db.query("insert into public.clinic_missed_call_direct_identity default values"),e=>e.code==="42501");
         await assert.rejects(db.query("select public.observe_missed_call_direct_identity(null,null,null,null,null,null,null,null,null)"),e=>e.code==="42501");
       }finally{await db.exec("reset role");}
     }
     await db.exec("set role service_role");
     try {await register(13);assert.equal((await store.observeAuthenticatedPostCall(post(13))).status,"matched_observation");}
     finally{await db.exec("reset role");}
   });
   await t.test("database failure holds without provider calls or leakage",async()=>{
     const bad=createDirectIdentityStore({enabled:true,route,db:{query:async()=>{throw Error("private database details")}}});
     assert.deepEqual(await bad.claimAuthenticatedInbound(inbound(14)),{status:"hold",reason:"database_unavailable"});
     assert.deepEqual(await bad.observeAuthenticatedPostCall(post(14)),{status:"hold",reason:"database_unavailable"});
     assert.deepEqual(await bad.readCorrelation(sid("CA",14)),{status:"hold",reason:"database_unavailable"});
   });
 } finally {await db.close();}
});

test("registration claim and matched observation survive database close and reopen",async()=>{
 const fs=require("node:fs"),os=require("node:os");
 const dir=fs.mkdtempSync(join(os.tmpdir(),"eden-direct-identity-"));
 let db;
 try {
   db=new PGlite(dir);
   await db.exec("create role anon; create role authenticated; create role service_role bypassrls; create table clinic_locations(id uuid not null,account_id uuid not null,unique(id,account_id));");
   await db.query("insert into clinic_locations values ($1,$2)",[L,A]);
   await db.exec(schema);
   const make=()=>createDirectIdentityStore({db,route,enabled:true});
   const claim=await make().claimAuthenticatedInbound(inbound(21));
   assert.equal(claim.status,"claimed");
   assert.equal((await make().completeRegistration(inbound(21),claim.claimId,out(21))).status,"registered");
   assert.equal((await make().observeAuthenticatedPostCall(post(21))).status,"matched_observation");
   assert.equal((await make().claimAuthenticatedInbound(inbound(22))).status,"claimed");
   await db.close();db=null;
   db=new PGlite(dir);
   assert.equal((await make().claimAuthenticatedInbound(inbound(21))).status,"hold");
   assert.equal((await make().claimAuthenticatedInbound(inbound(22))).status,"hold");
   assert.equal((await make().observeAuthenticatedPostCall(post(21))).replay,true);
   assert.equal((await make().readCorrelation(sid("CA",21))).status,"matched_observation");
   assert.equal((await make().readCorrelation(sid("CA",22))).status,"hold");
 }finally{if(db)await db.close();fs.rmSync(dir,{recursive:true,force:true});}
});
