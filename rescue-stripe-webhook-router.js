"use strict";
const express=require("express");
const {reconcileTestPayment}=require("./rescue-stripe-webhook");
// Mount before any JSON body parser. Sandbox only; not mounted in production.
function createTestWebhookRouter({stripe,store,secret}) {
 if(!/^whsec_\S+$/.test(secret||"")||typeof stripe?.webhooks?.constructEvent!=="function"||typeof store?.markPaid!=="function") throw Error("Webhook configuration required");
 const router=express.Router();
 router.post("/",express.raw({type:"application/json",limit:"256kb",inflate:false}),async(req,res)=>{
  const signature=req.get("stripe-signature");
  if(!Buffer.isBuffer(req.body)||!signature) return res.status(400).json({error:"Invalid webhook request"});
  try {
   const result=await reconcileTestPayment({stripe,store,rawBody:req.body,signature,secret});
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
module.exports={createTestWebhookRouter};
