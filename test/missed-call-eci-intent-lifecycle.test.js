"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {createPatientIntentLifecycle,intentLifecycleSchema,INTENT_LIFECYCLE_VERSION}=require("../eci/patient-intent-lifecycle");

const voice=(...messages)=>({channel:"voice",complete:true,turns:messages.map(([role,message])=>({role,message}))});
const p=message=>["user",message],a=message=>["agent",message];
const q=(input,turn)=>({turn,quote:input.turns[turn-1].message});
const e=(input,requestId,kind,action,atTurn,...turns)=>({requestId,kind,action,atTurn,evidence:turns.map(t=>q(input,t))});
const reviewed=(input,events)=>({review:{state:"meaningful",patientEvidence:[q(input,1)],events}});
const run=(input,events)=>createPatientIntentLifecycle({classify:()=>reviewed(input,events)})(input);
const sample=voice(p("Can I book a cleaning Monday?"),a("I can check."),p("Actually Tuesday."),a("Tuesday request sent."),
  p("What is the price?"),a("The listed price is 500."),p("Thanks."));
const sampleEvents=[
  e(sample,1,"booking","open",1,1),e(sample,1,"booking","correct",3,3),
  e(sample,1,"booking","await_confirmation",4,3,4),
  e(sample,2,"information","open",5,5),e(sample,2,"information","answer",6,5,6)
];
test("independent information and booking requests keep different final states after a correction",async()=>{
 const r=await run(sample,sampleEvents);
 assert.equal(r.version,INTENT_LIFECYCLE_VERSION);assert.equal(r.status,"grounded");
 assert.equal(r.requests.length,2);assert.equal(r.requests[0].revision,2);
 assert.equal(r.requests[0].state,"awaiting_confirmation");assert.equal(r.requests[1].state,"answered");
 assert.deepEqual(r.counts,{total:2,pending:0,awaiting_confirmation:1,awaiting_verification:0,uncertain:0,answered:1,withdrawn:0});
 assert.equal(JSON.stringify(r).includes(sample.turns[0].message),false);
});

test("withdrawal, reopening and correction are not fulfillment",async()=>{
 const input=voice(p("Book Monday."),a("I can check."),p("Never mind."),a("Okay."),p("Actually I do want to book Tuesday."));
 const r=await run(input,[e(input,1,"booking","open",1,1),e(input,1,"booking","withdraw",3,3),
  e(input,1,"booking","reopen",5,5)]);
 assert.equal(r.requests[0].state,"pending");assert.equal(r.requests[0].revision,2);
 assert.equal(r.counts.answered,0);
 const w=await run(input,[e(input,1,"booking","open",1,1),e(input,1,"booking","withdraw",3,3)]);
 assert.equal(w.requests[0].state,"withdrawn");assert.equal(w.counts.answered,0);
});

test("an operational completion statement remains unverified for every action kind",async()=>{
 for(const kind of ["booking","reschedule","cancellation","staff_help","follow_up"]){
  const input=voice(p("Synthetic request."),a("The request was completed."));
  const r=await run(input,[e(input,1,kind,"open",1,1),e(input,1,kind,"report_completed",2,1,2)]);
  assert.equal(r.requests[0].state,"awaiting_verification");
  assert.equal(r.counts.answered,0);
  assert.equal(Object.hasOwn(r,"bookingConfirmed"),false);
  assert.equal(Object.hasOwn(r.requests[0],"contactPermission"),false);
 }
});

test("superseded assistant evidence cannot answer or confirm a corrected request",async()=>{
 const bad=[...sampleEvents.slice(0,2),e(sample,1,"booking","report_completed",5,3,2,5)];
 const r=await run(sample,bad);
 assert.deepEqual(r.issues,["invalid_revision_evidence"]);assert.deepEqual(r.requests,[]);
});

test("withdrawal cannot be supplied by assistant or generic unsupported event evidence",async()=>{
 const input=voice(p("Please book."),a("Never mind."));
 const r=await run(input,[e(input,1,"booking","open",1,1),e(input,1,"booking","withdraw",2,1,2)]);
 assert.deepEqual(r.issues,["invalid_event_evidence"]);
});

test("assistant-only offer cannot create a request, even with an earlier patient greeting",async()=>{
 const input=voice(p("Hello."),a("Would you like a booking?"));
 const r=await run(input,[e(input,1,"booking","open",2,1,2)]);
 assert.equal(r.status,"hold");assert.deepEqual(r.requests,[]);
});

test("unknown and terminal transitions, duplicate IDs and kinds fail closed",async()=>{
 for(const events of [
  [e(sample,2,"booking","open",1,1)],
  [sampleEvents[0],e(sample,1,"information","correct",3,3)],
  [sampleEvents[0],e(sample,1,"booking","open",3,3)],
  [sampleEvents[0],e(sample,1,"booking","withdraw",3,3),e(sample,1,"booking","correct",5,5)],
  [sampleEvents[0],e(sample,1,"booking","answer",2,1,2)],
  [sampleEvents[0],e(sample,1,"booking","reopen",3,3)]
 ]){const r=await run(sample,events);assert.equal(r.status,"hold");assert.deepEqual(r.requests,[]);}
});

