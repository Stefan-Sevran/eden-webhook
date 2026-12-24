"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {createTestDraft}=require("../rescue-stripe-draft");
function fixture(){
 const report={id:"00000000-0000-4000-8000-000000000001",account_id:"00000000-0000-4000-8000-000000000002",location_id:"00000000-0000-4000-8000-000000000003",kind:"settlement",approved_at:"2026-12-24",snapshot:{currency:"PHP",share_minor:900000}};
 const customer={id:"cus_test123",livemode:false,metadata:{clinic_account_id:report.account_id}};
 const reservation={report_id:report.id,account_id:report.account_id,environment:"test",status:"reserved",amount_minor:900000,currency:"PHP"};
 const invoice={id:"in_test123",livemode:false,status:"draft",customer:customer.id,currency:"php",total:900000,amount_due:900000};
 const calls=[];
 const stripe={invoices:{create:async(p,o)=>{calls.push(["invoice",p,o]);return {...invoice}},retrieve:async()=>{calls.push(["retrieve"]);return {...invoice}}},invoiceItems:{create:async(p,o)=>{calls.push(["item",p,o]);return {id:"ii_test123"}}}};
 return {report,customer,reservation,stripe,calls,invoice};
}
test("creates exact test draft with 14 day terms and stable keys",async()=>{
 const f=fixture();assert.equal(await createTestDraft(f),"in_test123");
 const [a,b]=f.calls;assert.equal(a[1].auto_advance,false);assert.equal(a[1].collection_method,"send_invoice");assert.equal(a[1].days_until_due,14);assert.equal(a[1].pending_invoice_items_behavior,"exclude");
 assert.equal(b[1].amount,900000);assert.equal(b[1].invoice,"in_test123");assert.equal(b[1].currency,"php");
 assert.equal(a[2].idempotencyKey,"ecn:test:"+f.report.id+":invoice");assert.equal(b[2].idempotencyKey,"ecn:test:"+f.report.id+":item");
});
test("rejects live or wrong-account customers before API calls",async()=>{
 for(const change of [{livemode:true},{metadata:{clinic_account_id:"wrong"}}]){
 const f=fixture();Object.assign(f.customer,change);await assert.rejects(createTestDraft(f));assert.equal(f.calls.length,0);}
});
test("rejects mismatched or existing reservations",async()=>{
 for(const change of [{environment:"live"},{status:"reconcile"},{stripe_invoice_id:"in_old"},{amount_minor:1},{currency:"USD"},{report_id:"wrong"}]){
 const f=fixture();Object.assign(f.reservation,change);await assert.rejects(createTestDraft(f));assert.equal(f.calls.length,0);}
});
test("rejects unexpected invoice before adding items",async()=>{
 const f=fixture();f.invoice.livemode=true;await assert.rejects(createTestDraft(f));assert.equal(f.calls.length,1);
});
test("rejects incorrect final total",async()=>{
 const f=fixture();f.invoice.total=1;await assert.rejects(createTestDraft(f),/Invoice mismatch/);
});
test("propagates interrupted item creation without blind retry",async()=>{
 const f=fixture();let attempts=0;f.stripe.invoiceItems.create=async()=>{attempts++;throw Error("network interrupted")};
 await assert.rejects(createTestDraft(f),/network interrupted/);assert.equal(attempts,1);
});
