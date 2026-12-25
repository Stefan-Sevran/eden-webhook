"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {PGlite}=require("@electric-sql/pglite");
const {readFileSync}=require("node:fs"),{join}=require("node:path");
const {createMissedCallLifecycle}=require("../missed-call-voice-lifecycle");
const {createVoiceLifecycleDispatch}=require("../missed-call-voice-dispatch");
const A="00000000-0000-4000-8000-000000000001",L="00000000-0000-4000-8000-000000000002",B="00000000-0000-4000-8000-000000000003";
const sid=(p,n)=>p+n.toString(16).padStart(32,"0"),AC=sid("AC",1);
const route={accountId:A,locationId:L,ingressNumber:"+66811111111",aiNumber:"+66822222222",agentId:"agent_test123456"};
const verified={account_id:A,location:{id:L}};
const body=n=>({AccountSid:AC,CallSid:sid("CA",n),From:"+66833333333",To:route.ingressNumber});
const event=(n,path="/voice/inbound",patch={})=>({path,aiNumber:route.aiNumber,body:{...body(n),...patch}});
const data=(n,patch={})=>({agent_id:route.agentId,conversation_id:"conv_"+n,metadata:{phone_call:{direction:"inbound",agent_number:route.aiNumber,external_number:body(n).From}},...patch});
test("Voice lifecycle identity and persistence",async t=>{
 const db=new PGlite();
 try{
 await db.exec("create role anon; create role authenticated; create role service_role bypassrls; create table clinic_locations(id uuid not null,account_id uuid not null,unique(id,account_id));");
 await db.query("insert into clinic_locations values ($1,$2)",[L,A]);
 await db.exec(readFileSync(join(__dirname,"../sql/clinic-missed-call-lifecycle.sql"),"utf8"));
 const lifecycle=createMissedCallLifecycle({db,twilioAccountSid:AC});
 // Synthetic extractor for tests only; not a claim about ElevenLabs payload fields.
 const dispatch=createVoiceLifecycleDispatch({routes:[route],lifecycle,extractVerifiedProviderSid:d=>d.testProviderSid});
 const count=async()=>Number((await db.query("select count(*) as n from clinic_missed_call_lifecycle")).rows[0].n);
 const bind=(n,leg)=>dispatch.twilioEvent(event(n,"/voice/ai-result",{DialCallSid:sid("CA",leg)}));
 const conv=(n,leg,patch={})=>dispatch.elevenEvent(data(n,{testProviderSid:sid("CA",leg),...patch}),verified);
 await t.test("duplicate inbound reuses record; separate calls from same caller stay distinct",async()=>{
 const first=await dispatch.twilioEvent(event(1));assert.equal(first.status,"recorded");
 assert.equal((await dispatch.twilioEvent(event(1))).id,first.id);
 assert.notEqual((await dispatch.twilioEvent(event(2))).id,first.id);assert.equal(await count(),2);
 });
 await t.test("wrong account, destination and conflicting caller fail closed",async()=>{
 assert.equal((await dispatch.twilioEvent(event(3,"/voice/inbound",{AccountSid:sid("AC",2)}))).status,"hold");
 assert.equal((await dispatch.twilioEvent({...event(3),aiNumber:"+66844444444"})).status,"hold");
 assert.equal((await dispatch.twilioEvent(event(1,"/voice/inbound",{From:"+66855555555"}))).status,"hold");assert.equal(await count(),2);
 });
 await t.test("AI leg binding is idempotent and cannot be replaced or reused",async()=>{
 assert.equal((await bind(1,101)).status,"recorded");assert.equal((await bind(1,101)).status,"recorded");
 assert.equal((await bind(1,102)).status,"hold");assert.equal((await bind(2,101)).status,"hold");
 });
 await t.test("early conversation holds; replay after leg binding succeeds",async()=>{
 assert.equal((await conv(2,102)).status,"hold");assert.equal((await bind(2,102)).status,"recorded");
 assert.equal((await conv(2,102)).rootCallSid,sid("CA",2));
 });
 await t.test("conversation binding rejects conflicting and reused IDs",async()=>{
 assert.equal((await conv(1,101)).status,"recorded");assert.equal((await conv(1,101)).status,"recorded");
 assert.equal((await conv(1,101,{conversation_id:"conv_2"})).status,"hold");
 assert.equal((await conv(1,101,{conversation_id:"conv_other"})).status,"hold");
 });
 await t.test("unverified provider field and wrong tenant hold",async()=>{
 const disabled=createVoiceLifecycleDispatch({routes:[route],lifecycle});
 assert.equal((await disabled.elevenEvent(data(1),verified)).reason,"provider_identity_unverified");
 assert.equal((await dispatch.elevenEvent(data(1,{testProviderSid:sid("CA",101)}),{...verified,account_id:B})).status,"hold");
 });
 await t.test("ambiguous configuration rejected",()=>{
 assert.throws(()=>createVoiceLifecycleDispatch({routes:[route,route],lifecycle}));
 });
 await t.test("unprivileged roles cannot read lifecycle records",async()=>{
 for(const role of ["anon","authenticated"]){await db.exec("set role "+role);try{await assert.rejects(db.query("select * from clinic_missed_call_lifecycle"),e=>e.code==="42501");}finally{await db.exec("reset role");}}
 });
 }finally{await db.close();}
});
