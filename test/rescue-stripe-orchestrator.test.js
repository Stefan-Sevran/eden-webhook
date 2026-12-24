"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {reserveTestInvoice}=require("../rescue-stripe-orchestrator");
function fixture(){
 const report={id:"00000000-0000-4000-8000-000000000001",account_id:"00000000-0000-4000-8000-000000000002",location_id:"00000000-0000-4000-8000-000000000003",kind:"settlement",approved_at:"2026-12-24",snapshot:{currency:"PHP",share_minor:900000}};
 const customer={id:"cus_test123",livemode:false,metadata:{clinic_account_id:report.account_id}};
 let row=null,creates=0;
 const store={reserve:async r=>{if(row)return null;row={...r,status:"reserved"};return {...row}},get:async()=>row,complete:async(k,id)=>{row={...row,status:"draft",stripe_invoice_id:id}},reconcile:async(k,id)=>{row={...row,status:"reconcile",stripe_invoice_id:id}}};
 const invoice={id:"in_test123",livemode:false,status:"draft",customer:customer.id,currency:"php",total:900000,amount_due:900000};
 const stripe={invoices:{create:async()=>{creates++;return invoice},retrieve:async()=>invoice},invoiceItems:{create:async()=>({id:"ii_test123"})}};
 return {report,customer,store,stripe,count:()=>creates};
}
test("concurrent requests acquire only one reservation",async()=>{
 const f=fixture();const results=await Promise.all(Array.from({length:10},()=>reserveTestInvoice(f)));
 assert.equal(f.count(),1);assert.equal(results.filter(r=>r.status==="draft").length,1);assert.equal(results.filter(r=>r.status==="existing").length,9);
 assert.equal((await f.store.get()).stripe_invoice_id,"in_test123");
});
test("interrupted item creation blocks replay",async()=>{
 const f=fixture();f.stripe.invoiceItems.create=async()=>{throw Error("interrupted")};
 await assert.rejects(reserveTestInvoice(f),/interrupted/);
 assert.equal((await f.store.get()).status,"reconcile");
 assert.equal((await reserveTestInvoice(f)).status,"existing");assert.equal(f.count(),1);
});
test("failed persistence retains reservation barrier",async()=>{
 const f=fixture();f.store.complete=async()=>{throw Error("offline")};f.store.reconcile=async()=>{throw Error("offline")};
 await assert.rejects(reserveTestInvoice(f),/offline/);
 assert.equal((await f.store.get()).status,"reserved");
 assert.equal((await reserveTestInvoice(f)).status,"existing");assert.equal(f.count(),1);
});
test("invalid customer cannot reserve",async()=>{
 const f=fixture();f.customer.livemode=true;await assert.rejects(reserveTestInvoice(f));assert.equal(await f.store.get(),null);assert.equal(f.count(),0);
});
