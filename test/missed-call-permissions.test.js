"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {PGlite}=require("@electric-sql/pglite");
const {readFileSync}=require("node:fs"),{join}=require("node:path");
const {createSmsPermissionSources,createDatabaseMissedCallEvidenceReader}=require("../missed-call-permission-sources");
const A="00000000-0000-4000-8000-000000000001",L="00000000-0000-4000-8000-000000000002",B="00000000-0000-4000-8000-000000000003",M="00000000-0000-4000-8000-000000000004";
const AC="AC"+"1".repeat(32),CA="CA"+"1".repeat(32),phone="+66833333333";
const identity={accountId:A,locationId:L,callSid:CA,twilioAccountSid:AC,caller:phone};
test("persistent SMS configuration and permissions",async t=>{
 const db=new PGlite();
 try{
 await db.exec("create role anon; create role authenticated; create role service_role bypassrls; create table clinic_accounts(id uuid primary key); create table clinic_locations(id uuid not null,account_id uuid not null,unique(id,account_id));");
 await db.query("insert into clinic_accounts values($1),($2)",[A,B]);
 await db.query("insert into clinic_locations values($1,$2),($3,$2)",[L,A,M]);
 for(const f of ["clinic-missed-call-lifecycle.sql","clinic-missed-call-facts.sql","clinic-missed-call-sms-settings.sql","clinic-recovery-sms-permissions.sql"])await db.exec(readFileSync(join(__dirname,"../sql",f),"utf8"));
 await db.query("insert into clinic_missed_call_lifecycle(account_id,location_id,twilio_account_sid,root_call_sid,caller,ingress_number,ai_number,agent_id) values($1,$2,$3,$4,$5,'+66811111111','+66822222222','agent_test123456')",[A,L,AC,CA,phone]);
 const s=createSmsPermissionSources({db,enabledCountries:["TH"]});
 const settings="public.clinic_missed_call_sms_settings",permissions="public.clinic_recovery_sms_permissions";
 await t.test("missing settings and permission fail closed",async()=>{assert.equal((await s.clinic(identity)).value.enabled,false);assert.equal((await s.contact(identity)).value.permitted,null);});
 await t.test("settings default disabled",async()=>{await db.query("insert into "+settings+"(account_id,location_id,country,approved_clinic_name,template_version) values($1,$2,'TH','Smile Dental Clinic','TH-v1')",[A,L]);assert.equal((await s.clinic(identity)).value.enabled,false);});
 await t.test("activation requires approval",async()=>{await assert.rejects(db.query("update "+settings+" set enabled=true"),e=>e.code==="23514");await db.query("update "+settings+" set enabled=true,approval_reference='test approval',approved_until=now()+interval '1 day'");assert.equal((await s.clinic(identity)).value.enabled,true);});
 await t.test("market disabled and expired approval block",async()=>{assert.equal((await createSmsPermissionSources({db}).clinic(identity)).value.enabled,false);await db.query("update "+settings+" set approved_until=now()-interval '1 day'");assert.equal((await s.clinic(identity)).value.enabled,false);await db.query("update "+settings+" set approved_until=now()+interval '1 day'");});
 await t.test("country mismatch and incorrect template block",async()=>{await assert.rejects(db.query("update "+settings+" set template_version='PH-v1'"),e=>e.code==="23514");await db.query("update "+settings+" set country='PH',template_version='PH-v1'");assert.equal((await createSmsPermissionSources({db,enabledCountries:["PH"]}).clinic(identity)).value.enabled,false);await db.query("update "+settings+" set country='TH',template_version='TH-v1'");});
 await t.test("permission from another location is not inherited",async()=>{await db.query("insert into "+permissions+"(account_id,location_id,phone,permitted,evidence_reference,valid_until) values($1,$2,$3,true,'fixture',now()+interval '1 day')",[A,M,phone]);assert.equal((await s.contact(identity)).value.permitted,null);});
 await t.test("valid explicit permission and expiry",async()=>{await db.query("insert into "+permissions+"(account_id,location_id,phone,permitted,evidence_reference,valid_until) values($1,$2,$3,true,'fixture',now()+interval '1 day')",[A,L,phone]);assert.equal((await s.contact(identity)).value.permitted,true);await db.query("update "+permissions+" set recorded_at=now()-interval '2 days',valid_until=now()-interval '1 day' where location_id=$1",[L]);assert.equal((await s.contact(identity)).value.permitted,null);});
 await t.test("explicit denial and account suppression override permission",async()=>{await db.query("update "+permissions+" set permitted=false where location_id=$1",[L]);assert.equal((await s.contact(identity)).value.permitted,false);await db.query("update "+permissions+" set permitted=true,valid_until=now()+interval '1 day' where location_id=$1",[L]);await db.query("insert into clinic_recovery_sms_suppressions(account_id,phone,evidence_reference) values($1,$2,'fixture optout')",[A,phone]);assert.deepEqual((await s.contact(identity)).value,{optedOut:true,permitted:false});});
 await t.test("wrong tenant or caller cannot retrieve permission",async()=>{await assert.rejects(s.contact({...identity,accountId:B}));await assert.rejects(s.contact({...identity,caller:"+66844444444"}));assert.equal((await s.clinic({...identity,accountId:B})).value.enabled,false);});
 await t.test("unprivileged roles cannot read permission or settings",async()=>{for(const role of ["anon","authenticated"]){await db.exec("set role "+role);try{for(const table of [settings,permissions,"public.clinic_recovery_sms_suppressions"])await assert.rejects(db.query("select * from "+table),e=>e.code==="42501");}finally{await db.exec("reset role");}}});
 await t.test("composed reader preserves suppression and missing evidence",async()=>{const read=createDatabaseMissedCallEvidenceReader({db,enabledCountries:["TH"]});const r=await read(identity);assert.equal(r.input.clinic.enabled,true);assert.equal(r.input.contact.optedOut,true);assert.equal(r.input.contact.permitted,false);assert.equal(r.input.booking.confirmed,null);assert.equal(r.input.call.terminal,null);});
 await t.test("source database outage cannot authorize",async()=>{const broken=createSmsPermissionSources({db:{query:async()=>{throw Error("offline");}},enabledCountries:["TH"]});await assert.rejects(broken.contact(identity));await assert.rejects(broken.clinic(identity));});
 }finally{await db.close();}
});
