"use strict";
const {reconcileTestPayment}=require("./rescue-stripe-webhook");

// Opt-in test-only handler. Preserve existing sandbox path until integration passes.
async function reconcileTestPaymentWithEvidence({stripe,store,rawBody,signature,secret}) {
 if(!Buffer.isBuffer(rawBody)||typeof signature!=="string"||!/^whsec_/.test(secret||"")) throw Error("Signed raw webhook required");
 const event=stripe.webhooks.constructEvent(rawBody,signature,secret);
 if(event.livemode!==false) throw Error("Test event required");
 if(event.type!=="invoice.paid") return {status:"ignored"};
 const invoice=event.data.object;
 const paidAt=invoice.status_transitions?.paid_at;
 if(typeof event.id!=="string"||!/^evt_[A-Za-z0-9]+$/.test(event.id)||
 !Number.isSafeInteger(paidAt)||paidAt<=0||paidAt>Math.floor(Date.now()/1000)+300)
 throw Error("Invalid payment evidence timestamp or event");
 // Reuse existing full invoice and settlement validation. No unverified input reaches store.
 return reconcileTestPayment({stripe,rawBody,signature,secret,store:{
  async markPaid(row){
   if(row.event_id!==event.id||row.stripe_invoice_id!==invoice.id) throw Error("Payment evidence identity mismatch");
   return store.markPaid({...row,paid_at:new Date(paidAt*1000).toISOString()});
  }
 }});
}

function createEvidencePaymentStore(db){
 return {async markPaid(row){
  if(row.environment!=="test") throw Error("Test environment required");
  const result=await db.query(
   "select public.record_test_rescue_payment($1,$2,$3,$4,$5,$6,$7,$8,$9) as result",
   [row.event_id,row.report_id,row.account_id,row.location_id,row.stripe_invoice_id,row.stripe_customer_id,row.amount_minor,row.currency,row.paid_at]
  );
  const status=result.rows.length===1?result.rows[0].result:null;
  if(!["paid","existing","mismatch"].includes(status)) throw Error("Payment evidence result not confirmed");
  return status;
 }};
}
module.exports={reconcileTestPaymentWithEvidence,createEvidencePaymentStore};
