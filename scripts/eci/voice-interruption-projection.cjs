"use strict";
// Experimental patient-history projection, never an audio delivery assertion.
// Only the provider's explicit interruption flag is used. No punctuation,
// duration, or summary heuristics, and no guess at the audible prefix.
const {normalizeConversation}=require("../../eci/conversation-outcome-interpreter");
const {buildSpanCatalog}=require("../../eci/evidence-span-review");
const VERSION="eci-direct-voice-interruption-shadow-v1";
const WITHHELD="[assistant speech withheld: delivery unverified]";
function projectInterruptions(validated,data,{completeConfirmed=false}={}){
 const withheld=[],patientInterruptions=[];
 const turns=validated.turns.map((t,index)=>{
  if(data.transcript[index].interrupted!==true)return t;
  if(t.role==="user"){patientInterruptions.push(index+1);return t;}
  withheld.push(index+1);
  return Object.freeze({role:"agent",message:WITHHELD});
 });
 const patientHistoryComplete=completeConfirmed===true&&patientInterruptions.length===0;
 const input=Object.freeze({channel:"voice",complete:patientHistoryComplete,turns:Object.freeze(turns)});
 const normalized=normalizeConversation(input);
 if(!normalized)throw Error("invalid_interruption_projection");
 if(input.complete)buildSpanCatalog(normalized);
 return Object.freeze({input,withheld:Object.freeze(withheld),patientInterruptions:Object.freeze(patientInterruptions),
  patientHistoryComplete,completeHistory:validated.complete});
}
function interruptionInstruction(projection){
 return "\nTRUSTED SHADOW PROJECTION: Assistant turns "+projection.withheld.join(", ")+" are placeholders for interrupted speech whose delivery is unverified. Never cite these turns or use them to infer a heard answer, fulfilled request, offer, consent, or contact preference. Their original content is unavailable. The complete flag here permits provisional patient-intent observation only: it does not certify that assistant speech was heard. Preserve explicit standalone patient requests and later corrections. A bare acknowledgment or yes after a withheld offer cannot establish what was accepted. Keep uncertain interpretations uncertain. Do not assume missing context or invent evidence.";
}
// The placeholder is not eligible evidence, even if a model emits an exact
// citation or chooses its valid catalog IDs. Frozen validators still run on
// all allowed references; this adds a rejection, never an evidence repair.
function citesWithheld(raw,projection,catalog){
 let parsed;
 try{
  if(typeof raw!=="string"||Buffer.byteLength(raw,"utf8")>32000)return false;
  parsed=JSON.parse(raw);
 }catch{return false;} // original validators reject malformed responses
 const forbidden=new Set(projection.withheld),stack=[parsed];
 while(stack.length){
  const v=stack.pop();
  if(!v||typeof v!=="object")continue;
  if(forbidden.has(v.turn)||forbidden.has(v.atTurn)||
   forbidden.has(catalog?.byId.get(v.startId)?.turn)||forbidden.has(catalog?.byId.get(v.endId)?.turn))return true;
  for(const child of Object.values(v))if(child&&typeof child==="object")stack.push(child);
 }
 return false;
}
module.exports={VERSION,WITHHELD,projectInterruptions,interruptionInstruction,citesWithheld};
