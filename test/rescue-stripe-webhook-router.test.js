"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const express=require("express");
const Stripe=require("stripe");
const {createTestWebhookRouter}=require("../rescue-stripe-webhook-router");
test("HTTP webhook signature, body limits, duplicate and retry handling",async()=>{
 const stripe=new Stripe("sk_test_fixture"),secret="whsec_fixture";
 let calls=0,paid=false,fail=false;
 const store={async markPaid(){calls++;if(fail)throw Error("database unavailable");if(paid)return "existing";paid=true;return "paid";}};
 const app=express();
 app.use("/webhook",createTestWebhookRouter({stripe,store,secret}));
 const server=app.listen(0,"127.0.0.1");
 try{
 await new Promise((resolve,reject)=>{server.once("listening",resolve);server.once("error",reject);});
 const url="http://127.0.0.1:"+server.address().port+"/webhook";
 const ids=[1,2,3].map(n=>"00000000-0000-4000-8000-00000000000"+n);
 const event={id:"evt_fixture",type:"invoice.paid",livemode:false,data:{object:{object:"invoice",id:"in_fixture",customer:"cus_fixture",livemode:false,status:"paid",total:900000,amount_paid:900000,amount_remaining:0,currency:"php",metadata:{rescue_report_id:ids[0],clinic_account_id:ids[1],clinic_location_id:ids[2]}}}};
 const payload=JSON.stringify(event);
 const sign=p=>stripe.webhooks.generateTestHeaderString({payload:p,secret});
 const send=(body=payload,signature=sign(body),type="application/json")=>fetch(url,{method:"POST",headers:{"content-type":type,...(signature?{"stripe-signature":signature}:{})},body});
 assert.equal((await send(payload,"")).status,400);
 assert.equal((await send(payload,sign(payload+" "))).status,400);
 assert.equal((await send(payload,sign(payload),"text/plain")).status,400);
 assert.equal((await send("x".repeat(270000))).status,413);
 assert.equal(calls,0);
 fail=true;assert.equal((await send()).status,503);
 fail=false;let response=await send();assert.equal(response.status,200);assert.deepEqual(await response.json(),{status:"paid"});
 response=await send();assert.equal(response.status,200);assert.deepEqual(await response.json(),{status:"existing"});
 response=await send(JSON.stringify({...event,type:"invoice.payment_failed"}));assert.equal(response.status,200);assert.deepEqual(await response.json(),{status:"ignored"});
 assert.equal(calls,3);
 }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});
