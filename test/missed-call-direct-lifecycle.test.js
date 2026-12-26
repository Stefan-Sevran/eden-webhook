"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {PGlite}=require("@electric-sql/pglite");
const {readFileSync}=require("node:fs"),{join}=require("node:path");
const {createDirectIdentityStore}=require("../missed-call-direct-identity");
const {createMissedCallLifecycle}=require("../missed-call-voice-lifecycle");
const {createDatabaseMissedCallEvidenceReader}=require("../missed-call-permission-sources");
const {createMissedCallBookingSource}=require("../missed-call-booking-source");
const {createEciVoiceEvidenceSource}=require("../missed-call-eci-voice-source");
const {createUnifiedRecoveryEvaluator}=require("../missed-call-recovery-evaluator");
const {createMissedCallFactObserver}=require("../missed-call-fact-observer");
const A="00000000-0000-4000-8000-000000000001",L="00000000-0000-4000-8000-000000000002";
const B="00000000-0000-4000-8000-000000000003",M="00000000-0000-4000-8000-000000000004";
const sid=(prefix,n)=>prefix+n.toString(16).padStart(32,"0");
const route={accountId:A,locationId:L,twilioAccountSid:sid("AC",1),ingressNumber:"+66811111111",agentId:"agent_test123456"};
const pstnRoute={...route,aiNumber:"+66822222222"};
const caller="+66833333333";
const body=(n,patch={})=>({AccountSid:route.twilioAccountSid,CallSid:sid("CA",n),From:caller,To:route.ingressNumber,Direction:"inbound",...patch});
const conv=n=>"conv_direct"+String(n).padStart(4,"0");
const post=(n,p={},d={})=>({agent_id:route.agentId,conversation_id:conv(n),metadata:{phone_call:{type:"twilio",direction:"inbound",call_sid:sid("CA",n),stream_sid:sid("MZ",n),agent_number:route.ingressNumber,external_number:caller,...p}},...d});
const twiml='<Response><Connect><Stream url="wss://api.elevenlabs.io/test"/></Connect></Response>';
const scope=(n,patch={})=>({accountId:A,locationId:L,callSid:sid("CA",n),...patch});
const good={reviewed:true,resolved:false,urgent:false,outstandingIntent:true,declined:false,callbackRequested:true};
const schema=f=>readFileSync(join(__dirname,"../sql",f+".sql"),"utf8");

