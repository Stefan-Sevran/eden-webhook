import {PGlite} from '@electric-sql/pglite';
import fs from 'node:fs';
import assert from 'node:assert/strict';
const db=new PGlite();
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
 const record=async(values)=>(await db.query('select public.record_test_rescue_payment($1,$2,$3,$4,$5,$6,$7,$8,$9) as result',values)).rows[0].result;
 const state=async i=>(await db.query("select status,(select count(*)::int from clinic_rescue_payment_evidence e where e.report_id=i.report_id) as evidence from clinic_rescue_invoices i where report_id=$1",[ids[i]])).rows[0];
 await assert.rejects(db.query("update clinic_rescue_invoices set status='paid' where report_id=$1",[ids[0]]),/Matching payment evidence required/);
 assert.deepEqual(await state(0),{status:'open',evidence:0});
 for(const [index,value] of [[2,l],[3,a],[4,'in_wrong'],[5,'cus_wrong'],[6,900001],[7,'THB']]){
  const wrong=args(0);wrong[index]=value;assert.equal(await record(wrong),'mismatch');
 }
 for(const [index,value] of [[0,'invalid'],[8,null],[8,new Date(Date.now()+3600000).toISOString()]]){
  const wrong=args(0);wrong[index]=value;await assert.rejects(record(wrong),/Invalid payment evidence/);
 }
 assert.deepEqual(await state(0),{status:'open',evidence:0});
 assert.equal(await record(args(0)),'paid');
 assert.equal(await record(args(0)),'existing');
 assert.equal(await record(args(0,'evt_replay')),'existing');
 assert.deepEqual(await state(0),{status:'paid',evidence:1});
 const evidence=(await db.query('select * from clinic_rescue_payment_evidence')).rows[0];
 assert.equal(evidence.event_id,'evt_test0');
 assert.equal(Number(evidence.amount_minor),900000);
 assert.equal(new Date(evidence.paid_at).toISOString(),paidAt);
 assert.ok(evidence.reconciled_at);
 await assert.rejects(record(args(1,'evt_test0')),/Payment event identity conflict/);
 assert.deepEqual(await state(1),{status:'open',evidence:0});
 // Inject a failure after evidence insertion, during the paid-state update.
 await db.exec(`reset role;
 create function public.test_fail_paid() returns trigger language plpgsql as $$
 begin if new.status='paid' then raise exception 'Injected paid update failure'; end if; return new; end $$;
 create trigger zz_test_fail_paid before update on public.clinic_rescue_invoices for each row execute function public.test_fail_paid();
 set role service_role;`);
 await assert.rejects(record(args(1)),/Injected paid update failure/);
 assert.deepEqual(await state(1),{status:'open',evidence:0});
 await db.exec('reset role; drop trigger zz_test_fail_paid on public.clinic_rescue_invoices; drop function public.test_fail_paid(); set role service_role;');
 assert.equal(await record(args(1)),'paid');
 assert.deepEqual(await state(1),{status:'paid',evidence:1});
 const replay=await Promise.all(Array.from({length:10},()=>record(args(2))));
 assert.equal(replay.filter(x=>x==='paid').length,1);
 assert.equal(replay.filter(x=>x==='existing').length,9);
 assert.deepEqual(await state(2),{status:'paid',evidence:1});
 await assert.rejects(db.exec("update clinic_rescue_payment_evidence set event_id='evt_changed'"),/permission denied/);
 await assert.rejects(db.exec('delete from clinic_rescue_payment_evidence'),/permission denied/);
 for(const role of ['authenticated','anon']){
  await db.exec('reset role; set role '+role);
  await assert.rejects(record(args(3)),/permission denied/);
  await assert.rejects(db.exec('select * from clinic_rescue_payment_evidence'),/permission denied/);
 }
 await db.exec('reset role; set role service_role');
 assert.deepEqual(await state(3),{status:'open',evidence:0});
 console.log('PASS R6.2 atomic payment evidence, rollback, event conflicts, replay, identity checks and access restrictions');
} finally {await db.close();}
