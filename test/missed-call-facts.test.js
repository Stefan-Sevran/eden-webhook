"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {PGlite}=require("@electric-sql/pglite");
const {readFileSync}=require("node:fs"),{join}=require("node:path");
const {createMissedCallFactObserver}=require("../missed-call-fact-observer");
const {aggregateCallFacts,createCallFactSource}=require("../missed-call-fact-aggregation");
const {createVoiceLifecycleDispatch}=require("../missed-call-voice-dispatch");
const A="00000000-0000-4000-8000-000000000001",L="00000000-0000-4000-8000-000000000002",B="00000000-0000-4000-8000-000000000003";
const sid=(p,n)=>p+n.toString(16).padStart(32,"0"),AC=sid("AC",1),CA=sid("CA",1);
const route={accountId:A,locationId:L,ingressNumber:"+66811111111",aiNumber:"+66822222222",agentId:"agent_test123456"};
const identity={...route,callSid:CA,twilioAccountSid:AC};
const event=(path,status)=>({path,aiNumber:route.aiNumber,body:{AccountSid:AC,CallSid:CA,To:route.ingressNumber,DialCallSid:sid("CA",2),DialCallStatus:status}});
test("persistent call facts",async t=>{
 const db=new PGlite();
 try{
 await db.exec("create role anon; create role authenticated; create role service_role bypassrls; create table clinic_locations(id uuid not null,account_id uuid not null,unique(id,account_id));");
 await db.query("insert into clinic_locations values($1,$2)",[L,A]);
 for(const f of ["clinic-missed-call-lifecycle.sql","clinic-missed-call-facts.sql"])await db.exec(readFileSync(join(__dirname,"../sql",f),"utf8"));
 const row=await db.query("insert into clinic_missed_call_lifecycle(account_id,location_id,twilio_account_sid,root_call_sid,caller,ingress_number,ai_number,agent_id) values($1,$2,$3,$4,$5,$6,$7,$8) returning id",[A,L,AC,CA,"+66833333333",route.ingressNumber,route.aiNumber,route.agentId]);
 const id=row.rows[0].id;
 const observe=createMissedCallFactObserver({db,twilioAccountSid:AC}),read=createCallFactSource({db});
 const count=async()=>Number((await db.query("select count(*) as n from clinic_missed_call_facts")).rows[0].n);
 await t.test("empty evidence remains unknown",async()=>{const r=await read(identity);assert.equal(r.value.missed,null);assert.equal(r.complete,false);});
 await t.test("staff missed event persists once on replay",async()=>{const e=event("/voice/staff-result","no-answer");assert.equal((await observe(e,route)).status,"recorded");await observe(e,route);assert.equal(await count(),1);assert.equal((await read(identity)).value.missed,true);});
 await t.test("AI failure does not imply terminal or fallback completion",async()=>{await observe(event("/voice/ai-result","failed"),route);const r=await read(identity);assert.equal(r.value.aiUnavailable,true);assert.equal(r.value.terminal,null);assert.equal(r.value.fallbackPending,null);});
 await t.test("completed staff leg does not imply human answer",async()=>{assert.equal((await observe(event("/voice/staff-result","completed"),route)).status,"ignored");assert.equal((await read(identity)).value.staffAnswered,null);});
 await t.test("wrong tenant and wrong account cannot write",async()=>{const n=await count();assert.equal((await observe(event("/voice/staff-result","busy"),{...route,accountId:B})).status,"hold");const e=event("/voice/staff-result","busy");e.body.AccountSid=sid("AC",9);assert.equal((await observe(e,route)).status,"hold");assert.equal(await count(),n);await assert.rejects(read({...identity,accountId:B}));});
 await t.test("conflicting assertions persist and invalidate trust",async()=>{await db.query("insert into clinic_missed_call_facts(lifecycle_id,fact,value,source,event_key) values($1,'missed',false,'twilio_verified','conflict')",[id]);const r=await read(identity);assert.equal(r.value.missed,null);assert.equal(r.value.correlatedAndAuthenticated,null);assert.deepEqual(r.conflicts,["missed"]);});
 await t.test("unprivileged roles cannot read facts",async()=>{for(const role of ["anon","authenticated"]){await db.exec("set role "+role);try{await assert.rejects(db.query("select * from clinic_missed_call_facts"),e=>e.code==="42501");}finally{await db.exec("reset role");}}});
 await t.test("database failure holds without throwing",async()=>{const broken=createMissedCallFactObserver({db:{query:async()=>{throw Error("offline");}},twilioAccountSid:AC});assert.equal((await broken(event("/voice/staff-result","busy"),route)).status,"hold");});
 await t.test("optional dispatch observer only runs when configured",async()=>{let calls=0;const lifecycle={aiResult:async()=>({status:"recorded"})};const e=event("/voice/staff-result","busy");const off=createVoiceLifecycleDispatch({routes:[route],lifecycle});assert.equal((await off.twilioEvent(e)).status,"ignored");const on=createVoiceLifecycleDispatch({routes:[route],lifecycle,observeFacts:async()=>{calls++;return {status:"recorded"};}});await on.twilioEvent(e);await on.twilioEvent(event("/voice/ai-result","failed"));assert.equal(calls,2);});
 }finally{await db.close();}
});
test("cross-fact contradiction is unknown",()=>{const r=aggregateCallFacts(["staffAnswered","abandonedBeforeAssistance"].map(fact=>({fact,value:true,source:"twilio_verified"})));assert.equal(r.value.staffAnswered,null);assert.equal(r.value.abandonedBeforeAssistance,null);assert.equal(r.complete,false);});
