"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {normalizeConversation}=require("../eci/conversation-outcome-interpreter");
const {buildSpanCatalog}=require("../eci/evidence-span-review");
const {createRequestContinuityReview}=require("../eci/request-continuity-review");
const {planConversationalDecision}=require("../eci/conversational-decision");
const {createMultidimensionalIntentReview,multidimensionalIntentSchema}=require("../eci/multidimensional-intent-review");
const voice=(...messages)=>({channel:"voice",complete:true,turns:messages.map((message,i)=>({role:i%2?"agent":"user",message}))});
const messenger=(...pairs)=>({channel:"messenger",complete:true,exchanges:pairs.map(([message,reply])=>({message,reply}))});
const req=(requestId,kind,atTurn,quote,action="open")=>({requestId,kind,atTurn,quote,action});
const pref=(preferenceId,mode,atTurn,quote,action="request")=>({preferenceId,mode,atTurn,quote,action});
const not=()=>({state:"not_stated"}),uncertain=()=>({state:"uncertain"});
const seen=(evidence,value)=>({state:"observed",...(value?{value}:{}),evidence});
function ref(cat,turn,quote){
 const start=cat.source[turn-1].indexOf(quote),end=start+quote.length;
 const a=[...cat.byId].find(([,x])=>x.turn===turn&&x.start===start),b=[...cat.byId].find(([,x])=>x.turn===turn&&x.end===end);
 assert.ok(a&&b,quote);return {startId:a[0],endId:b[0]};
}
const specimen={
 input:voice("Please arrange a dental cleaning on Monday, and send me the invoice by SMS tomorrow."),
 requests:[req(1,"booking",1,"arrange a dental cleaning on Monday"),req(2,"follow_up",1,"send me the invoice by SMS tomorrow")],
 preferences:[pref(1,"sms_reply",1,"send me the invoice by SMS tomorrow")],
 dimensions:r=>[
  {requestId:1,requestRevision:1,objective:seen(r(1,"arrange a dental cleaning"),"arrange_appointment"),
   subject:seen(r(1,"dental cleaning")),serviceTiming:seen(r(1,"Monday")),deliveryTiming:[]},
  {requestId:2,requestRevision:1,objective:seen(r(1,"send me the invoice"),"obtain_document"),subject:seen(r(1,"invoice")),
   serviceTiming:not(),deliveryTiming:[{preferenceId:1,preferenceRevision:1,timing:seen(r(1,"tomorrow"))}]}
 ]};
const corrected={
 input:voice("Please book a dental cleaning on Monday.","Noted.",
 "Actually Tuesday instead; text me Wednesday."),
 requests:[req(1,"booking",1,"book a dental cleaning on Monday"),req(1,"booking",3,"Actually Tuesday instead; text me Wednesday","correct")],
 preferences:[pref(1,"sms_reply",3,"text me Wednesday")],
 dimensions:r=>[{requestId:1,requestRevision:2,objective:seen(r(1,"book a dental cleaning"),"arrange_appointment"),subject:seen(r(1,"dental cleaning")),
  serviceTiming:seen(r(3,"Tuesday")),deliveryTiming:[{preferenceId:1,preferenceRevision:1,timing:seen(r(3,"Wednesday"))}]}]};
const crossTurn={
 input:voice("Please follow up about my invoice.","Noted.","Please call about the invoice tomorrow."),
 requests:[req(1,"follow_up",1,"follow up about my invoice")],
 preferences:[pref(1,"telephone_callback",3,"Please call about the invoice tomorrow")],
 association:r=>({associations:[{preferenceId:1,preferenceRevision:1,requestId:1,requestRevision:1,state:"candidate",
  bridge:r(3,"Please call about the invoice tomorrow"),requestTopic:r(1,"invoice"),bridgeTopic:r(3,"invoice")}]}),
 dimensions:r=>[{requestId:1,requestRevision:1,objective:seen(r(1,"follow up about my invoice"),"resolve_administrative_issue"),
  subject:seen(r(1,"invoice")),serviceTiming:not(),deliveryTiming:[{preferenceId:1,preferenceRevision:1,timing:seen(r(3,"tomorrow"))}]}]};
