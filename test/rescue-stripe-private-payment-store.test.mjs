import {PGlite} from '@electric-sql/pglite';
import fs from 'node:fs';
import privateStore from '../rescue-stripe-private-payment-store.js';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ecn-role-test-'));
let db=new PGlite(dir);
try {
 await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
 create table public.clinic_accounts(id uuid primary key);
 create table public.clinic_rescue_reports(id uuid primary key, account_id uuid not null, location_id uuid not null, kind text not null, approved_at timestamptz, snapshot jsonb not null, checkout_url text);
 grant select on public.clinic_rescue_reports to service_role;`);
 for(const file of ['rescue-stripe-billing-draft.sql','rescue-stripe-billing-hardening-draft.sql','rescue-stripe-payment-evidence-draft.sql'])
  await db.exec(fs.readFileSync(new URL('../sql/'+file,import.meta.url),'utf8'));
 const a='10000000-0000-4000-a000-000000000001',l='30000000-0000-4000-a000-000000000001';
 const ids=Array.from({length:4},(_,i)=>'20000000-0000-4000-a000-00000000000'+(i+1));
 await db.query('insert into clinic_accounts values ($1)',[a]);
 for(const id of ids) await db.query("insert into clinic_rescue_reports values ($1,$2,$3,'settlement',now(),$4,null)",[id,a,l,JSON.stringify({currency:'PHP',share_minor:900000})]);
 await db.exec('set role service_role');
 await db.query("insert into clinic_billing_customers values ($1,'test','billing@example.test','cus_test123')",[a]);
 for(const [i,id] of ids.entries()){
  await db.query("insert into clinic_rescue_invoices(report_id,environment,account_id,amount_minor,currency) values ($1,'test',$2,900000,'PHP')",[id,a]);
  await db.query("update clinic_rescue_invoices set stripe_invoice_id=$2,status='draft' where report_id=$1",[id,'in_test'+i]);
  await db.query("update clinic_rescue_invoices set status='open' where report_id=$1",[id]);
 }
 const paidAt=new Date().toISOString();
 const args=(i,event='evt_test'+i)=>[event,ids[i],a,l,'in_test'+i,'cus_test123',900000,'PHP',paidAt];
 const store=privateStore.createPrivatePaymentStore({query:(sql,args)=>db.query(sql,args)});
 const record=async(values)=>{const [event_id,report_id,account_id,location_id,stripe_invoice_id,stripe_customer_id,amount_minor,currency,paid_at]=values;
 return store.markPaid({environment:'test',event_id,report_id,account_id,location_id,stripe_invoice_id,stripe_customer_id,amount_minor,currency,paid_at});};
 await assert.rejects(store.markPaid({environment:'live'}),/Test environment required/);
 let calls=0;
 const broken=privateStore.createPrivatePaymentStore({query:async()=>{calls++;throw Error('Database unavailable');}});
 await assert.rejects(broken.markPaid({environment:'test'}),/Database unavailable/);
 assert.equal(calls,1);
 for(const rows of [[],[{result:'unexpected'}],[{result:'paid'},{result:'paid'}]]){
  const invalid=privateStore.createPrivatePaymentStore({query:async()=>({rows})});
  await assert.rejects(invalid.markPaid({environment:'test'}),/not confirmed/);
 }
 const state=async i=>(await db.query("select status,(select count(*)::int from clinic_rescue_payment_evidence e where e.report_id=i.report_id) as evidence from clinic_rescue_invoices i where report_id=$1",[ids[i]])).rows[0];
 await db.exec('reset role');
 await db.exec(fs.readFileSync(new URL('../sql/rescue-stripe-restricted-role-draft.sql',import.meta.url),'utf8'));
 await db.exec('create table public.fixture_patient_records(id integer); create table public.fixture_appointments(id integer); alter table public.clinic_rescue_reports enable row level security;');
 for(const role of ['anon','authenticated','service_role']){
  await db.exec('set role '+role);
  await assert.rejects(record(args(0)),/permission denied/);
  await db.exec('reset role');
 }
 await db.exec('set role ecn_billing_test');
 await assert.rejects(record(args(0)),/Restricted billing login required/);
 await db.exec('reset role; set session authorization ecn_billing_test');
 for(const sql of [
  'select * from public.clinic_rescue_invoices',
  'select * from public.clinic_billing_customers',
  'select * from public.clinic_rescue_reports',
  'select * from public.clinic_rescue_payment_evidence',
  'select * from public.fixture_patient_records',
  'update public.fixture_appointments set id=1',
  "update public.clinic_rescue_invoices set status='paid'",
  'insert into public.clinic_rescue_payment_evidence default values',
  'delete from public.clinic_rescue_payment_evidence',
  'set role ecn_billing_executor',
  'create table ecn_billing_private.unauthorized(id integer)'
 ]) await assert.rejects(db.exec(sql),/permission denied|must be member/);
 const wrong=args(0);wrong[6]=900001;assert.equal(await record(wrong),'mismatch');
 assert.equal(await record(args(0)),'paid');
 assert.equal(await record(args(0)),'existing');
 await assert.rejects(record(args(1,'evt_test0')),/Payment event identity conflict/);
 // Close the restricted session completely and reopen the same persisted database.
 await db.close();
 db=new PGlite(dir);
 await db.exec('set role service_role');
 assert.deepEqual(await state(0),{status:'paid',evidence:1});
 assert.deepEqual(await state(1),{status:'open',evidence:0});
 console.log('PASS R6.3.2.4c private adapter, restricted reconciliation, persistence and fail-closed behavior');
} finally {try {await db.close();} finally {fs.rmSync(dir,{recursive:true,force:true});}}
