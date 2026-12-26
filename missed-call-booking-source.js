"use strict";
const {directBindingParams}=require("./missed-call-direct-binding");
const {createMissedCallAppointmentReader}=require("./missed-call-appointment-reader");
// Positive evidence may suppress recovery. Negative evidence requires an
// independently verified, exhaustive booking audit, not merely linked records.
function createMissedCallBookingSource({db,providers={},auditCoverage}){
 const read=createMissedCallAppointmentReader({db,providers});
 return async function booking(i){
 const wrap=(authoritative,confirmed)=>({accountId:i.accountId,locationId:i.locationId,callSid:i.callSid,verified:true,value:{authoritative,confirmed}});
 if(!i.conversationId||(!i.aiCallSid&&!directBindingParams(i)))return wrap(false,null);
 const result=await read(i);
 if(result.appointments.some(a=>a.status==="confirmed"))return wrap(true,true);
 if(result.appointments.some(a=>a.status==="unknown"||a.status==="pending"||a.status==="not_found"))return wrap(false,null);
 if(typeof auditCoverage!=="function")return wrap(false,null);
 try{
 const audit=await auditCoverage(Object.freeze({...i}));
 if(audit?.verified!==true||audit.accountId!==i.accountId||audit.locationId!==i.locationId||audit.callSid!==i.callSid||audit.conversationId!==i.conversationId||audit.exhaustive!==true||audit.noConfirmedBooking!==true||audit.pendingBooking!==false)return wrap(false,null);
 // An empty link list can also mean a database failure. Do not authorize
 // a negative until the retrieval layer distinguishes those cases.
 if(!result.complete)return wrap(false,null);
 return wrap(true,false);
 }catch{return wrap(false,null);}
 };
}
module.exports={createMissedCallBookingSource};