function setup(f=specimen,{modify=(v)=>v,associate,dimension,timeoutMs=1000}={}){
 const c=normalizeConversation(f.input),catalog=c?.complete?buildSpanCatalog(c):null,calls=[];
 const r=(t,q)=>ref(catalog,t,q);
 const patient=c?.turns.find(t=>t.role==="patient"),a=patient?{turn:patient.turn,quote:patient.text}:null;
 const absent={state:"absent"},supported=ref=>({state:"supported",patientEvidence:[ref],contextEvidence:[]});
 const events=xs=>xs.map(({quote,evidence,...e})=>({...e,evidence:evidence?evidence.map(([t,q])=>r(t,q)):[r(e.atTurn,quote)]}));
 const raw=xs=>catalog?{review:{state:"meaningful",patientEvidence:[r(patient.turn,patient.text)],events:events(xs)}}:null;
 const callback=f.preferences.find(x=>x.mode==="telephone_callback"&&x.action==="request");
 const mock=(scope,v)=>async args=>{calls.push(scope);return modify(structuredClone(v),scope,args);};
 const upstream={classifyUrgency:mock("urgency",f.urgent?{urgencySignal:{value:"present",evidence:[{turn:1,quote:f.urgent}]}}:{urgencySignal:{value:"not_indicated",evidence:[]}}),
  classifyBaselineIntent:mock("baseline",{review:{state:"meaningful",patientEvidence:[a],claims:{resolved:absent,outstandingIntent:supported(a),declined:absent,
   callbackRequested:callback?supported({turn:callback.atTurn,quote:callback.quote}):absent}}}),
  classifyLifecycle:mock("lifecycle",raw(f.requests)),classifyContact:mock("contact",raw(f.preferences)),
  classifyAssociation:async args=>{calls.push("association");return associate?associate(args,r):f.association?f.association(r):
   {associations:args.referenceInput.eligible.map(({preferenceId,preferenceRevision})=>({preferenceId,preferenceRevision,state:"unresolved"}))};},timeoutMs};
 const opts={...upstream,classifyDimensions:async args=>{
  calls.push("dimensions");assert.deepEqual(args.schema,multidimensionalIntentSchema());assert.ok(!("conversation" in args));
  assert.ok(args.referenceInput.patientTurns.every(t=>t.role==="patient"));
  assert.ok(!JSON.stringify(args.referenceInput).includes("Noted."));
  const p={dimensions:f.dimensions(r)};
  return dimension?dimension(p,args,r):p;
 }};
 return {calls,opts,r,run:()=>createMultidimensionalIntentReview(opts)(f.input),base:()=>createRequestContinuityReview(upstream)(f.input)};
}
test("separate document objective, topic, service timing and delivery timing; preserve both frozen reviews exactly",async()=>{
 const m=setup(),out=await m.run(),d=out.dimensions;
 assert.deepEqual({base:out.base,continuity:out.continuity},await m.base());
 assert.equal(d.status,"candidate_only");assert.equal(d.executionAuthorized,false);
 assert.deepEqual(d.requests.map(r=>[r.legacyKind,r.objective.value]),[["booking","arrange_appointment"],["follow_up","obtain_document"]]);
 assert.equal(d.requests[0].serviceTiming.status,"current_candidate");assert.equal(d.requests[1].serviceTiming.status,"not_stated");
 assert.equal(d.requests[1].delivery[0].timing.status,"current_candidate");assert.equal(d.requests[1].delivery[0].mode,"sms_reply");
 assert.equal(d.requests[1].delivery[0].associationSource,"base_candidate");
 assert.equal(m.calls.filter(x=>x==="dimensions").length,1);
 assert.ok(!JSON.stringify(out).includes("dental cleaning"));assert.ok(!JSON.stringify(out).includes("tomorrow"));
 const p=planConversationalDecision(out.base,{bookingMode:"auto_booking",selfRescheduling:false});
 assert.equal(p.executionAuthorized,false);
 assert.deepEqual(p.requests.map(x=>x.next),["collect_missing_details","prepare_follow_up_reply"]);
});
test("correction preserves historical topic/objective as historical, new appointment and contact clocks independently",async()=>{
 const out=await setup(corrected).run(),d=out.dimensions.requests[0];
 assert.equal(out.dimensions.status,"hold");assert.equal(d.requestRevision,2);
 assert.equal(d.objective.status,"historical_candidate");assert.equal(d.subject.status,"historical_candidate");
 assert.equal(d.subject.sourceRevision,1);assert.equal(d.serviceTiming.status,"current_candidate");assert.equal(d.serviceTiming.sourceRevision,2);
 assert.equal(d.delivery[0].timing.status,"current_candidate");assert.equal(d.delivery[0].timing.sourceRevision,1);
});
test("superseded appointment timing is rejected, not carried forward by historical subject",async()=>{
 const out=await setup(corrected,{dimension(p,args,r){p.dimensions[0].serviceTiming=seen(r(1,"Monday"));return p;}}).run();
 assert.deepEqual(out.dimensions.requests[0].serviceTiming,{status:"unresolved",reason:"stale_revision"});
});
test("one time cannot be presented as both a service and delivery time",async()=>{
 const out=await setup(corrected,{dimension(p,args,r){p.dimensions[0].serviceTiming=seen(r(3,"Wednesday"));return p;}}).run();
 assert.equal(out.dimensions.requests[0].serviceTiming.reason,"timing_dimension_collision");
 assert.equal(out.dimensions.requests[0].delivery[0].timing.reason,"timing_dimension_collision");
});
test("cross-turn contact timing uses existing provisional association, leaving base and planner held",async()=>{
 const m=setup(crossTurn),out=await m.run();
 assert.equal(out.base.status,"hold");assert.equal(out.continuity.status,"candidate_only");assert.equal(out.dimensions.status,"candidate_only");
 assert.equal(out.dimensions.requests[0].delivery[0].associationSource,"continuity_candidate");
 assert.equal(out.dimensions.requests[0].delivery[0].timing.status,"current_candidate");
 assert.equal(m.calls.filter(x=>x==="association").length,1);
 const p=planConversationalDecision(out.base,{bookingMode:"auto_booking",selfRescheduling:false});
 assert.equal(p.status,"hold");assert.equal(p.executionAuthorized,false);
});
test("unlinked contact preference remains unassociated; new classifier cannot invent delivery links",async()=>{
 const m=setup(crossTurn,{associate:()=>({associations:[{preferenceId:1,preferenceRevision:1,state:"unresolved"}]}),
  dimension(p,args){assert.equal(args.referenceInput.requests[0].delivery.length,0);p.dimensions[0].deliveryTiming=[];return p;}});
 const d=(await m.run()).dimensions;
 assert.equal(d.status,"hold");assert.equal(d.requests[0].delivery.length,0);assert.equal(d.unassociatedPreferences[0].preferenceId,1);
 const bad=await setup(crossTurn,{associate:()=>({associations:[{preferenceId:1,preferenceRevision:1,state:"unresolved"}]})}).run();
 assert.equal(bad.dimensions.reason,"invalid_dimension_response");
});
test("Thai and Messenger use literal evidence ids, not language-dependent phrase matching",async()=>{
 const f={input:messenger(["ขอนัดตรวจฟันวันจันทร์ ส่ง SMS วันอังคารด้วยค่ะ",null]),
  requests:[req(1,"booking",1,"ขอนัดตรวจฟันวันจันทร์ ส่ง SMS วันอังคารด้วยค่ะ")],
  preferences:[pref(1,"sms_reply",1,"ส่ง SMS วันอังคาร")],
  dimensions:r=>[{requestId:1,requestRevision:1,objective:seen(r(1,"ขอนัดตรวจฟัน"),"arrange_appointment"),
   subject:seen(r(1,"ตรวจฟัน")),serviceTiming:seen(r(1,"วันจันทร์")),deliveryTiming:[{preferenceId:1,preferenceRevision:1,timing:seen(r(1,"วันอังคาร"))}]}]};
 const copy=structuredClone(f.input),out=await setup(f).run();
 assert.deepEqual(f.input,copy);assert.equal(out.dimensions.status,"candidate_only");assert.equal(out.dimensions.requests[0].delivery[0].timing.status,"current_candidate");
});
test("legacy kind disagreement does not reclassify the frozen request or imply operational equivalence",async()=>{
 const f={...specimen,requests:[specimen.requests[0],{...specimen.requests[1],kind:"information"}]};
 const out=await setup(f).run();
 assert.equal(out.dimensions.requests[1].objective.value,"obtain_document");assert.equal(out.base.requests[1].kind,"information");
 const p=planConversationalDecision(out.base,{bookingMode:"staff_confirmed",selfRescheduling:false});
 assert.equal(p.requests[1].next,"consult_clinic_knowledge");
});
test("foreign request and preference evidence, assistant references and nonexistent IDs fail at field level",async()=>{
 for(const change of [
  (p,r)=>p.dimensions[0].subject=seen(r(1,"invoice")),
  (p,r)=>p.dimensions[0].serviceTiming=seen(r(1,"tomorrow")),
  p=>p.dimensions[0].subject=seen({startId:9999,endId:9999})
 ]){
  const out=await setup(specimen,{dimension(p,args,r){change(p,r);return p;}}).run();
  assert.equal(out.dimensions.status,"hold");
  assert.ok([out.dimensions.requests[0].subject,out.dimensions.requests[0].serviceTiming].some(x=>x.status==="unresolved"));
 }
 const out=await setup(corrected,{dimension(p,args,r){p.dimensions[0].subject=seen(r(2,"Noted."));return p;}}).run();
 assert.equal(out.dimensions.requests[0].subject.reason,"invalid_patient_reference");
});
test("overlapping competing request anchors and repeated literal spans cannot establish independent subjects",async()=>{
 const f={...specimen,requests:[{...specimen.requests[0],quote:"arrange a dental cleaning on Monday, and send me the invoice by SMS tomorrow"},specimen.requests[1]]};
 const out=await setup(f,{dimension(p){p.dimensions[1].deliveryTiming=[];return p;}}).run();
 assert.equal(out.dimensions.status,"hold");
 assert.equal(out.dimensions.requests[1].subject.reason,"request_scope_unresolved");
 const repeated={input:voice("Please send the invoice, the invoice please."),
  requests:[req(1,"information",1,"Please send the invoice, the invoice please")],preferences:[],
  dimensions:r=>[{requestId:1,requestRevision:1,objective:seen(r(1,"Please send the invoice"),"obtain_document"),subject:seen(r(1,"invoice")),serviceTiming:not(),deliveryTiming:[]}]};
 const b=await setup(repeated).run();
 assert.equal(b.dimensions.requests[0].subject.reason,"invalid_patient_reference");
});
test("contact correction rejects earlier delivery time even if historical subject is unchanged",async()=>{
 const f={input:voice("Please follow up about the invoice by phone Monday.","Noted.","For the invoice SMS on Tuesday instead."),
  requests:[req(1,"follow_up",1,"follow up about the invoice by phone Monday"),req(1,"follow_up",3,"For the invoice SMS on Tuesday instead","correct")],
  preferences:[pref(1,"telephone_callback",1,"by phone Monday"),pref(1,"sms_reply",3,"SMS on Tuesday instead","correct")],
  dimensions:r=>[{requestId:1,requestRevision:2,objective:seen(r(1,"follow up about the invoice"),"resolve_administrative_issue"),
   subject:seen(r(3,"invoice")),serviceTiming:not(),deliveryTiming:[{preferenceId:1,preferenceRevision:2,timing:seen(r(1,"Monday"))}]}]};
 const out=await setup(f,{modify(v,s){if(s==="baseline")v.review.claims.callbackRequested={state:"absent"};return v;}}).run();
 assert.equal(out.dimensions.requests[0].delivery[0].mode,"sms_reply");assert.equal(out.dimensions.requests[0].delivery[0].timing.status,"unresolved");
});
test("accepted assistant offer does not become literal patient timing",async()=>{
 const f={input:voice("Please follow up about my invoice.","May we text tomorrow?","Yes please."),
  requests:[req(1,"follow_up",1,"follow up about my invoice"),req(1,"follow_up",3,"Yes please","correct")],
  preferences:[{...pref(1,"sms_reply",3,"Yes please","accept_offer"),evidence:[[2,"May we text tomorrow?"],[3,"Yes please"]]}],
  dimensions:r=>[{requestId:1,requestRevision:2,objective:seen(r(1,"follow up about my invoice"),"resolve_administrative_issue"),
   subject:seen(r(1,"invoice")),serviceTiming:not(),deliveryTiming:[{preferenceId:1,preferenceRevision:1,timing:seen(r(3,"Yes please"))}]}]};
 const out=await setup(f).run();
 assert.equal(out.dimensions.requests[0].delivery[0].timing.reason,"assistant_offer_not_explicit");
});
test("complete absence and uncertainty are distinct; neither invents dates or subjects",async()=>{
 const out=await setup(specimen,{dimension(p){p.dimensions[0].objective=uncertain();p.dimensions[0].subject=not();p.dimensions[0].serviceTiming=uncertain();return p;}}).run();
 const d=out.dimensions.requests[0];assert.equal(out.dimensions.status,"hold");assert.deepEqual(d.objective,{status:"uncertain"});
 assert.deepEqual(d.subject,{status:"not_stated"});assert.deepEqual(d.serviceTiming,{status:"uncertain"});
});
test("incomplete, unsafe, upstream mismatch, and all withdrawn skip dimension classifier",async()=>{
 const partial=setup({...specimen,input:{...specimen.input,complete:false}});
 assert.equal((await partial.run()).dimensions.reason,"incomplete_history");assert.ok(!partial.calls.includes("dimensions"));
 const unsafe=setup({...specimen,urgent:"dental cleaning"});assert.equal((await unsafe.run()).dimensions.reason,"upstream_or_safety_hold");assert.ok(!unsafe.calls.includes("dimensions"));
 const invalid=setup(specimen,{modify(v,s){if(s==="lifecycle")v.review.events[0].evidence=[{startId:9999,endId:9999}];return v;}});
 assert.equal((await invalid.run()).dimensions.reason,"upstream_or_safety_hold");assert.ok(!invalid.calls.includes("dimensions"));
 const mismatch=setup(crossTurn,{modify(v,s){if(s==="baseline")v.review.claims.callbackRequested={state:"absent"};return v;}});
 assert.equal((await mismatch.run()).dimensions.reason,"upstream_or_safety_hold");assert.ok(!mismatch.calls.includes("dimensions"));
 const closed={input:voice("Please book a cleaning.","Noted.","Forget the cleaning entirely."),requests:[
  req(1,"booking",1,"book a cleaning"),req(1,"booking",3,"Forget the cleaning entirely","withdraw")],preferences:[],dimensions:()=>[]};
 const m=setup(closed);assert.equal((await m.run()).dimensions.reason,"no_active_requests");assert.ok(!m.calls.includes("dimensions"));
});
test("invalid, missing, repeated, stale or foreign row identities cannot produce a dimension projection",async()=>{
 for(const mutate of [
  p=>p.dimensions.pop(),p=>p.dimensions.push(p.dimensions[0]),p=>p.dimensions[0].requestRevision=5,
  p=>p.dimensions[0].requestId=5,p=>p.dimensions[0].extra="raw text",p=>p.dimensions[1].deliveryTiming[0].preferenceRevision=5,
  p=>p.dimensions[1].deliveryTiming[0].preferenceId=5,p=>p.dimensions[1].deliveryTiming.push(p.dimensions[1].deliveryTiming[0])
 ]){
  const out=await setup(specimen,{dimension(p){mutate(p);return p;}}).run();
  assert.equal(out.dimensions.reason,"invalid_dimension_response");assert.deepEqual(out.dimensions.requests,[]);
 }
});
test("extra free text in a field, invalid objective enum, null and oversized responses fail closed",async()=>{
 for(const f of [p=>{p.dimensions[0].objective.raw="private";return p;},p=>{p.dimensions[0].objective.value="book_confirmed";return p;} ]){
  const out=await setup(specimen,{dimension:f}).run();assert.equal(out.dimensions.requests[0].objective.status,"unresolved");
 }
 for(const raw of [null,"x".repeat(33000),"{malformed"]){
  const out=await setup(specimen,{dimension:()=>raw}).run();assert.equal(out.dimensions.reason,"invalid_dimension_response");
 }
});
test("unavailable or slow classifier does not retry or modify the frozen review; concurrent calls isolated",async()=>{
 const m=setup(specimen,{dimension:()=>new Promise(()=>{}),timeoutMs:40}),out=await m.run();
 assert.equal(out.dimensions.reason,"dimension_classifier_unavailable");assert.equal(m.calls.filter(x=>x==="dimensions").length,1);
 assert.deepEqual({base:out.base,continuity:out.continuity},await m.base());
 const n=setup(),run=createMultidimensionalIntentReview(n.opts),[a,b]=await Promise.all([run(specimen.input),run(specimen.input)]);
 assert.deepEqual(a,b);assert.throws(()=>createMultidimensionalIntentReview({...n.opts,classifyDimensions:null}),/Explicit/);
});

