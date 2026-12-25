"use strict";
const FIELDS=["terminal","missed","fallbackPending","staffAnswered","aiUnavailable","abandonedBeforeAssistance"];
// Only aggregate assertions from the same verified lifecycle record.
// Opposite assertions are unresolved, not last-write-wins.
function aggregateCallFacts(rows){
 const value=Object.fromEntries(FIELDS.map(f=>[f,null]));
 const conflicts=[],seen=new Map();
 for(const row of rows){
 if(!row||!FIELDS.includes(row.fact)||typeof row.value!=="boolean"||!["twilio_verified","forwarding_verified"].includes(row.source))continue;
 if(!seen.has(row.fact))seen.set(row.fact,new Set());
 seen.get(row.fact).add(row.value);
 }
 for(const f of FIELDS){
 const values=seen.get(f);
 if(values?.size===1)value[f]=[...values][0];
 else if(values?.size>1)conflicts.push(f);
 }
 // Abandonment before assistance contradicts verified staff assistance.
 if(value.abandonedBeforeAssistance===true&&value.staffAnswered===true){
 conflicts.push("abandonment_vs_staff_answer");
 value.abandonedBeforeAssistance=null;value.staffAnswered=null;
 }
 return {value,conflicts,complete:conflicts.length===0&&["terminal","missed","fallbackPending","staffAnswered"].every(f=>value[f]!==null)};
}
function createCallFactSource({db}){
 return async function read(identity){
 const {accountId,locationId,callSid,twilioAccountSid}=identity;
 const r=await db.query("select l.id,f.fact,f.value,f.source from public.clinic_missed_call_lifecycle l left join public.clinic_missed_call_facts f on f.lifecycle_id=l.id where l.account_id=$1 and l.location_id=$2 and l.root_call_sid=$3 and l.twilio_account_sid=$4",[accountId,locationId,callSid,twilioAccountSid]);
 if(!r.rows.length)throw Error("Lifecycle not found");
 const aggregate=aggregateCallFacts(r.rows);
 return {accountId,locationId,callSid,verified:true,value:{...aggregate.value,correlatedAndAuthenticated:aggregate.conflicts.length?null:true},conflicts:aggregate.conflicts,complete:aggregate.complete};
 };
}
module.exports={aggregateCallFacts,createCallFactSource};