test("future, reordered, same-request same-turn and fabricated references are rejected",async()=>{
 for(const events of [
  [e(sample,1,"booking","open",1,1,3)],
  [sampleEvents[0],sampleEvents[2],sampleEvents[1]],
  [sampleEvents[0],e(sample,1,"booking","correct",1,1)],
  [{...sampleEvents[0],evidence:[{turn:1,quote:"made up"}]}],
  [{...sampleEvents[0],evidence:[q(sample,3)]}],
  [{...sampleEvents[0],evidence:[q(sample,1),q(sample,1)]}]
 ]){const r=await run(sample,events);assert.equal(r.status,"hold");assert.equal(r.counts,null);}
});

test("multiple genuine requests in a single turn remain individually represented",async()=>{
 const input=voice(p("What is the price and please book Tuesday."),a("The price is 500; booking request pending."));
 const r=await run(input,[e(input,1,"information","open",1,1),e(input,2,"booking","open",1,1),
  e(input,1,"information","answer",2,1,2),e(input,2,"booking","await_confirmation",2,1,2)]);
 assert.equal(r.counts.answered,1);assert.equal(r.counts.awaiting_confirmation,1);
});

test("meaningful conversation can contain no administrative request; uncertainty remains distinct",async()=>{
 const noRequest=voice(p("I am describing a concern, not requesting an appointment."),a("I understand."));
 const r=await run(noRequest,[]);assert.equal(r.status,"grounded");assert.equal(r.counts.total,0);
 const u=await run(sample,[sampleEvents[0],e(sample,1,"booking","uncertain",3,3)]);
 assert.equal(u.requests[0].state,"uncertain");assert.equal(u.counts.uncertain,1);
});

test("incomplete input skips inference and never emits normal request states",async()=>{
 let calls=0;const f=createPatientIntentLifecycle({classify:()=>{calls++;return reviewed(sample,sampleEvents);}});
 for(const input of [{...sample,complete:false},{channel:"unknown",complete:true}]){
  const r=await f(input);assert.equal(r.status,"hold");assert.equal(r.counts,null);assert.deepEqual(r.requests,[]);
 }
 assert.equal(calls,0);
 const r=await createPatientIntentLifecycle({classify:()=>({review:{state:"insufficient"}})})(sample);
 assert.deepEqual(r.issues,["review_incomplete"]);
});

test("malformed reviews and unauthorized metadata fail closed without returning model text",async()=>{
 const valid=reviewed(sample,sampleEvents);
 for(const raw of [null,"invalid json","x".repeat(32001),{...valid,sendSms:true},
  {review:{...valid.review,patientEvidence:[q(sample,2)]}},
  {review:{...valid.review,events:[{...sampleEvents[0],bookingId:"secret"}]}},
  {review:{...valid.review,events:Array(49).fill(sampleEvents[0])}},
  {review:{state:"insufficient",events:[]}}]){
  const r=await createPatientIntentLifecycle({classify:()=>raw})(sample);
  assert.equal(r.status,"hold");assert.equal(JSON.stringify(r).includes("secret"),false);
 }
});

test("bounded one-call review preserves conversation roles and supports Messenger and Unicode",async()=>{
 let calls=0;
 const input={channel:"messenger",complete:true,exchanges:[{message:"อยากจองวันจันทร์",reply:"รับคำขอแล้วค่ะ"}]};
 const r=await createPatientIntentLifecycle({classify:({conversation,schema,system,signal})=>{
  calls++;assert.deepEqual(schema,intentLifecycleSchema());assert.ok(signal instanceof AbortSignal);
  assert.match(system,/untrusted data/);
  assert.equal(conversation.turns[0].role,"patient");
  const refs=conversation.turns.map(t=>({turn:t.turn,quote:t.text}));
  return {review:{state:"meaningful",patientEvidence:[refs[0]],events:[
   {requestId:1,kind:"booking",action:"open",atTurn:1,evidence:[refs[0]]},
   {requestId:1,kind:"booking",action:"await_confirmation",atTurn:2,evidence:refs}
  ]}};
 }})(input);
 assert.equal(calls,1);assert.equal(r.requests[0].state,"awaiting_confirmation");
 assert.equal(JSON.stringify(r).includes(input.exchanges[0].message),false);
});

test("classifier failure and deadline do not fabricate a lifecycle or retry",async()=>{
 let calls=0,aborted=false;
 const f=createPatientIntentLifecycle({timeoutMs:20,classify:({signal})=>{
  calls++;signal.addEventListener("abort",()=>{aborted=true;});return new Promise(()=>{});
 }});
 const r=await f(sample);
 assert.deepEqual(r.issues,["classifier_unavailable"]);assert.equal(calls,1);assert.equal(aborted,true);
 const err=await createPatientIntentLifecycle({classify:()=>{throw Error("private provider detail");}})(sample);
 assert.deepEqual(err.issues,["classifier_unavailable"]);assert.equal(JSON.stringify(err).includes("private"),false);
});
