"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const twilio=require("twilio");
const {PGlite}=require("@electric-sql/pglite");
const {readFileSync}=require("node:fs");
const {join}=require("node:path");
const {createMissedCallSms}=require("../missed-call-sms");
const {createMissedCallSmsOrchestrator}=require("../missed-call-sms-orchestrator");
const {createSmsStatusProcessor}=require("../missed-call-sms-status");
const {createSmsReconciler}=require("../missed-call-sms-reconcile");
const A="00000000-0000-4000-8000-000000000001",L="00000000-0000-4000-8000-000000000002",B="00000000-0000-4000-8000-000000000003";
const AC="AC"+"a".repeat(32), token="test-secret", base="https://example.test/sms/status";
const sid=(prefix,n)=>prefix+n.toString(16).padStart(32,"0");
const evidence={clinicEnabled:true,optedOut:false,contactPermitted:true,staffAnswered:false,bookingConfirmed:false,inquiryResolved:false,urgent:false,trusted:true,terminal:true,missedCall:true,fallbackPending:false,outcome:"abandoned"};
test("SMS delivery callbacks and reconciliation",async t=>{
 const db=new PGlite();
 try{
 await db.exec("create role anon; create role authenticated; create role service_role bypassrls; create table clinic_locations(id uuid not null,account_id uuid not null,unique(id,account_id));");
 await db.query("insert into clinic_locations values ($1,$2)",[L,A]);
 await db.exec(readFileSync(join(__dirname,"../sql/clinic-missed-call-sms.sql"),"utf8"));
 const callback=createSmsStatusProcessor({db,accountSid:AC,authToken:token,callbackUrl:base,correlated:true});
 const signed=(id,sm,status,patch={})=>{
 const body={AccountSid:AC,MessageSid:sm,MessageStatus:status,...patch};
 return {claimId:id,body,signature:twilio.getExpectedTwilioSignature(token,base+"/"+id,body)};
 };
 const notify=(id,sm,status)=>callback(signed(id,sm,status));
 const claim=async n=>(await db.query("select public.claim_clinic_missed_call_sms($1,$2,$3,'TH') as id",[A,L,sid("CA",n)])).rows[0].id;
 const row=async id=>(await db.query("select * from clinic_missed_call_sms where id=$1",[id])).rows[0];
 let posts=0, gets=0, mode="early", lookupStatus="delivered", lookupMode="ok";
 const transport=createMissedCallSms({accountSid:AC,authToken:token,enabledCountries:["TH"],fetchImpl:async(url,opts)=>{
 posts++; assert.equal(opts.method,"POST");
 const cb=opts.body.get("StatusCallback");assert.ok(cb.startsWith(base+"/"));
 const id=cb.slice(base.length+1), sm=sid("SM",100+posts);
 if(mode==="early"||mode==="earlyTimeout")assert.equal((await notify(id,sm,"delivered")).status,204);
 if(mode==="earlyTimeout"||mode==="timeout")throw Error("timeout");
 return {ok:true,json:async()=>({sid:sm,status:"queued"})};
 }});
 const process=createMissedCallSmsOrchestrator({db,transport,enabledCountries:["TH"],callbackBaseUrl:base});
 const event=n=>({accountId:A,locationId:L,callSid:sid("CA",n),country:"TH",to:"+66812345678",approvedClinicName:"Smile Dental Clinic",evidence});
 const reconcile=createSmsReconciler({db,accountSid:AC,authToken:token,fetchImpl:async(url,opts)=>{
 gets++;assert.equal(opts.method,"GET");
 if(lookupMode==="timeout")throw Error("timeout");
 if(lookupMode==="missing")return {ok:false,status:404};
 const sm=url.split("/").pop().replace(".json","");
 return {ok:true,json:async()=>({sid:sm,account_sid:lookupMode==="wrong"?sid("AC",2):AC,status:lookupStatus})};
 }});
 const lookup=id=>reconcile({id,accountId:A,locationId:L});
 await t.test("forged signature, wrong account and altered correlation rejected",async()=>{
 const id=await claim(1), other=await claim(2), sm=sid("SM",1);
 assert.equal((await callback({...signed(id,sm,"sent"),signature:"forged"})).status,403);
 assert.equal((await callback(signed(id,sm,"sent",{AccountSid:sid("AC",2)}))).status,403);
 assert.equal((await callback({...signed(id,sm,"sent"),claimId:other})).status,403);
 assert.equal((await row(id)).state,"claimed");assert.equal((await row(other)).state,"claimed");
 });
 await t.test("early callback binds SID and late API response preserves delivered",async()=>{
 const r=await process(event(10));assert.equal(r.state,"delivered");assert.equal((await row(r.id)).message_sid,r.messageSid);
 assert.equal((await process(event(10))).reason,"already_claimed");assert.equal(posts,1);
 });
 await t.test("early delivery survives ambiguous API timeout",async()=>{
 mode="earlyTimeout";const r=await process(event(11));assert.equal(r.state,"delivered");assert.equal(posts,2);
 });
 await t.test("late callback resolves unknown submission",async()=>{
 mode="timeout";const r=await process(event(12));assert.equal(r.state,"unknown");
 assert.equal((await notify(r.id,sid("SM",103),"delivered")).status,204);
 assert.equal((await row(r.id)).state,"delivered");assert.equal((await process(event(12))).reason,"already_claimed");
 });
 await t.test("duplicate and out-of-order callbacks cannot regress delivery",async()=>{
 const id=await claim(20), sm=sid("SM",20);
 for(const status of ["queued","sent","queued","delivered","sent","delivered","failed"])assert.equal((await notify(id,sm,status)).status,204);
 assert.equal((await row(id)).state,"delivered");
 });
 await t.test("conflicting SID and duplicate SID across claims rejected",async()=>{
 const id=await claim(21),other=await claim(22),sm=sid("SM",21);
 assert.equal((await notify(id,sm,"sent")).status,204);
 assert.equal((await notify(id,sid("SM",22),"delivered")).status,409);
 assert.notEqual((await notify(other,sm,"delivered")).status,204);
 assert.equal((await row(other)).state,"claimed");
 });
 await t.test("invalid status and unknown claim cannot update",async()=>{
 const id=await claim(23);
 assert.equal((await notify(id,sid("SM",23),"bogus")).status,400);
 assert.equal((await notify(B,sid("SM",23),"sent")).status,503);
 assert.equal((await row(id)).state,"claimed");
 });
 await t.test("known SID reconciles by GET and terminal record needs no lookup",async()=>{
 const id=await claim(30);await notify(id,sid("SM",30),"sent");
 const before=gets;assert.deepEqual(await lookup(id),{status:"updated",state:"delivered"});
 assert.equal((await lookup(id)).status,"terminal");assert.equal(gets,before+1);
 });
 await t.test("missing SID and wrong tenant never query provider",async()=>{
 const id=await claim(31),before=gets;
 assert.equal((await lookup(id)).status,"manual_review");
 assert.equal((await reconcile({id,accountId:B,locationId:L})).status,"not_found");assert.equal(gets,before);
 });
 await t.test("lookup failure or identity mismatch preserves state",async()=>{
 const id=await claim(32);await notify(id,sid("SM",32),"sent");
 for(const m of ["timeout","missing","wrong"]){lookupMode=m;assert.equal((await lookup(id)).status,"unresolved");assert.equal((await row(id)).state,"sent");}
 lookupMode="ok";lookupStatus="queued";assert.equal((await lookup(id)).status,"unchanged");
 lookupStatus="undelivered";assert.equal((await lookup(id)).state,"undelivered");assert.equal(posts,3);
 });
 }finally{await db.close();}
});
