"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const Stripe=require("stripe");
const {reconcileTestPayment}=require("../rescue-stripe-webhook");
const stripe=new Stripe("sk_test_fixture");
const secret="whsec_local_fixture";
function fixture(){
 const ids=[1,2,3].map(n=>"00000000-0000-4000-8000-00000000000"+n);
 const invoice={object:"invoice",id:"in_fixture",customer:"cus_fixture",livemode:false,status:"paid",total:900000,amount_paid:900000,amount_remaining:0,currency:"php",metadata:{rescue_report_id:ids[0],clinic_account_id:ids[1],clinic_location_id:ids[2]}};
 const event={id:"evt_fixture",type:"invoice.paid",livemode:false,data:{object:invoice}};
 let calls=0,paid=false;
 const store={async markPaid(row){calls++;if(row.report_id!==ids[0]||row.account_id!==ids[1]||row.location_id!==ids[2]||row.amount_minor!==900000||row.currency!=="PHP"||row.stripe_invoice_id!=="in_fixture"||row.stripe_customer_id!=="cus_fixture"||row.environment!=="test")return "mismatch";if(paid)return "existing";paid=true;return "paid";}};
 function run(badSignature=false){const payload=JSON.stringify(event);const signature=stripe.webhooks.generateTestHeaderString({payload,secret:badSignature?"whsec_wrong":secret});return reconcileTestPayment({stripe,store,rawBody:Buffer.from(payload),signature,secret});}
 return {event,invoice,store,run,calls:()=>calls};
}
test("signed full payment and duplicate delivery",async()=>{const f=fixture();assert.deepEqual(await f.run(),{status:"paid"});assert.deepEqual(await f.run(),{status:"existing"});});
test("invalid signature never reaches store",async()=>{const f=fixture();await assert.rejects(f.run(true));assert.equal(f.calls(),0);});
test("live event or invoice rejected",async()=>{for(const target of ["event","invoice"]){const f=fixture();f[target].livemode=true;await assert.rejects(f.run());assert.equal(f.calls(),0);}});
test("failed and unrelated events ignored",async()=>{for(const type of ["invoice.payment_failed","invoice.finalized"]){const f=fixture();f.event.type=type;assert.deepEqual(await f.run(),{status:"ignored"});assert.equal(f.calls(),0);}});
test("partial payment or invalid invoice rejected",async()=>{for(const change of [{amount_paid:1},{amount_remaining:1},{status:"open"},{total:0},{currency:"eur"},{metadata:{}}]){const f=fixture();Object.assign(f.invoice,change);await assert.rejects(f.run());assert.equal(f.calls(),0);}});
test("validly signed mismatched settlement rejected by store contract",async()=>{for(const change of [{total:1,amount_paid:1},{currency:"thb"},{customer:"cus_other"},{id:"in_other"}]){const f=fixture();Object.assign(f.invoice,change);await assert.rejects(f.run(),/not confirmed/);}const f=fixture();f.invoice.metadata.clinic_account_id="00000000-0000-4000-8000-000000000009";await assert.rejects(f.run(),/not confirmed/);});
test("temporary database failure propagates and retry succeeds",async()=>{const f=fixture();const original=f.store.markPaid;f.store.markPaid=async()=>{throw Error("database unavailable");};await assert.rejects(f.run(),/database unavailable/);f.store.markPaid=original;assert.deepEqual(await f.run(),{status:"paid"});});
