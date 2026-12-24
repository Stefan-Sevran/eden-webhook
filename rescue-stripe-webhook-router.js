"use strict";
const express=require("express");
const {reconcileTestPayment}=require("./rescue-stripe-webhook");
// Mount before any JSON body parser. Sandbox only; not mounted in production.
function createRouter({stripe,store,secret},reconcile) {
 if(!/^whsec_\S+$/.test(secret||"")||typeof stripe?.webhooks?.constructEvent!=="function"||typeof store?.markPaid!=="function") throw Error("Webhook configuration required");
 const router=express.Router();
 router.post("/",express.raw({type:"application/json",limit:"256kb",inflate:false}),async(req,res)=>{
  const signature=req.get("stripe-signature");
  if(!Buffer.isBuffer(req.body)||!signature) return res.status(400).json({error:"Invalid webhook request"});
  try {
   const result=await reconcile({stripe,store,rawBody:req.body,signature,secret});
   return res.status(200).json({status:result.status});
  } catch(error) {
   if(error.type==="StripeSignatureVerificationError") return res.status(400).json({error:"Invalid signature"});
   return res.status(503).json({error:"Reconciliation not confirmed"});
  }
 });
 router.use((error,req,res,next)=>{
  if(res.headersSent)return next(error);
  return res.status(error.status===413?413:400).json({error:"Invalid webhook body"});
 });
 return router;
}
function createTestWebhookRouter(config){return createRouter(config,reconcileTestPayment);}
function createTestEvidenceWebhookRouter({stripe,db,secret}){
 if(typeof db?.query!=="function") throw Error("Payment evidence database required");
 const {reconcileTestPaymentWithEvidence,createEvidencePaymentStore}=require("./rescue-stripe-evidence-webhook");
 return createRouter({stripe,store:createEvidencePaymentStore(db),secret},reconcileTestPaymentWithEvidence);
}
// Explicit restricted path; never falls back to the public reconciliation function.
function createTestPrivateWebhookRouter({stripe,db,secret}){
 const {reconcileTestPaymentWithEvidence}=require("./rescue-stripe-evidence-webhook");
 const {createPrivatePaymentStore}=require("./rescue-stripe-private-payment-store");
 return createRouter({stripe,store:createPrivatePaymentStore(db),secret},reconcileTestPaymentWithEvidence);
}
module.exports={createTestWebhookRouter,createTestEvidenceWebhookRouter,createTestPrivateWebhookRouter};
