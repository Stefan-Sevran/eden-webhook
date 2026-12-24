import {PGlite} from '@electric-sql/pglite';
import Stripe from 'stripe';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import express from 'express';
import router from '../rescue-stripe-webhook-router.js';
// Synthetic credentials generated locally; no external Stripe calls.
import os from 'node:os';
import path from 'node:path';
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ecn-private-http-'));
let db=new PGlite(dir);
const stripe=new Stripe('sk_test_'+randomBytes(16).toString('hex')),secret='whsec_'+randomBytes(32).toString('hex');
let server;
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
 await db.exec('reset role');
 await db.exec(fs.readFileSync(new URL('../sql/rescue-stripe-restricted-role-draft.sql',import.meta.url),'utf8'));
 await db.exec(`alter table public.clinic_rescue_reports enable row level security;
 create function public.test_fail_paid() returns trigger language plpgsql as $test_body$
 begin if new.status='paid' and new.stripe_invoice_id='in_test1' then raise exception 'Injected paid update failure'; end if; return new; end $test_body$;
 create trigger zz_test_fail_paid before update on public.clinic_rescue_invoices for each row execute function public.test_fail_paid();
 set session authorization ecn_billing_test;`);
 const paidAt=Math.floor(Date.now()/1000)-3600;
 const event=i=>({id:'evt_test'+i,type:'invoice.paid',livemode:false,data:{object:{id:'in_test'+i,object:'invoice',livemode:false,status:'paid',customer:'cus_test123',total:900000,amount_paid:900000,amount_remaining:0,currency:'php',status_transitions:{paid_at:paidAt},metadata:{rescue_report_id:ids[i],clinic_account_id:a,clinic_location_id:l}}}});
 const app=express();
 app.use('/webhook',router.createTestPrivateWebhookRouter({stripe,db:{query:(sql,args)=>db.query(sql,args)},secret}));
 app.use(express.json());
 server=await new Promise((resolve,reject)=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));s.once('error',reject);});
 const url='http://127.0.0.1:'+server.address().port+'/webhook';
 const post=async(e,bad=false)=>{const payload=JSON.stringify(e);return fetch(url,{method:'POST',headers:{'content-type':'application/json','stripe-signature':stripe.webhooks.generateTestHeaderString({payload,secret:bad?secret+'wrong':secret})},body:payload});};
 const state=async i=>(await db.query("select status,(select count(*)::int from clinic_rescue_payment_evidence e where e.report_id=i.report_id) as evidence from clinic_rescue_invoices i where report_id=$1",[ids[i]])).rows[0];
 const expect=async(response,code,status)=>{assert.equal(response.status,code);const body=await response.json();if(status)assert.equal(body.status,status);};
 await expect(await post(event(0),true),400);
 await expect(await fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:'{}'}),400);
 await expect(await fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:' '.repeat(262145)}),413);
 const live=event(0);live.livemode=true;await expect(await post(live),503);
 const invalid=event(0);delete invalid.data.object.status_transitions;await expect(await post(invalid),503);
 const mismatch=event(0);mismatch.data.object.customer='cus_wrong';await expect(await post(mismatch),503);
 const ignored=event(0);ignored.type='invoice.payment_failed';await expect(await post(ignored),200,'ignored');
 await expect(await post(event(0)),200,'paid');
 await expect(await post(event(0)),200,'existing');
 await expect(await post(event(1)),503);
 await db.close();
 db=new PGlite(dir);
 await db.exec('set role service_role');
 assert.deepEqual(await state(0),{status:'paid',evidence:1});
 assert.deepEqual(await state(1),{status:'open',evidence:0});
 await db.exec('reset role; drop trigger zz_test_fail_paid on public.clinic_rescue_invoices; drop function public.test_fail_paid(); set session authorization ecn_billing_test;');
 await expect(await post(event(1)),200,'paid');
 await db.close();
 db=new PGlite(dir);
 await db.exec('set role service_role');
 assert.deepEqual(await state(1),{status:'paid',evidence:1});
 console.log('PASS R6.3.2.4c.3 private HTTP webhook, restricted role, signature, persistence, rollback and retry');
} finally {
 if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
 try{await db.close();}finally{fs.rmSync(dir,{recursive:true,force:true});}
}
