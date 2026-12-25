const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { PGlite } = require("@electric-sql/pglite");
const A="00000000-0000-4000-8000-000000000001", B="00000000-0000-4000-8000-000000000002";
const L="00000000-0000-4000-8000-000000000003", M="00000000-0000-4000-8000-000000000004";
const sid=n=>"CA"+n.toString(16).padStart(32,"0");
const migration=readFileSync(join(__dirname,"../sql/clinic-missed-call-sms.sql"),"utf8");
test("SMS ledger database constraints and claims", async t=>{
 const db=new PGlite();
 try {
 await db.exec("create role anon; create role authenticated; create role service_role bypassrls; create table public.clinic_locations(id uuid not null, account_id uuid not null, unique(id,account_id));");
 await db.query("insert into clinic_locations values ($1,$2),($3,$4)",[L,A,M,B]);
 await db.exec(migration);
 const claim=async (n,a=A,l=L,c="TH")=>(await db.query("select public.claim_clinic_missed_call_sms($1,$2,$3,$4) as id",[a,l,sid(n),c])).rows[0].id;
 await t.test("first claim succeeds and repeat is suppressed",async()=>{
 assert.ok(await claim(1)); assert.equal(await claim(1),null);
 });
 await t.test("parallel submissions yield one claim on local engine",async()=>{
 const ids=await Promise.all(Array.from({length:20},()=>claim(2)));
 assert.equal(ids.filter(Boolean).length,1);
 });
 await t.test("cross-tenant location rejected and existing call cannot be reclaimed",async()=>{
 await assert.rejects(claim(3,A,M),e=>e.code==="23503");
 assert.equal(await claim(1,B,M),null);
 });
 await t.test("independent calls and markets allowed",async()=>{
 assert.ok(await claim(4,B,M,"PH")); assert.ok(await claim(5));
 await assert.rejects(claim(6,A,L,"US"),e=>e.code==="23514");
 });
 await t.test("delivery constraints and unique provider SID",async()=>{
 const sm="SM"+"a".repeat(32);
 await assert.rejects(db.query("update clinic_missed_call_sms set state='delivered' where call_sid=$1",[sid(1)]),e=>e.code==="23514");
 await db.query("update clinic_missed_call_sms set state='accepted',message_sid=$1 where call_sid=$2",[sm,sid(1)]);
 await assert.rejects(db.query("update clinic_missed_call_sms set message_sid=$1 where call_sid=$2",[sm,sid(2)]),e=>e.code==="23505");
 await db.query("update clinic_missed_call_sms set state='delivered' where call_sid=$1",[sid(1)]);
 assert.equal(await claim(1),null);
 });
 await t.test("migration rerun preserves claims",async()=>{
 await db.exec(migration); assert.equal(await claim(1),null);
 });
 await t.test("anonymous and authenticated roles cannot read or claim",async()=>{
 for(const role of ["anon","authenticated"]){
 await db.exec("set role "+role);
 try{
 await assert.rejects(db.query("select * from clinic_missed_call_sms"),e=>e.code==="42501");
 await assert.rejects(claim(7),e=>e.code==="42501");
 }finally{await db.exec("reset role");}
 }
 });
 await t.test("service role can claim",async()=>{
 await db.exec("set role service_role");
 try{assert.ok(await claim(8)); assert.equal(await claim(8),null);}
 finally{await db.exec("reset role");}
 });
 } finally {await db.close();}
});
