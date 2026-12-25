"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {PGlite}=require("@electric-sql/pglite");
const {readFileSync}=require("node:fs"),{join}=require("node:path");
const {validateSemanticOutcome}=require("../eci/semantic-outcome");
const {createEciVoiceEvidenceSource}=require("../missed-call-eci-voice-source");
const {createMissedCallAppointmentReader}=require("../missed-call-appointment-reader");
const {createMissedCallBookingSource}=require("../missed-call-booking-source");
const {createMissedCallEvidenceReader}=require("../missed-call-evidence-reader");
const good={reviewed:true,resolved:false,urgent:false,outstandingIntent:true,declined:false,callbackRequested:true};
const A="00000000-0000-4000-8000-000000000001",L="00000000-0000-4000-8000-000000000002",B="00000000-0000-4000-8000-000000000003",M="00000000-0000-4000-8000-000000000004";
const i={accountId:A,locationId:L,callSid:"CA"+"1".repeat(32),aiCallSid:"CA"+"2".repeat(32),twilioAccountSid:"AC"+"1".repeat(32),caller:"+66833333333",conversationId:"conv_test1"};
for(const [name,input,status] of [
 ["valid callback",good,"validated"],
 ["null response",null,"hold"],
 ["array response",[],"hold"],
 ["missing field",{...good,urgent:undefined},"hold"],
 ["string boolean",{...good,urgent:"false"},"hold"],
 ["unknown field value",{...good,urgent:null},"hold"],
 ["unreviewed",{...good,reviewed:false},"hold"],
 ["resolved with active intent",{...good,resolved:true},"hold"],
 ["declined with callback",{...good,declined:true},"hold"],
 ["callback without outstanding intent",{...good,outstandingIntent:false},"hold"],
 ["callback with unknown outstanding intent",{...good,outstandingIntent:null},"hold"],
 ["resolved inquiry",{...good,resolved:true,outstandingIntent:false,callbackRequested:false},"validated"]
])test("ECI "+name,()=>assert.equal(validateSemanticOutcome(input).status,status));
test("ECI preserves urgent signal on incomplete review",()=>assert.equal(validateSemanticOutcome({...good,reviewed:false,urgent:true}).urgentStaffReview,true));
test("ECI and booking persistent evidence",async t=>{
 const db=new PGlite();
 try{
 await db.exec("create role anon; create role authenticated; create role service_role bypassrls; create table clinic_accounts(id uuid primary key); create table clinic_locations(id uuid not null,account_id uuid not null,unique(id,account_id));");
 await db.query("insert into clinic_accounts values($1),($2)",[A,B]);
 await db.query("insert into clinic_locations values($1,$2),($3,$4)",[L,A,M,B]);
 for(const f of ["clinic-missed-call-lifecycle.sql","clinic-missed-call-booking-links.sql","clinic-eci-voice-evidence.sql"])await db.exec(readFileSync(join(__dirname,"../sql",f),"utf8"));
 await db.query("insert into clinic_missed_call_lifecycle(account_id,location_id,twilio_account_sid,root_call_sid,ai_call_sid,conversation_id,caller,ingress_number,ai_number,agent_id) values($1,$2,$3,$4,$5,$6,$7,'+66811111111','+66822222222','agent_test123456')",[A,L,i.twilioAccountSid,i.callSid,i.aiCallSid,i.conversationId,i.caller]);
 const link=async(ref,identity=i)=>(await db.query("select link_missed_call_booking($1,$2,$3,$4,'eden',$5,'fixture') as linked",[identity.accountId,identity.locationId,identity.callSid,identity.conversationId,ref])).rows[0].linked;
 const record=async(event,outcome=good,version="v1",identity=i)=>(await db.query("select record_eci_voice_evidence($1,$2,$3,$4,$5,$6,'fixture',$7::jsonb) as id",[identity.accountId,identity.locationId,identity.callSid,identity.conversationId,event,version,JSON.stringify(outcome)])).rows[0].id;
 const provider=(status)=>async x=>({...x,verified:true,bookingSource:"eden",status});
 const reader=providers=>createMissedCallAppointmentReader({db,providers});
 const booking=(providers,auditCoverage)=>createMissedCallBookingSource({db,providers,auditCoverage});
 const voice=createEciVoiceEvidenceSource({db,interpreterVersion:"v1"});
 const audit=async x=>({...x,verified:true,exhaustive:true,noConfirmedBooking:true,pendingBooking:false});
 await t.test("empty links never prove no booking",async()=>assert.equal((await booking({},audit)(i)).value.confirmed,null));
 await t.test("wrong tenant cannot link",async()=>assert.equal(await link("a",{...i,accountId:B,locationId:M}),false));
 await t.test("wrong conversation cannot link",async()=>assert.equal(await link("a",{...i,conversationId:"conv_other"}),false));
 await t.test("valid link and replay",async()=>{assert.equal(await link("a"),true);assert.equal(await link("a"),false);});
 await t.test("multiple appointments",async()=>{assert.equal(await link("b"),true);assert.equal((await reader({eden:provider("confirmed")})(i)).appointments.length,2);});
 await t.test("wrong caller cannot read",async()=>assert.equal((await reader({eden:provider("confirmed")})({...i,caller:"+66844444444"})).appointments.length,0));
 await t.test("wrong tenant cannot read",async()=>assert.equal((await reader({eden:provider("confirmed")})({...i,accountId:B,locationId:M})).appointments.length,0));
 await t.test("provider identity mismatch",async()=>assert.equal((await reader({eden:async x=>({...await provider("confirmed")(x),accountId:B})})(i)).complete,false));
 await t.test("provider outage",async()=>assert.equal((await reader({eden:async()=>{throw Error("offline");}})(i)).complete,false));
 await t.test("verified confirmed booking",async()=>assert.deepEqual((await booking({eden:provider("confirmed")})(i)).value,{authoritative:true,confirmed:true}));
 for(const status of ["pending","not_found","cancelled"])await t.test(status+" without exhaustive evidence holds",async()=>assert.equal((await booking({eden:provider(status)})(i)).value.confirmed,null));
 await t.test("cancelled with exhaustive evidence",async()=>assert.deepEqual((await booking({eden:provider("cancelled")},audit)(i)).value,{authoritative:true,confirmed:false}));
 await t.test("wrong audit identity holds",async()=>assert.equal((await booking({eden:provider("cancelled")},async x=>({...await audit(x),accountId:B}))(i)).value.confirmed,null));
 await t.test("missing ECI evidence unknown",async()=>assert.equal((await voice(i)).value.reviewed,null));
 await t.test("wrong tenant cannot record",async()=>assert.equal(await record("bad",good,"v1",{...i,accountId:B,locationId:M}),null));
 await t.test("invalid JSON evidence rejected",async()=>await assert.rejects(record("bad",{...good,urgent:"false"}),e=>e.code==="23514"));
 await t.test("valid ECI evidence and replay",async()=>{assert.ok(await record("event1"));assert.equal(await record("event1"),null);assert.deepEqual((await voice(i)).value,good);});
 await t.test("wrong conversation cannot read ECI",async()=>assert.equal((await voice({...i,conversationId:"conv_other"})).value.reviewed,null));
 await t.test("experimental version not selected",async()=>{await record("event1",{...good,callbackRequested:false},"v2");assert.deepEqual((await voice(i)).value,good);});
 await t.test("consistent repeated interpretation",async()=>{await record("event2");assert.deepEqual((await voice(i)).value,good);});
 await t.test("composed reader uses booking and conversation sources",async()=>{const read=createMissedCallEvidenceReader({db,sources:{booking:booking({eden:provider("confirmed")}),conversation:voice}});const r=await read(i);assert.equal(r.input.booking.confirmed,true);assert.equal(r.input.conversation.callbackRequested,true);});
 await t.test("conflicting interpretations hold",async()=>{await record("event3",{...good,callbackRequested:false});assert.equal((await voice(i)).value.reviewed,null);});
 await t.test("historical urgency survives conflicts",async()=>{await record("event4",{...good,urgent:true},"v2");assert.equal((await voice(i)).value.urgent,true);});
 await t.test("database outage holds",async()=>{const broken={query:async()=>{throw Error("offline");}};assert.equal((await createEciVoiceEvidenceSource({db:broken,interpreterVersion:"v1"})(i)).value.reviewed,null);assert.equal((await createMissedCallBookingSource({db:broken})(i)).value.confirmed,null);});
 await t.test("unprivileged evidence access denied",async()=>{for(const role of ["anon","authenticated"]){await db.exec("set role "+role);try{for(const table of ["clinic_eci_voice_evidence","clinic_missed_call_booking_links"])await assert.rejects(db.query("select * from public."+table),e=>e.code==="42501");}finally{await db.exec("reset role");}}});
 }finally{await db.close();}
});
