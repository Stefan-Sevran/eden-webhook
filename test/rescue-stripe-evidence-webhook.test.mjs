import {PGlite} from '@electric-sql/pglite';
import Stripe from 'stripe';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import integration from '../rescue-stripe-evidence-webhook.js';
const {reconcileTestPaymentWithEvidence,createEvidencePaymentStore}=integration;
// Synthetic credentials generated locally; no external Stripe calls.
const db=new PGlite(),stripe=new Stripe('sk_test_'+randomBytes(16).toString('hex')),secret='whsec_'+randomBytes(32).toString('hex');
try {
 await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
 create table public.clinic_accounts(id uuid primary key);
 create table public.clinic_rescue_reports(id uuid primary key, account_id uuid not null, location_id uuid not null, kind text not null, approved_at timestamptz, snapshot jsonb not null, checkout_url text);
 grant select on public.clinic_rescue_reports to service_role;`);
 for(const file of ['rescue-stripe-billing-draft.sql','rescue-stripe-billing-hardening-draft.sql','rescue-stripe-payment-evidence-draft.sql'])
  await db.exec(fs.readFileSync(new URL('../sql/'+file,import.meta.url),'utf8'));
 const a='10000000-0000-4000-a000-000000000001',l='30000000-0000-4000-a000-000000000001';
 const ids=['20000000-0000-4000-a000-000000000001','20000000-0000-4000-a000-000000000002'];
 await db.query('insert into clinic_accounts values ($1)',[a]);
 for(const id of ids) await db.query("insert into clinic_rescue_reports values ($1,$2,$3,'settlement',now(),$4,null)",[id,a,l,JSON.stringify({currency:'PHP',share_minor:900000})]);
 await db.exec('set role service_role');
 await db.query("insert into clinic_billing_customers values ($1,'test','billing@example.test','cus_test123')",[a]);
 for(const [i,id] of ids.entries()){
  await db.query("insert into clinic_rescue_invoices(report_id,environment,account_id,amount_minor,currency) values ($1,'test',$2,900000,'PHP')",[id,a]);
  await db.query("update clinic_rescue_invoices set stripe_invoice_id=$2,status='draft' where report_id=$1",[id,'in_test'+i]);
  await db.query("update clinic_rescue_invoices set status='open' where report_id=$1",[id]);
 }
 const paidAt=Math.floor(Date.now()/1000)-3600;
 const event=i=>({id:'evt_test'+i,type:'invoice.paid',livemode:false,data:{object:{id:'in_test'+i,object:'invoice',livemode:false,status:'paid',customer:'cus_test123',total:900000,amount_paid:900000,amount_remaining:0,currency:'php',status_transitions:{paid_at:paidAt},metadata:{rescue_report_id:ids[i],clinic_account_id:a,clinic_location_id:l}}}});
 const store=createEvidencePaymentStore(db);
 const send=async(e,bad=false)=>{const payload=JSON.stringify(e);return reconcileTestPaymentWithEvidence({stripe,store,rawBody:Buffer.from(payload),signature:stripe.webhooks.generateTestHeaderString({payload,secret:bad?secret+'wrong':secret}),secret});};
 const state=async i=>(await db.query("select status,(select count(*)::int from clinic_rescue_payment_evidence e where e.report_id=i.report_id) as evidence from clinic_rescue_invoices i where report_id=$1",[ids[i]])).rows[0];
 await assert.rejects(send(event(0),true));
 for(const value of [undefined,null,0,-1,1.5,Math.floor(Date.now()/1000)+3600]){
  const e=event(0);e.data.object.status_transitions.paid_at=value;await assert.rejects(send(e),/Invalid payment evidence/);
 }
 for(const [key,value] of [['livemode',true],['amount_paid',1],['customer','cus_wrong'],['currency','thb']]){
  const e=event(0);e.data.object[key]=value;await assert.rejects(send(e));
 }
 const live=event(0);live.livemode=true;await assert.rejects(send(live),/Test event required/);
 const ignored=event(0);ignored.type='invoice.payment_failed';assert.deepEqual(await send(ignored),{status:'ignored'});
 assert.deepEqual(await state(0),{status:'open',evidence:0});
 assert.deepEqual(await send(event(0)),{status:'paid'});
 assert.deepEqual(await send(event(0)),{status:'existing'});
 const replay=event(0);replay.id='evt_replay';assert.deepEqual(await send(replay),{status:'existing'});
 assert.deepEqual(await state(0),{status:'paid',evidence:1});
 const evidence=(await db.query('select * from clinic_rescue_payment_evidence')).rows[0];
 assert.equal(new Date(evidence.paid_at).toISOString(),new Date(paidAt*1000).toISOString());
 assert.ok(new Date(evidence.reconciled_at)>new Date(evidence.paid_at));
 await db.exec(`reset role;
 create function public.test_fail_paid() returns trigger language plpgsql as $$
 begin if new.status='paid' then raise exception 'Injected paid update failure'; end if; return new; end $$;
 create trigger zz_test_fail_paid before update on public.clinic_rescue_invoices for each row execute function public.test_fail_paid();
 set role service_role;`);
 await assert.rejects(send(event(1)),/Injected paid update failure/);
 assert.deepEqual(await state(1),{status:'open',evidence:0});
 await db.exec('reset role; drop trigger zz_test_fail_paid on public.clinic_rescue_invoices; drop function public.test_fail_paid(); set role service_role;');
 assert.deepEqual(await send(event(1)),{status:'paid'});
 assert.deepEqual(await state(1),{status:'paid',evidence:1});
 console.log('PASS R6.2.4 signed webhook, actual payment timestamp, atomic evidence, replay and failure recovery');
} finally {await db.close();}
