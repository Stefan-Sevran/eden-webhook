"use strict";
const {prepareRescueInvoice}=require("./rescue-invoice");

// Caller must atomically acquire a new durable reservation before calling.
// Existing or uncertain reservations must be reconciled, never blindly replayed.
async function createTestDraft({stripe,report,customer,reservation}) {
 const data=prepareRescueInvoice(report);
 if (!customer || customer.livemode !== false || customer.deleted || !/^cus_[A-Za-z0-9]+$/.test(customer.id) ||
 customer.metadata?.clinic_account_id !== report.account_id) throw new Error("Matching test customer required");
 if (!reservation || reservation.environment !== "test" || reservation.status !== "reserved" ||
 reservation.stripe_invoice_id || reservation.report_id !== report.id ||
 reservation.account_id !== report.account_id || Number(reservation.amount_minor)!==data.amount ||
 reservation.currency!==data.currency.toUpperCase()) throw new Error("Matching new reservation required");
 const key="ecn:test:"+report.id;
 const invoice=await stripe.invoices.create({
  customer:customer.id,currency:data.currency,collection_method:"send_invoice",days_until_due:14,
  auto_advance:false,pending_invoice_items_behavior:"exclude",metadata:data.metadata
 },{idempotencyKey:key+":invoice"});
 if(invoice.livemode!==false || invoice.status!=="draft" || invoice.customer!==customer.id) throw new Error("Unexpected invoice; reconcile reservation");
 await stripe.invoiceItems.create({
  customer:customer.id,invoice:invoice.id,amount:data.amount,currency:data.currency,description:data.description,
  discountable:false
 },{idempotencyKey:key+":item"});
 const result=await stripe.invoices.retrieve(invoice.id);
 if(result.livemode!==false || result.status!=="draft" || result.customer!==customer.id ||
 result.currency!==data.currency || result.total!==data.amount || result.amount_due!==data.amount) throw new Error("Invoice mismatch; reconcile reservation");
 return result.id;
}
module.exports={createTestDraft};
