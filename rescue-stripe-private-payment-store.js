"use strict";
function createPrivatePaymentStore(db){
 if(typeof db?.query!=="function") throw Error("Restricted billing database required");
 return {async markPaid(row){
  if(row.environment!=="test") throw Error("Test environment required");
  const result=await db.query(
   "select ecn_billing_private.record_test_rescue_payment($1,$2,$3,$4,$5,$6,$7,$8,$9) as result",
   [row.event_id,row.report_id,row.account_id,row.location_id,row.stripe_invoice_id,row.stripe_customer_id,row.amount_minor,row.currency,row.paid_at]
  );
  const status=result.rows.length===1?result.rows[0].result:null;
  if(!["paid","existing","mismatch"].includes(status)) throw Error("Private payment reconciliation not confirmed");
  return status;
 }};
}
module.exports={createPrivatePaymentStore};
