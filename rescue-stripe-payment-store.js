"use strict";
// PostgreSQL adapter; only invoked after verified webhook validation.
// Conditional UPDATE serializes concurrent deliveries on the invoice row.
function createPaymentStore(db) {
 const match = `i.report_id=$1 AND i.environment='test' AND i.account_id=$2
 AND i.stripe_invoice_id=$3 AND i.amount_minor=$4 AND i.currency=$5
 AND EXISTS (SELECT 1 FROM public.clinic_billing_customers c
 WHERE c.account_id=i.account_id AND c.environment=i.environment AND c.stripe_customer_id=$6)
 AND EXISTS (SELECT 1 FROM public.clinic_rescue_reports r
 WHERE r.id=i.report_id AND r.account_id=i.account_id AND r.location_id=$7
 AND r.kind='settlement' AND r.approved_at IS NOT NULL
 AND r.snapshot->>'currency'=i.currency AND r.snapshot->>'share_minor'=i.amount_minor::text)`;
 return {async markPaid(row) {
  if(row.environment!=="test") throw Error("Test environment required");
  const args=[row.report_id,row.account_id,row.stripe_invoice_id,row.amount_minor,row.currency,row.stripe_customer_id,row.location_id];
  const updated=await db.query("UPDATE public.clinic_rescue_invoices i SET status='paid' WHERE "+match+" AND i.status='open' RETURNING i.report_id",args);
  if(updated.rows.length===1) return "paid";
  const existing=await db.query("SELECT i.report_id FROM public.clinic_rescue_invoices i WHERE "+match+" AND i.status='paid'",args);
  return existing.rows.length===1?"existing":"mismatch";
 }};
}
module.exports={createPaymentStore};