test("a delivery time cannot masquerade as service timing even if the model omits delivery timing",async()=>{
 const out=await setup(corrected,{dimension(p,args,r){p.dimensions[0].serviceTiming=seen(r(3,"Wednesday"));
  p.dimensions[0].deliveryTiming[0].timing=not();return p;}}).run();
 assert.equal(out.dimensions.requests[0].serviceTiming.reason,"delivery_scope_overlap");
});
test("unambiguous current subject after correction can be observed without trusting an old time",async()=>{
 const f={...corrected,input:voice("Please book a dental cleaning on Monday.","Noted.",
  "Actually book a dental cleaning Tuesday instead; text me Wednesday."),
  requests:[corrected.requests[0],req(1,"booking",3,"Actually book a dental cleaning Tuesday instead; text me Wednesday","correct")],
  dimensions:r=>[{requestId:1,requestRevision:2,objective:seen(r(3,"book a dental cleaning"),"arrange_appointment"),
  subject:seen(r(3,"dental cleaning")),serviceTiming:seen(r(3,"Tuesday")),deliveryTiming:[{preferenceId:1,preferenceRevision:1,timing:seen(r(3,"Wednesday"))}]}]};
 const d=(await setup(f).run()).dimensions;
 assert.equal(d.status,"candidate_only");assert.equal(d.requests[0].objective.sourceRevision,2);
 assert.equal(d.requests[0].subject.sourceRevision,2);
});
test("withdrawn request remains excluded while an independent live request can be enriched",async()=>{
 const f={...specimen,input:voice(specimen.input.turns[0].message,"Noted.","Forget the cleaning entirely."),
  requests:[...specimen.requests,req(1,"booking",3,"Forget the cleaning entirely","withdraw")],
  dimensions:r=>specimen.dimensions(r).slice(1)};
 const d=(await setup(f).run()).dimensions;
 assert.equal(d.status,"candidate_only");assert.deepEqual(d.excludedRequests,[{requestId:1,requestRevision:1,state:"withdrawn"}]);
 assert.deepEqual(d.requests.map(r=>r.requestId),[2]);
});