test("direct lifecycle and shared decision evidence, isolated PostgreSQL",async t=>{
 const db=new PGlite();
 try{
 await db.exec("create role anon; create role authenticated; create role service_role bypassrls; create table clinic_accounts(id uuid primary key); create table clinic_locations(id uuid not null,account_id uuid not null,unique(id,account_id));");
 await db.query("insert into clinic_accounts values($1),($2)",[A,B]);
 await db.query("insert into clinic_locations values($1,$2),($3,$4)",[L,A,M,B]);
 for(const f of ["clinic-missed-call-lifecycle","clinic-missed-call-direct-identity","clinic-missed-call-facts","clinic-missed-call-booking-links","clinic-eci-voice-evidence","clinic-missed-call-sms-settings","clinic-recovery-sms-permissions"])await db.exec(schema(f));
 const make=()=>createDirectIdentityStore({db,route,enabled:true});
 const register=async n=>{
   const s=make(),c=await s.claimAuthenticatedInbound(body(n));assert.equal(c.status,"claimed");
   assert.equal((await s.completeRegistration(body(n),c.claimId,{status:"registered",callSid:sid("CA",n),twiml})).status,"registered");
 };
 // One existing direct record before integration proves backfill.
 await register(1);await make().observeAuthenticatedPostCall(post(1));
 await db.exec(schema("clinic-missed-call-direct-lifecycle"));
 const pstn=createMissedCallLifecycle({db,twilioAccountSid:route.twilioAccountSid});
 const row=async n=>(await db.query("select * from public.clinic_missed_call_lifecycle where root_call_sid=$1",[sid("CA",n)])).rows[0];
 const record=async(n,event,outcome=good)=>(await db.query("select public.record_eci_voice_evidence($1,$2,$3,$4,$5,'v1','fixture',$6::jsonb) as id",[A,L,sid("CA",n),conv(n),event,JSON.stringify(outcome)])).rows[0].id;
 const link=async(n,ref)=>(await db.query("select public.link_missed_call_booking($1,$2,$3,$4,'eden',$5,'fixture') as linked",[A,L,sid("CA",n),conv(n),ref])).rows[0].linked;
 const provider=async i=>({...i,verified:true,bookingSource:"eden",status:"confirmed"});
 const audit=async i=>({...i,verified:true,exhaustive:true,noConfirmedBooking:true,pendingBooking:false});
 const createReader=(enabled=true,providers={eden:provider})=>createDatabaseMissedCallEvidenceReader({db,enabledCountries:["TH"],directIdentityEnabled:enabled,
 booking:createMissedCallBookingSource({db,providers,auditCoverage:audit}),conversation:createEciVoiceEvidenceSource({db,interpreterVersion:"v1"})});
 const evaluator=providers=>createUnifiedRecoveryEvaluator({db,directIdentityEnabled:true,enabledCountries:["TH"],bookingProviders:providers,auditCoverage:audit,interpreterVersion:"v1"});
 const observe=n=>make().observeAuthenticatedPostCall(post(n));
 await t.test("backfill and migration replay preserve canonical direct identity without a child leg",async()=>{
   const before=await row(1);
   assert.equal(before.ai_call_sid,null);assert.equal(before.ai_number,route.ingressNumber);assert.equal(before.conversation_id,conv(1));assert.ok(before.direct_identity_id);
   await db.exec(schema("clinic-missed-call-direct-lifecycle"));
   assert.equal((await row(1)).id,before.id);
 });
 await t.test("default-off reader cannot authorize direct correlation; opt-in reads exact binding",async()=>{
   const off=await createReader(false)(scope(1));assert.equal(off.input.call.correlatedAndAuthenticated,null);
   const on=await createReader()(scope(1));assert.equal(on.status,"read");assert.equal(on.identity.connectionMode,"direct");assert.equal(on.identity.aiCallSid,null);assert.equal(on.identity.streamSid,sid("MZ",1));assert.equal(on.input.call.correlatedAndAuthenticated,true);assert.equal(on.input.call.terminal,null);assert.ok(on.unavailable.includes("direct_call_facts"));
 });
 await t.test("claim reserves canonical root and registration alone cannot correlate",async()=>{
   const c=await make().claimAuthenticatedInbound(body(2));assert.equal(c.status,"claimed");assert.ok((await row(2)).direct_identity_id);
   assert.equal((await createReader()(scope(2))).reason,"direct_identity_unverified");
   assert.equal(await record(2,"early"),null);assert.equal(await link(2,"early"),false);
   assert.equal((await make().completeRegistration(body(2),c.claimId,{status:"registered",callSid:sid("CA",2),twiml})).status,"registered");
   assert.equal((await createReader()(scope(2))).reason,"direct_identity_unverified");
   assert.equal((await observe(2)).status,"matched_observation");
   assert.equal((await observe(2)).replay,true);assert.equal((await row(2)).conversation_id,conv(2));
 });
 await t.test("real permission, suppression, booking and semantic sources share direct lifecycle",async()=>{
   await db.query("insert into public.clinic_missed_call_sms_settings(account_id,location_id,country,approved_clinic_name,template_version,enabled,approval_reference,approved_until) values($1,$2,'TH','Fixture Clinic','TH-v1',true,'fixture',now()+interval '1 day')",[A,L]);
   await db.query("insert into public.clinic_recovery_sms_permissions(account_id,location_id,phone,permitted,evidence_reference,valid_until) values($1,$2,$3,true,'fixture',now()+interval '1 day')",[A,L,caller]);
   assert.equal(await link(2,"booking-2"),true);assert.equal(await link(2,"booking-2"),false);
   assert.ok(await record(2,"event-2",{...good,resolved:true,outstandingIntent:false,callbackRequested:false}));
   const r=await createReader()(scope(2));assert.equal(r.input.clinic.enabled,true);assert.equal(r.input.contact.permitted,true);assert.equal(r.input.booking.confirmed,true);assert.equal(r.input.conversation.resolved,true);
   const result=await evaluator({eden:provider})(scope(2));assert.equal(result.status,"preview");assert.equal(result.decision.sms.decision,"skip");
   await db.query("insert into public.clinic_recovery_sms_suppressions(account_id,phone,evidence_reference) values($1,$2,'fixture')",[A,caller]);
   assert.equal((await createReader()(scope(2))).input.contact.optedOut,true);
   await db.query("delete from public.clinic_recovery_sms_suppressions where account_id=$1",[A]);
 });
 await t.test("verified direct identity is not call completion or SMS permission",async()=>{
   await register(3);await observe(3);assert.ok(await record(3,"event"));assert.equal(await link(3,"cancelled"),true);
   // Even legacy call facts cannot be misinterpreted as direct root facts.
   const l=await row(3);
   for(const [fact,value] of [["terminal",true],["missed",true],["fallbackPending",false],["staffAnswered",false]])
     await db.query("insert into public.clinic_missed_call_facts(lifecycle_id,fact,value,source,event_key) values($1,$2,$3,'twilio_verified','fixture')",[l.id,fact,value]);
   const cancelled=async i=>({...i,verified:true,bookingSource:"eden",status:"cancelled"});
   const r=await createReader(true,{eden:cancelled})(scope(3));assert.equal(r.input.booking.confirmed,false);assert.equal(r.input.conversation.callbackRequested,true);assert.equal(r.input.call.correlatedAndAuthenticated,true);assert.equal(r.input.call.missed,null);assert.equal(r.input.call.terminal,null);
   assert.notEqual((await evaluator({eden:cancelled})(scope(3))).decision.sms.decision,"send");
 });
 await t.test("unverified scope, tampered stream or caller cannot read, link or record",async()=>{
   assert.equal((await createReader()(scope(2,{accountId:B,locationId:M}))).status,"hold");
   const i=(await createReader()(scope(2))).identity;
   const voice=createEciVoiceEvidenceSource({db,interpreterVersion:"v1"});
   const booking=createMissedCallBookingSource({db,providers:{eden:provider}});
   for(const patch of [{caller:"+66899999999"},{streamSid:sid("MZ",99)},{twilioAccountSid:sid("AC",99)},{accountId:B,locationId:M}]){
     assert.equal((await voice({...i,...patch})).value.reviewed,null);
     assert.equal((await booking({...i,...patch})).value.confirmed,null);
   }
 });
 await t.test("PSTN and direct roots, legs, and conversation identifiers cannot be reused",async()=>{
   assert.equal((await pstn.inbound(body(2),pstnRoute)).status,"hold");
   assert.equal((await pstn.inbound(body(2),{...route,aiNumber:route.ingressNumber})).status,"hold");
   assert.equal((await pstn.inbound(body(4),pstnRoute)).status,"recorded");
   assert.equal((await make().claimAuthenticatedInbound(body(4))).status,"hold");
   assert.equal((await pstn.aiResult(body(4,{DialCallSid:sid("CA",2)}),pstnRoute)).status,"hold");
   assert.equal((await pstn.aiResult(body(4,{DialCallSid:sid("CA",40)}),pstnRoute)).status,"recorded");
   assert.equal((await make().claimAuthenticatedInbound(body(40))).status,"hold");
   const pstnData=id=>({agent_id:route.agentId,conversation_id:id,metadata:{phone_call:{direction:"inbound",agent_number:pstnRoute.aiNumber,external_number:caller}}});
   assert.equal((await pstn.conversation(pstnData(conv(2)),sid("CA",40),pstnRoute)).status,"hold");
   assert.equal((await pstn.conversation(pstnData("conv_pstn0001"),sid("CA",40),pstnRoute)).status,"recorded");
   await register(5);assert.equal((await make().observeAuthenticatedPostCall(post(5,{}, {conversation_id:"conv_pstn0001"}))).reason,"conflicting_observation");
   assert.equal((await createReader()(scope(5))).reason,"direct_identity_unverified");
   assert.equal((await row(4)).conversation_id,"conv_pstn0001");
   assert.equal((await createReader()(scope(4))).input.call.correlatedAndAuthenticated,true);
 });
 await t.test("direct root cannot take fabricated PSTN dial facts",async()=>{
   const observer=createMissedCallFactObserver({db,twilioAccountSid:route.twilioAccountSid});
   const event={path:"/voice/staff-result",aiNumber:route.ingressNumber,body:body(2,{DialCallSid:sid("CA",99),DialCallStatus:"busy"})};
   assert.equal((await observer(event,{...route,aiNumber:route.ingressNumber})).status,"hold");
 });
 await t.test("conflict invalidates direct readers and subsequent writes, including mid-read",async()=>{
   await register(6);await observe(6);await link(6,"booking");
   const changed=async i=>{await make().observeAuthenticatedPostCall(post(6,{stream_sid:sid("MZ",66)}));return provider(i);};
   const r=await createReader(true,{eden:changed})(scope(6));assert.equal(r.reason,"direct_identity_changed");
   assert.equal((await createReader()(scope(6))).reason,"direct_identity_unverified");
   assert.equal(await record(6,"after-conflict"),null);assert.equal(await link(6,"after-conflict"),false);
   assert.equal((await make().readCorrelation(sid("CA",6))).reason,"conflicting_observation");
 });
 await t.test("view role grants are server only; server role can still claim, bind and read",async()=>{
   for(const role of ["anon","authenticated"]){await db.exec("set role "+role);try{
     await assert.rejects(db.query("select * from public.clinic_missed_call_verified_direct_bindings"),e=>e.code==="42501");
     await assert.rejects(db.query("select public.record_eci_voice_evidence(null,null,null,null,null,null,null,null)"),e=>e.code==="42501");
   }finally{await db.exec("reset role");}}
   await db.exec("set role service_role");try{await register(7);await observe(7);
     assert.equal((await createReader()(scope(7))).input.call.correlatedAndAuthenticated,true);
   }finally{await db.exec("reset role");}
 });
 }finally{await db.close();}
});
