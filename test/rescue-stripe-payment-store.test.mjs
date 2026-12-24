import {PGlite} from '@electric-sql/pglite';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import Stripe from 'stripe';
import payment from '../rescue-stripe-payment-store.js';
import webhook from '../rescue-stripe-webhook.js';
const db=new PGlite();
const stripe=new Stripe('sk_test_fixture'),secret='whsec_fixture';
const [account,location,report]=[1,2,3].map(n=>'00000000-0000-4000-8000-00000000000'+n);
try {
 await db.exec('create role anon; create role authenticated; create role service_role bypassrls; create table public.clinic_accounts(id uuid primary key); create table public.clinic_rescue_reports(id uuid primary key, account_id uuid not null, location_id uuid not null, kind text not null, approved_at timestamptz, snapshot jsonb not null, checkout_url text); grant select on public.clinic_rescue_reports to service_role;');
 await db.exec(fs.readFileSync(new URL('../sql/rescue-stripe-billing-draft.sql',import.meta.url),'utf8'));
 await db.query('insert into public.clinic_accounts values ($1)',[account]);
 await db.query("insert into public.clinic_rescue_reports values ($1,$2,$3,'settlement',now(),$4,null)",[report,account,location,JSON.stringify({currency:'PHP',share_minor:900000})]);
 await db.exec('set role service_role');
 await db.query("insert into public.clinic_billing_customers values ($1,'test','billing@example.com','cus_fixture'),($1,'live','billing@example.com','cus_live')",[account]);
 for(const env of ['test','live']) await db.query("insert into public.clinic_rescue_invoices(report_id,environment,account_id,amount_minor,currency) values ($1,$2,$3,900000,'PHP')",[report,env,account]);
 await db.exec("update public.clinic_rescue_invoices set status='open',stripe_invoice_id='in_fixture'");
 const store=payment.createPaymentStore(db);
 const invoice={object:'invoice',id:'in_fixture',customer:'cus_fixture',livemode:false,status:'paid',total:900000,amount_paid:900000,amount_remaining:0,currency:'php',metadata:{rescue_report_id:report,clinic_account_id:account,clinic_location_id:location}};
 async function deliver(change={},meta={},eventId='evt_fixture'){
  const payload=JSON.stringify({id:eventId,type:'invoice.paid',livemode:false,data:{object:{...invoice,...change,metadata:{...invoice.metadata,...meta}}}});
  return webhook.reconcileTestPayment({stripe,store,rawBody:Buffer.from(payload),signature:stripe.webhooks.generateTestHeaderString({payload,secret}),secret});
 }
 const wrong='00000000-0000-4000-8000-000000000009';
 for(const [change,meta] of [[{customer:'cus_other'},{}],[{id:'in_other'},{}],[{currency:'thb'},{}],[{total:1,amount_paid:1},{}],[{},{clinic_account_id:wrong}],[{},{clinic_location_id:wrong}],[{},{rescue_report_id:wrong}]]) await assert.rejects(deliver(change,meta),/not confirmed/);
 assert.equal((await db.query("select status from public.clinic_rescue_invoices where environment='test'")).rows[0].status,'open');
 const results=await Promise.all(Array.from({length:10},()=>deliver()));
 assert.equal(results.filter(r=>r.status==='paid').length,1);
 assert.equal(results.filter(r=>r.status==='existing').length,9);
 assert.equal((await deliver({}, {}, 'evt_second')).status,'existing');
 await assert.rejects(deliver({currency:'thb'}),/not confirmed/);
 const rows=(await db.query('select environment,status from public.clinic_rescue_invoices order by environment')).rows;
 assert.deepEqual(rows,[{environment:'live',status:'open'},{environment:'test',status:'paid'}]);
 console.log('PASS signed payment, seven identity mismatches, ten overlapping deliveries, replay with new event ID, test/live isolation');
} finally {await db.close();}
