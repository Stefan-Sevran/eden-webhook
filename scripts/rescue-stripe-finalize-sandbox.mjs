import Stripe from 'stripe';
const key=process.env.STRIPE_TEST_SECRET_KEY||'';
if(!/^sk_test_[A-Za-z0-9]+$/.test(key)) throw Error('Test secret key required');
const [id,reportId]=process.argv.slice(2);
if(!/^in_[A-Za-z0-9]+$/.test(id||'')||!/^[0-9a-f-]{36}$/i.test(reportId||'')) throw Error('Invoice ID and report UUID required');
const stripe=new Stripe(key,{maxNetworkRetries:0});
try {
 let invoice=await stripe.invoices.retrieve(id);
 if(invoice.livemode!==false||invoice.metadata?.rescue_report_id!==reportId||invoice.currency!=='php'||invoice.total!==900000||invoice.amount_due!==900000||invoice.collection_method!=='send_invoice'||invoice.auto_advance!==false||!['draft','open'].includes(invoice.status)) throw Error('Unexpected sandbox invoice');
 const customer=await stripe.customers.retrieve(invoice.customer);
 if(customer.deleted||customer.livemode!==false||customer.metadata?.ecn_sandbox!=='true'||customer.metadata?.clinic_account_id!==invoice.metadata.clinic_account_id||customer.email!=='billing@example.com') throw Error('Unexpected sandbox customer');
 if(invoice.status==='draft') invoice=await stripe.invoices.finalizeInvoice(id,{auto_advance:false},{idempotencyKey:'ecn:sandbox:finalize:'+reportId});
 if(invoice.livemode!==false||invoice.status!=='open'||invoice.total!==900000||invoice.currency!=='php'||!invoice.hosted_invoice_url) throw Error('Finalized invoice verification failed');
 const url=new URL(invoice.hosted_invoice_url);
 if(url.protocol!=='https:'||url.hostname!=='invoice.stripe.com') throw Error('Unexpected hosted invoice URL');
 console.log('PASS sandbox invoice finalized: PHP 9000.00; status open; automatic advancement disabled.');
 console.log('Hosted test payment page:',url.href);
} catch(error) {
 console.error('Finalization failed:',String(error.message||'').replace(/(?:sk|rk)_(?:test|live)_[A-Za-z0-9]+/g,'[redacted]'));
 process.exitCode=1;
}
