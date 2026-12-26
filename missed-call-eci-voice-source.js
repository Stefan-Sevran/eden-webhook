"use strict";
const {directBindingParams,directBindingWhere}=require("./missed-call-direct-binding");
const {validateSemanticOutcome}=require("./eci/semantic-outcome");
function createEciVoiceEvidenceSource({db,interpreterVersion}){
 if(typeof interpreterVersion!=="string"||!interpreterVersion.trim())throw Error("ECI interpreter version required");
 return async function conversation(i){
 const envelope=value=>({accountId:i.accountId,locationId:i.locationId,callSid:i.callSid,verified:true,value});
 const unknown=urgent=>envelope({reviewed:null,resolved:null,urgent:urgent?true:null,outstandingIntent:null,declined:null,callbackRequested:null});
 const direct=directBindingParams(i);
 if(!i.conversationId||(!i.aiCallSid&&!direct))return unknown(false);
 let rows;
 try{
 const r=direct?await db.query("select e.outcome,e.interpreter_version from public.clinic_missed_call_verified_direct_bindings d join public.clinic_eci_voice_evidence e on e.lifecycle_id=d.lifecycle_id where "+directBindingWhere,direct)
 :await db.query("select e.outcome,e.interpreter_version from public.clinic_missed_call_lifecycle l join public.clinic_eci_voice_evidence e on e.lifecycle_id=l.id where l.account_id=$1 and l.location_id=$2 and l.root_call_sid=$3 and l.conversation_id=$4 and l.ai_call_sid=$5 and l.twilio_account_sid=$6 and l.caller=$7",[i.accountId,i.locationId,i.callSid,i.conversationId,i.aiCallSid,i.twilioAccountSid,i.caller]);
 rows=r.rows;
 }catch{return unknown(false);}
 const urgent=rows.some(r=>r.outcome?.urgent===true);
 const selected=rows.filter(r=>r.interpreter_version===interpreterVersion).map(r=>validateSemanticOutcome(r.outcome));
 if(!selected.length||selected.some(r=>r.status!=="validated"))return unknown(urgent);
 const first=selected[0].outcome;
 if(selected.some(r=>Object.keys(first).some(k=>r.outcome[k]!==first[k])))return unknown(urgent);
 if(urgent&&first.urgent!==true)return unknown(true);
 return envelope(first);
 };
}
module.exports={createEciVoiceEvidenceSource};
