import {PGlite} from '@electric-sql/pglite';
import assert from 'node:assert/strict';
import plan from '../rescue-stripe-staging-plan.js';
const {buildStagingProvisioningPlan,STAGING_PROJECT}=plan;
for(const id of [undefined,null,'production','eden-operations-staging','',STAGING_PROJECT+'x']) assert.throws(()=>buildStagingProvisioningPlan(id),/Only the Eden staging project/);
const {sql}=buildStagingProvisioningPlan(STAGING_PROJECT);
const fixture=`create role anon; create role authenticated; create role service_role bypassrls;
 create table public.clinic_accounts(id uuid primary key);
 create table public.clinic_rescue_reports(id uuid primary key, account_id uuid not null, location_id uuid not null, kind text not null, approved_at timestamptz, snapshot jsonb not null, checkout_url text);
 grant select on public.clinic_rescue_reports to service_role;
 alter table public.clinic_rescue_reports enable row level security;`;
const db=new PGlite();
const count=async()=>(await db.query("select count(*)::int as n from pg_roles where rolname in ('ecn_billing_test','ecn_billing_executor')")).rows[0].n;
const exists=async()=>(await db.query("select to_regclass('public.clinic_rescue_invoices') is not null as present")).rows[0].present;
try {
 await assert.rejects(db.exec(sql),/Missing prerequisite tables/);
 await db.exec('rollback');
 await db.exec(fixture);
 const broken=sql.replace(/commit;\s*$/i,"select 1/0; commit;");
 assert.notEqual(broken,sql);
 await assert.rejects(db.exec(broken),/division by zero/);
 await db.exec('rollback');
 assert.equal(await count(),0);
 assert.equal(await exists(),false);
 const unsafeCases=[
 ["alter table public.clinic_rescue_invoices disable row level security;",/Billing RLS missing/],
 ["grant select on public.clinic_rescue_invoices to authenticated;",/Unexpected billing table access/],
 ["grant select(amount_minor) on public.clinic_rescue_invoices to ecn_billing_test;",/Unexpected billing table access/],
 ["alter role ecn_billing_test login;",/Unsafe billing roles/],
 ["grant ecn_billing_executor to ecn_billing_test;",/Unexpected executor membership/],
 ["grant usage on schema ecn_billing_private to anon;",/Unexpected private function access/],
 ["revoke execute on function ecn_billing_private.record_test_rescue_payment(text,uuid,uuid,uuid,text,text,bigint,text,timestamptz) from ecn_billing_test;",/Missing billing function access/]
 ];
 for(const [injection,expected] of unsafeCases){
  const unsafe=sql.replace("do $security$",()=>injection+"\ndo $security$");
  assert.notEqual(unsafe,sql);
  await assert.rejects(db.exec(unsafe),expected);
  await db.exec('rollback');
  assert.equal(await count(),0);
  assert.equal(await exists(),false);
 }
 // Inject grants immediately before the refined membership assertion.
 const membershipCases=[
 "grant ecn_billing_executor to postgres with set true, inherit false;",
 "grant ecn_billing_executor to postgres with set false, inherit true;",
 "grant ecn_billing_executor to postgres with admin true, set false, inherit false;",
 "grant ecn_billing_executor to ecn_billing_test with set false, inherit false;"
 ];
 for(const injection of membershipCases){
  const unsafe=sql.replace(" if exists(select 1 from pg_auth_members",()=> " "+injection+"\n if exists(select 1 from pg_auth_members");
  assert.notEqual(unsafe,sql);
  await assert.rejects(db.exec(unsafe),/Unexpected executor membership remains/);
  await db.exec('rollback');
  assert.equal(await count(),0);
  assert.equal(await exists(),false);
 }
 await db.exec(sql);
 assert.equal(await count(),2);
 assert.equal(await exists(),true);
 const memberships=await db.query("select count(*)::int as n from pg_auth_members m join pg_roles r on r.oid=m.roleid join pg_roles u on u.oid=m.member where r.rolname='ecn_billing_executor' and u.rolname=current_user");
 assert.equal(memberships.rows[0].n,0,"Temporary administrator membership must be removed");
 const ownership=await db.query("select r.rolname as owner from pg_proc p join pg_namespace n on n.oid=p.pronamespace join pg_roles r on r.oid=p.proowner where n.nspname='ecn_billing_private' and p.proname='record_test_rescue_payment'");
 assert.deepEqual(ownership.rows,[{owner:'ecn_billing_executor'}]);
 const account='10000000-0000-4000-a000-000000000001';
 const report='20000000-0000-4000-a000-000000000001';
 await db.query('insert into clinic_accounts values ($1)',[account]);
 await db.query("insert into clinic_rescue_reports values ($1,$2,$2,'settlement',now(),$3,null)",[report,account,JSON.stringify({currency:'PHP',share_minor:900000})]);
 await assert.rejects(db.query("insert into clinic_billing_customers(account_id,environment,billing_email) values ($1,'live','billing@example.test')",[account]),/staging_customer_test_only/);
 await db.query("insert into clinic_billing_customers(account_id,environment,billing_email) values ($1,'test','billing@example.test')",[account]);
 await assert.rejects(db.query("insert into clinic_rescue_invoices(report_id,environment,account_id,amount_minor,currency) values ($1,'live',$2,900000,'PHP')",[report,account]),/staging_invoice_test_only/);
 await db.query("insert into clinic_rescue_invoices(report_id,environment,account_id,amount_minor,currency) values ($1,'test',$2,900000,'PHP')",[report,account]);
 const liveRows=await db.query("select (select count(*) from clinic_billing_customers where environment='live')+(select count(*) from clinic_rescue_invoices where environment='live') as n");
 assert.equal(Number(liveRows.rows[0].n),0);
 await db.exec('set role service_role');
 try {
  await assert.rejects(db.query("select public.record_test_rescue_payment($1,$2,$3,$3,$4,$5,$6,$7,now())",['evt_fixture',report,account,'in_fixture','cus_fixture',900000,'PHP']),/permission denied/);
  await assert.rejects(db.query("insert into public.clinic_rescue_payment_evidence(environment,event_id,report_id,stripe_invoice_id,stripe_customer_id,amount_minor,currency,paid_at) values ('test',$1,$2,$3,$4,900000,'PHP',now())",['evt_fixture',report,'in_fixture','cus_fixture']),/permission denied/);
  await db.query("update public.clinic_rescue_invoices set stripe_invoice_id='in_fixture',status='draft' where report_id=$1",[report]);
  await db.query("update public.clinic_rescue_invoices set status='open' where report_id=$1",[report]);
  await assert.rejects(db.query("update public.clinic_rescue_invoices set status='paid' where report_id=$1",[report]),/Matching payment evidence required/);
  const state=await db.query("select status from public.clinic_rescue_invoices where report_id=$1",[report]);
  assert.equal(state.rows[0].status,'open');
 } finally {await db.exec('reset role');}



 await assert.rejects(db.exec(sql),/Billing objects already exist/);
 await db.exec('rollback');
 assert.equal(await count(),2);
 assert.equal(await exists(),true);
 console.log('PASS R6.3.2.5a.3.2 staging plan, target rejection, atomic rollback, duplicate rejection seven security failures executor membership cleanup test-only records legacy bypass rejection and four membership rejection cases');
} finally {await db.close();}
