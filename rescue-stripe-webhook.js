"use strict";
// No HTTP route or production database writes are enabled by this module.
// Store must atomically match the immutable invoice identity and mark paid,
// returning "paid", "existing", or "mismatch".
async function reconcileTestPayment({stripe,store,rawBody,signature,secret}) {
 if(!Buffer.isBuffer(rawBody)||typeof signature!=="string"||!/^whsec_/.test(secret||"")) throw Error("Signed raw webhook required");
 const event=stripe.webhooks.constructEvent(rawBody,signature,secret);
 if(event.livemode!==false) throw Error("Test event required");
 if(event.type!=="invoice.paid") return {status:"ignored"};
 const invoice=event.data.object;
 if(invoice.livemode!==false||invoice.object!=="invoice"||invoice.status!=="paid"||
 !/^in_[A-Za-z0-9]+$/.test(invoice.id||"")||!/^cus_[A-Za-z0-9]+$/.test(invoice.customer||"")||
 !Number.isSafeInteger(invoice.total)||invoice.total<=0||invoice.amount_paid!==invoice.total||invoice.amount_remaining!==0||
 !["php","thb","usd"].includes(invoice.currency)) throw Error("Invalid paid invoice");
 const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
 const {rescue_report_id,clinic_account_id,clinic_location_id}=invoice.metadata||{};
 if(![rescue_report_id,clinic_account_id,clinic_location_id].every(v=>typeof v==="string"&&uuid.test(v))) throw Error("Missing settlement identity");
 const status=await store.markPaid({environment:"test",event_id:event.id,stripe_invoice_id:invoice.id,stripe_customer_id:invoice.customer,report_id:rescue_report_id,account_id:clinic_account_id,location_id:clinic_location_id,amount_minor:invoice.total,currency:invoice.currency.toUpperCase()});
 if(!["paid","existing"].includes(status)) throw Error("Payment reconciliation not confirmed");
 return {status};
}
module.exports={reconcileTestPayment};
