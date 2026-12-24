import Stripe from 'stripe';
import {randomUUID} from 'node:crypto';
import {PGlite} from '@electric-sql/pglite';
import fs from 'node:fs';
import storeModule from '../rescue-stripe-store.js';
import orchestration from '../rescue-stripe-orchestrator.js';

const key=process.env.STRIPE_TEST_SECRET_KEY||'';
if(!/^sk_test_[A-Za-z0-9]+$/.test(key)) {
 console.error('A Stripe test secret key is required. Live keys are forbidden.');
 process.exit(1);
}
const stripe=new Stripe(key,{maxNetworkRetries:0});
const db=new PGlite();
try {
 const account=randomUUID(), reportId=randomUUID();
 const report={id:reportId,account_id:account,location_id:randomUUID(),kind:'settlement',approved_at:new Date().toISOString(),snapshot:{currency:'PHP',share_minor:900000}};
 await db.exec("create role anon; create role authenticated; create role service_role bypassrls; create table public.clinic_accounts(id uuid primary key); create table public.clinic_rescue_reports(id uuid primary key, account_id uuid not null, kind text not null, approved_at timestamptz, snapshot jsonb not null, checkout_url text); grant select on public.clinic_rescue_reports to service_role;");
 await db.exec(fs.readFileSync(new URL('../sql/rescue-stripe-billing-draft.sql',import.meta.url),'utf8'));
 await db.query('insert into public.clinic_accounts values ($1)',[account]);
 await db.query('insert into public.clinic_rescue_reports values ($1,$2,$3,$4,$5,null)',[reportId,account,report.kind,report.approved_at,JSON.stringify(report.snapshot)]);
 console.log('Sandbox report:',reportId);
 const customer=await stripe.customers.create({name:'ECN Sandbox — fictional clinic',email:'billing@example.com',metadata:{clinic_account_id:account,ecn_sandbox:'true'}});
 if(customer.livemode!==false) throw Error('Unexpected customer mode');
 console.log('Test customer:',customer.id);
 await db.exec('set role service_role');
 await db.query("insert into public.clinic_billing_customers(account_id,environment,billing_email,stripe_customer_id) values ($1,'test','billing@example.com',$2)",[account,customer.id]);
 const store=storeModule.createInvoiceStore(db);
 const args={store,stripe,report,customer};
 const result=await orchestration.reserveTestInvoice(args);
 console.log('Draft invoice:',result.invoiceId);
 const replay=await orchestration.reserveTestInvoice(args);
 if(replay.status!=='existing'||replay.reservation.stripe_invoice_id!==result.invoiceId) throw Error('Replay mismatch');
 const invoice=await stripe.invoices.retrieve(result.invoiceId);
 if(invoice.livemode!==false||invoice.status!=='draft'||invoice.total!==900000||invoice.currency!=='php'||invoice.metadata?.rescue_report_id!==reportId) throw Error('Final verification failed');
 console.log('PASS genuine Stripe test draft: PHP 9000.00; duplicate replay blocked; no finalization or email.');
} catch(error) {
 console.error('Sandbox failed:',JSON.stringify({type:error.type,code:error.code,param:error.param,message:String(error.message||'').replace(/(?:sk|rk)_(?:test|live)_[A-Za-z0-9]+/g,'[redacted]'),requestId:error.requestId,statusCode:error.statusCode}));
 process.exitCode=1;
} finally {await db.close();}
