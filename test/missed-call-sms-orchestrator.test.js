"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {PGlite}=require("@electric-sql/pglite");
const {readFileSync}=require("node:fs");
const {join}=require("node:path");
const {createMissedCallSms}=require("../missed-call-sms");
const {createMissedCallSmsOrchestrator}=require("../missed-call-sms-orchestrator");
const A="00000000-0000-4000-8000-000000000001", L="00000000-0000-4000-8000-000000000002", B="00000000-0000-4000-8000-000000000003";
const sid=n=>"CA"+n.toString(16).padStart(32,"0");
const evidence={clinicEnabled:true,optedOut:false,contactPermitted:true,staffAnswered:false,bookingConfirmed:false,inquiryResolved:false,urgent:false,trusted:true,terminal:true,missedCall:true,fallbackPending:false,outcome:"abandoned"};
test("SMS orchestration with real policy, ledger and transport",async t=>{
 const db=new PGlite();
 try {
 await db.exec("create role anon; create role authenticated; create role service_role bypassrls; create table clinic_locations(id uuid not null,account_id uuid not null,unique(id,account_id));");
 await db.query("insert into clinic_locations values ($1,$2)",[L,A]);
 await db.exec(readFileSync(join(__dirname,"../sql/clinic-missed-call-sms.sql"),"utf8"));
 let calls=0, mode="accepted", failClaim=false, failWrite=false;
 const adapter={query:async(sql,args)=>{
 if(failClaim && sql.startsWith("select public.claim"))throw Error("claim unavailable");
 if(failWrite && sql.startsWith("update"))throw Error("write unavailable");
 return db.query(sql,args);
 }};
 const transport=createMissedCallSms({accountSid:"AC"+"a".repeat(32),authToken:"test",enabledCountries:["TH"],fetchImpl:async(url,options)=>{
 calls++;
 assert.equal(options.body.get("From"),"Eden");
 if(mode==="timeout")throw Error("timeout");
 if(mode==="rejected")return {ok:false,status:400};
 return {ok:true,json:async()=>({sid:"SM"+calls.toString(16).padStart(32,"0"),status:"queued"})};
 }});
 const make=(countries=["TH"])=>createMissedCallSmsOrchestrator({db:adapter,transport,enabledCountries:countries});
 const process=make();
 const event=(n,patch={})=>({accountId:A,locationId:L,callSid:sid(n),country:"TH",to:"+66812345678",approvedClinicName:"Smile Dental Clinic",evidence,...patch});
 const row=async n=>(await db.query("select * from clinic_missed_call_sms where call_sid=$1",[sid(n)])).rows[0];
 await t.test("resolved, uncertain and urgent events never claim or send",async()=>{
 for(const [i,patch] of [{bookingConfirmed:true},{trusted:false},{urgent:true}].entries()){
 const n=10+i; assert.notEqual((await process(event(n,{evidence:{...evidence,...patch}}))).decision,"submitted");assert.equal(await row(n),undefined);
 }assert.equal(calls,0);
 });
 await t.test("disabled markets and default off never claim",async()=>{
 assert.equal((await make([])(event(20))).reason,"market_disabled");
 assert.equal((await process(event(21,{country:"PH",to:"+639123456789"}))).reason,"market_disabled");
 assert.equal(await row(20),undefined);assert.equal(await row(21),undefined);assert.equal(calls,0);
 });
 await t.test("invalid identity and destination never claim",async()=>{
 assert.equal((await process(event(30,{callSid:"bad"}))).reason,"invalid_identity");
 assert.equal((await process(event(31,{to:"+639123456789"}))).reason,"invalid_destination_or_template");
 assert.equal(await row(31),undefined);assert.equal(calls,0);
 });
 await t.test("tenant mismatch and database failure prevent sending",async()=>{
 assert.equal((await process(event(40,{accountId:B}))).reason,"claim_unavailable");
 failClaim=true;try{assert.equal((await process(event(41))).reason,"claim_unavailable");}finally{failClaim=false;}
 assert.equal(await row(40),undefined);assert.equal(await row(41),undefined);assert.equal(calls,0);
 });
 await t.test("accepted submission persists SID but not delivered",async()=>{
 const result=await process(event(50));assert.equal(result.state,"accepted");
 const saved=await row(50);assert.equal(saved.state,"accepted");assert.equal(saved.message_sid,result.messageSid);assert.equal(calls,1);
 });
 await t.test("replay and parallel submissions send once",async()=>{
 assert.equal((await process(event(50))).reason,"already_claimed");
 const results=await Promise.all(Array.from({length:20},()=>process(event(60))));
 assert.equal(results.filter(r=>r.state==="accepted").length,1);assert.equal(results.filter(r=>r.reason==="already_claimed").length,19);assert.equal(calls,2);
 });
 await t.test("provider rejection is persisted without retry",async()=>{
 mode="rejected";assert.equal((await process(event(70))).state,"rejected");assert.equal((await row(70)).state,"rejected");
 assert.equal((await process(event(70))).reason,"already_claimed");assert.equal(calls,3);
 });
 await t.test("timeout remains unknown and replay cannot resend",async()=>{
 mode="timeout";assert.equal((await process(event(80))).state,"unknown");assert.equal((await row(80)).state,"unknown");
 assert.equal((await process(event(80))).reason,"already_claimed");assert.equal(calls,4);
 });
 await t.test("accepted SMS followed by failed write preserves claim across new orchestrator",async()=>{
 mode="accepted";failWrite=true;
 try{assert.equal((await process(event(90))).reason,"persistence_uncertain");}finally{failWrite=false;}
 assert.equal((await row(90)).state,"claimed");assert.equal((await make()(event(90))).reason,"already_claimed");assert.equal(calls,5);
 });
 }finally{await db.close();}
});
