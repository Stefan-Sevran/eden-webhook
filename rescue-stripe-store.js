"use strict";

// Server-only adapter for a PostgreSQL query client. No schema deployment.
// A conflict never grants permission to create another Stripe invoice.
function createInvoiceStore(db) {
 const columns="report_id,environment,account_id,amount_minor,currency,status,stripe_invoice_id";
 function params(key){
  if(key.environment!=="test") throw Error("Test environment required");
  return [key.report_id,key.environment];
 }
 return {
  async reserve(row){
   const result=await db.query("insert into public.clinic_rescue_invoices(report_id,environment,account_id,amount_minor,currency) values ($1,$2,$3,$4,$5) on conflict (report_id,environment) do nothing returning "+columns,[...params(row),row.account_id,row.amount_minor,row.currency]);
   return result.rows[0]||null;
  },
  async get(key){
   const result=await db.query("select "+columns+" from public.clinic_rescue_invoices where report_id=$1 and environment=$2",params(key));
   return result.rows[0]||null;
  },
  async complete(key,id){
   if(!/^in_[A-Za-z0-9]+$/.test(id||"")) throw Error("Invalid invoice ID");
   const result=await db.query("update public.clinic_rescue_invoices set stripe_invoice_id=$3,status='draft' where report_id=$1 and environment=$2 and status='reserved' and stripe_invoice_id is null returning report_id",[...params(key),id]);
   if(result.rows.length!==1) throw Error("Reservation completion not confirmed");
  },
  async reconcile(key,id){
   if(id!=null&&!/^in_[A-Za-z0-9]+$/.test(id)) throw Error("Invalid invoice ID");
   const result=await db.query("update public.clinic_rescue_invoices set stripe_invoice_id=coalesce(stripe_invoice_id,$3),status='reconcile' where report_id=$1 and environment=$2 and status='reserved' and (stripe_invoice_id is null or stripe_invoice_id=$3) returning report_id",[...params(key),id||null]);
   if(result.rows.length!==1) throw Error("Reconciliation update not confirmed");
  }
 };
}
module.exports={createInvoiceStore};
