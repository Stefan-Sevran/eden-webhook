import Stripe from 'stripe';
const key=process.env.STRIPE_TEST_SECRET_KEY||'';
if(!/^sk_test_[A-Za-z0-9]+$/.test(key)) throw Error('Test secret key required');
const [id,reportId]=process.argv.slice(2);
if(!/^in_[A-Za-z0-9]+$/.test(id||'')||!/^[0-9a-f-]{36}$/i.test(reportId||'')) throw Error('Invoice ID and report UUID required');
const stripe=new Stripe(key,{maxNetworkRetries:0});
try {
 const invoice=await stripe.invoices.retrieve(id);
 if(invoice.livemode!==false||invoice.metadata?.rescue_report_id!==reportId||invoice.currency!=='php'||invoice.total!==900000) throw Error('Unexpected sandbox invoice');
 console.log(JSON.stringify({status:invoice.status,currency:invoice.currency,amount_paid:invoice.amount_paid,amount_remaining:invoice.amount_remaining,paid_at:invoice.status_transitions?.paid_at},null,2));
 if(invoice.status!=='paid'||invoice.amount_paid!==900000||invoice.amount_remaining!==0) throw Error('Full payment not yet verified');
 console.log('PASS genuine Stripe sandbox invoice paid in full: PHP 9000.00');
} catch(error) {
 console.error('Verification failed:',String(error.message||'').replace(/(?:sk|rk)_(?:test|live)_[A-Za-z0-9]+/g,'[redacted]'));
 process.exitCode=1;
}
