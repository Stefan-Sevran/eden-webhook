"use strict";
const {prepareRescueInvoice}=require("./rescue-invoice");
const {createTestDraft}=require("./rescue-stripe-draft");

// Store contract: reserve performs an atomic INSERT, returning null on conflict.
// complete and reconcile conditionally update only the acquired reservation.
// No automatic replay of an existing reservation, even after a process crash.
async function reserveTestInvoice({store,stripe,report,customer}) {
 const data=prepareRescueInvoice(report);
 if (!customer || customer.livemode!==false || customer.deleted ||
 !/^cus_[A-Za-z0-9]+$/.test(customer.id) ||
 customer.metadata?.clinic_account_id!==report.account_id) throw Error("Matching test customer required");
 const key={report_id:report.id,environment:"test"};
 const reservation=await store.reserve({...key,account_id:report.account_id,amount_minor:data.amount,currency:data.currency.toUpperCase()});
 if (!reservation) return {status:"existing",reservation:await store.get(key)};
 let invoiceId;
 try {
  invoiceId=await createTestDraft({stripe,report,customer,reservation});
  await store.complete(key,invoiceId);
  return {status:"draft",invoiceId};
 } catch(error) {
  // If persistence also fails, the original reservation remains a replay barrier.
  try {await store.reconcile(key,invoiceId);} catch {}
  throw error;
 }
}
module.exports={reserveTestInvoice};
