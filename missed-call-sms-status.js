"use strict";
const twilio = require("twilio");
const ranks = {accepted:0,queued:1,sending:2,sent:3,delivered:4,undelivered:4,failed:4};
const terminal = new Set(["delivered","undelivered","failed","rejected"]);
function nextDeliveryState(current,incoming){
 if(!Object.hasOwn(ranks,incoming) || terminal.has(current)) return current;
 if(current==="unknown" || current==="claimed") return incoming;
 return Object.hasOwn(ranks,current) && ranks[incoming]>ranks[current] ? incoming : current;
}
// Isolated handler: caller must supply the configured public URL, never a Host header.
// Only known provider SIDs are updated here; early/unmatched callbacks require reconciliation.
function createSmsStatusProcessor({db,accountSid,authToken,callbackUrl}){
 if(!/^AC[0-9a-f]{32}$/i.test(accountSid||"") || !authToken || !/^https:\/\//.test(callbackUrl||"")) throw Error("Invalid callback configuration");
 return async function process({signature,body}={}){
 if(!body || typeof signature!=="string" || !twilio.validateRequest(authToken,signature,callbackUrl,body) || body.AccountSid!==accountSid)
 return {status:403};
 const sid=body.MessageSid, incoming=body.MessageStatus;
 if(typeof sid!=="string" || !/^SM[0-9a-f]{32}$/i.test(sid) || typeof incoming!=="string" || !Object.hasOwn(ranks,incoming))return {status:400};
 try{
 const result=await db.query("select id,state from public.clinic_missed_call_sms where message_sid=$1",[sid]);
 const row=result.rows[0];
 if(!row)return {status:503,reason:"unmatched_sid"};
 const next=nextDeliveryState(row.state,incoming);
 if(next===row.state)return {status:204};
 const update=await db.query("update public.clinic_missed_call_sms set state=$1,updated_at=now() where id=$2 and message_sid=$3 and state=$4 returning id",[next,row.id,sid,row.state]);
 return {status:update.rows.length===1?204:503};
 }catch{return {status:503};}
 };
}
module.exports={nextDeliveryState,createSmsStatusProcessor};
