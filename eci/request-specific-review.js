"use strict";
const {normalizeConversation}=require("./conversation-outcome-interpreter");
const {createIntegratedConversationReview}=require("./integrated-conversation-review");

const REQUEST_SPECIFIC_VERSION="eci-request-specific-review-v1";
const MAX_RESPONSE_BYTES=32000;
const REVISIONS=new Set(["open","request","accept_offer","correct","reopen","renew"]);
const ACTIVE=new Set(["pending","awaiting_confirmation","awaiting_verification","uncertain"]);
const UNSCOPED=new Set(["ai_now","other_contact"]);
const SPAN_INSTRUCTION="For each independent request or preference, cite the shortest exact, distinctive patient phrase that identifies that particular request or preference, not an entire turn containing unrelated ones. For a correction cite the current revision, not a superseded one. Never invent or translate a quote. Preserve separate requests and separate contact preferences even when they occur within the same turn. If distinct evidence cannot be established, do not guess.";
// Exact character ranges are transient evidence only. Repeated text within a
// turn has no unique range; do not pick the first occurrence.
function span(c,ref){
  const t=c.turns[ref.turn-1];
  if(t?.role!=="patient"||typeof ref.quote!=="string"||!ref.quote.trim())return null;
  const start=t.text.indexOf(ref.quote);
  if(start<0||t.text.indexOf(ref.quote,start+1)!==-1)return null;
  return {turn:ref.turn,start,end:start+ref.quote.length};
}
function currentSpans(entry,raw,c,idKey){
  let start=0;
  for(let i=0;i<entry.events.length;i++)if(REVISIONS.has(entry.events[i].action))start=i;
  const minTurn=entry.events[start].atTurn;
  const refs=[];
  for(const event of entry.events.slice(start)){
    const source=raw?.review?.events?.find(e=>e[idKey]===entry[idKey]&&e.atTurn===event.atTurn&&e.action===event.action);
    for(const turn of event.evidenceTurns){
      if(turn<minTurn||c.turns[turn-1]?.role!=="patient")continue;
      const r=source?.evidence?.find(e=>e.turn===turn);
      refs.push({turn,range:r?span(c,r):null});
    }
  }
  return refs;
}
function compare(a,b){
  // A containment match is only a candidate association, never semantic
  // proof. Partial overlap, repeated evidence or missing ranges cannot
  // exclude a competing request. Exact disjoint ranges can.
  const pairs=a.flatMap(x=>b.filter(y=>y.turn===x.turn).map(y=>[x.range,y.range]));
  if(!pairs.length)return "no_shared_turn";
  let matched=false,uncertain=false;
  for(const [x,y] of pairs){
    if(!x||!y){uncertain=true;continue;}
    if((x.start<=y.start&&x.end>=y.end)||(y.start<=x.start&&y.end>=x.end))matched=true;
    else if(x.start<y.end&&y.start<x.end)uncertain=true;
  }
  return uncertain?"uncertain":matched?"overlap":"disjoint";
}
function compatible(p,r){
  const required=p.mode==="human_now"?"staff_help":
    ["telephone_callback","unspecified_follow_up"].includes(p.mode)?"follow_up":null;
  return !required||r.kind===required;
}
function project(integrated,c,raw){
  const requests=integrated.lifecycle.status==="grounded"?integrated.lifecycle.requests:null;
  const preferences=integrated.contact.status==="grounded"?integrated.contact.preferences:null;
  const links=[];
  if(c?.complete&&requests&&preferences){
    for(const p of preferences){
      if(UNSCOPED.has(p.mode)){
        links.push({preferenceId:p.preferenceId,preferenceRevision:p.revision,mode:p.mode,state:p.state,
          status:"not_scoped",requestCandidates:[],evidence:"not_applicable"});
        continue;
      }
      // Associate current positive, negative and uncertain observations to
      // compatible current requests only. Never transfer a negative or
      // positive preference globally or into a superseded revision.
      const pRefs=currentSpans(p,raw.contact,c,"preferenceId");
      const candidates=requests.filter(r=>ACTIVE.has(r.state)&&compatible(p,r)).map(r=>({
        requestId:r.requestId,requestRevision:r.revision,
        evidence:compare(currentSpans(r,raw.lifecycle,c,"requestId"),pRefs)
      })).filter(r=>!["no_shared_turn","disjoint"].includes(r.evidence));
      const unique=candidates.length===1&&candidates[0].evidence==="overlap";
      const status=unique?"candidate":candidates.length>1?"ambiguous":candidates.length?"uncertain":"unlinked";
      links.push({preferenceId:p.preferenceId,preferenceRevision:p.revision,mode:p.mode,state:p.state,
        status,requestCandidates:candidates.map(({requestId,requestRevision})=>({requestId,requestRevision})),
        evidence:unique?"contained_patient_spans":candidates.length?"inconclusive_spans":"no_distinct_match"});
    }
  }
  const summaries=requests?.map(r=>({requestId:r.requestId,requestRevision:r.revision,kind:r.kind,state:r.state,
    contactPreferences:links.filter(l=>l.status==="candidate"&&l.requestCandidates[0].requestId===r.requestId)
      .map(({preferenceId,preferenceRevision,mode,state})=>({preferenceId,preferenceRevision,mode,state}))
  }))??null;
  const issues=integrated.issues.filter(issue=>issue!=="contact_binding_unresolved");
  if(links.some(l=>["uncertain","ambiguous","unlinked"].includes(l.status)))issues.push("request_specific_scope_unresolved");
  if(!requests||!preferences||!c?.complete)issues.push("request_specific_evidence_unavailable");
  return {version:REQUEST_SPECIFIC_VERSION,status:issues.length?"hold":"candidate_only",issues,
    requests:summaries,links,unresolvedPreferenceIds:links.filter(l=>!["candidate","not_scoped"].includes(l.status)).map(l=>l.preferenceId),
    // Preserve original result, including safety, previous ambiguity and
    // global callback conflicts. No authority to perform any action.
    integrated};
}
function snapshot(c,channel){
  if(!c)return null;
  if(channel==="voice")return {channel,complete:c.complete,turns:c.turns.map(t=>({role:t.role==="patient"?"user":"agent",message:t.text}))};
  const exchanges=[];
  for(let i=0;i<c.turns.length;i+=2)exchanges.push({message:c.turns[i].text,reply:c.turns[i+1]?.text??null});
  return {channel,complete:c.complete,exchanges};
}
function createRequestSpecificReview({classifyUrgency,classifyBaselineIntent,classifyLifecycle,classifyContact,timeoutMs=6000}={}){
  if([classifyUrgency,classifyBaselineIntent,classifyLifecycle,classifyContact].some(f=>typeof f!=="function")||
    !Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>15000)throw Error("Explicit bounded request review classifiers required");
  return async input=>{
    const c=normalizeConversation(input),stable=snapshot(c,input?.channel);
    // Per invocation capture, never shared across calls. Serialize exactly
    // once and send that same immutable string through the original fold.
    // Only grounded original results may be used for projection.
    const raw={};
    const wrap=(scope,classify)=>async args=>{
      const value=await classify({...args,system:args.system+"\n"+SPAN_INSTRUCTION});
      const serialized=typeof value==="string"?value:JSON.stringify(value);
      if(typeof serialized!=="string"||Buffer.byteLength(serialized,"utf8")>MAX_RESPONSE_BYTES)return null;
      try{raw[scope]=JSON.parse(serialized);}catch{return null;}
      return serialized;
    };
    const review=createIntegratedConversationReview({classifyUrgency,classifyBaselineIntent,
      classifyLifecycle:wrap("lifecycle",classifyLifecycle),classifyContact:wrap("contact",classifyContact),timeoutMs});
    const integrated=await review(stable);
    return project(integrated,c,raw);
  };
}
module.exports={REQUEST_SPECIFIC_VERSION,createRequestSpecificReview};
