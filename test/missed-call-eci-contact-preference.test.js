"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {CONTACT_PREFERENCE_VERSION,contactPreferenceSchema,createContactPreferenceInterpreter}=require("../eci/contact-preference");
const voice=(...turns)=>({channel:"voice",complete:true,turns:turns.map(([role,message])=>({role,message}))});
const p=message=>["user",message],a=message=>["agent",message];
const q=(input,turn)=>({turn,quote:input.turns[turn-1].message});
const e=(input,preferenceId,mode,action,atTurn,...turns)=>({preferenceId,mode,action,atTurn,evidence:turns.map(t=>q(input,t))});
const review=(input,events)=>({review:{state:"meaningful",patientEvidence:[q(input,1)],events}});
const run=(input,events)=>createContactPreferenceInterpreter({classify:()=>review(input,events)})(input);

test("explicit callback acceptance and unspecified follow-up remain distinct",async()=>{
 const phone=voice(p("Can you check the price?"),a("May we call you later?"),p("Yes, I'll wait for your call."));
 const generic=voice(p("Can you check the price?"),a("Can we get back to you?"),p("Yes please."));
 const r=await run(phone,[e(phone,1,"telephone_callback","accept_offer",3,2,3)]);
 const g=await run(generic,[e(generic,1,"unspecified_follow_up","accept_offer",3,2,3)]);
 assert.equal(r.version,CONTACT_PREFERENCE_VERSION);
 assert.equal(r.summary.telephoneCallback,"requested");
 assert.equal(g.summary.telephoneCallback,"not_requested");
 assert.deepEqual(g.summary.activeModes,["unspecified_follow_up"]);
});

test("direct requests to wait for a call can be grounded on a patient turn alone",async()=>{
 const input=voice(p("I'll wait for the call."));
 const r=await run(input,[e(input,1,"telephone_callback","request",1,1)]);
 assert.equal(r.summary.telephoneCallback,"requested");
});

test("wanting human help immediately is not a later callback, even when one is rejected",async()=>{
 const input=voice(p("Can I speak with staff now?"),a("We can call later."),p("No callback, I need someone now."));
 const r=await run(input,[e(input,1,"human_now","request",1,1),e(input,2,"telephone_callback","reject",3,2,3)]);
 assert.deepEqual(r.summary.activeModes,["human_now"]);
 assert.equal(r.summary.telephoneCallback,"declined_or_withdrawn");
 assert.deepEqual(r.summary.declinedModes,["telephone_callback"]);
 assert.equal(Object.hasOwn(r,"contactPermission"),false);
});

test("correction to a messaging preference supersedes the old callback, not the whole request",async()=>{
 const input=voice(p("Call me later."),a("Okay."),p("Actually, please message on Messenger instead."));
 const r=await run(input,[e(input,1,"telephone_callback","request",1,1),e(input,1,"messenger_reply","correct",3,3)]);
 assert.equal(r.preferences.length,1);assert.equal(r.preferences[0].revision,2);
 assert.deepEqual(r.summary.activeModes,["messenger_reply"]);assert.equal(r.summary.telephoneCallback,"not_requested");
 assert.deepEqual(r.preferences[0].events.map(x=>x.mode),["telephone_callback","messenger_reply"]);
});

test("independent modes can coexist and withdrawing one does not withdraw the other",async()=>{
 const input=voice(p("Please call later and text the address."),a("Okay."),p("No need to call."));
 const r=await run(input,[e(input,1,"telephone_callback","request",1,1),e(input,2,"sms_reply","request",1,1),
  e(input,1,"telephone_callback","withdraw",3,3)]);
 assert.deepEqual(r.summary.activeModes,["sms_reply"]);
 assert.deepEqual(r.summary.withdrawnModes,["telephone_callback"]);
 assert.equal(r.summary.telephoneCallback,"declined_or_withdrawn");
});

test("explicit AI assistance is distinct from immediate human handoff and later contact",async()=>{
 const input=voice(p("No need for staff; can you answer this yourself?"));
 const r=await run(input,[e(input,1,"ai_now","request",1,1),e(input,2,"human_now","reject",1,1)]);
 assert.deepEqual(r.summary.activeModes,["ai_now"]);
 assert.deepEqual(r.summary.declinedModes,["human_now"]);
 assert.equal(r.summary.telephoneCallback,"not_requested");
});

test("meaningful ordinary inquiry with no expressed preference has no contact request",async()=>{
 const input=voice(p("What is the price?"),a("500."),p("Okay, thanks."));
 const r=await run(input,[]);
 assert.equal(r.status,"grounded");assert.deepEqual(r.summary.activeModes,[]);
 assert.equal(r.summary.telephoneCallback,"not_requested");
});

test("a standalone offer or assistant-only evidence cannot create a patient request",async()=>{
 const input=voice(p("What is the price?"),a("Should we call later?"),p("Maybe."));
 for(const events of [
  [e(input,1,"telephone_callback","request",2,1,2)],
  [e(input,1,"telephone_callback","accept_offer",3,3)],
  [e(input,1,"telephone_callback","accept_offer",2,2)]
 ]){
  const r=await run(input,events);assert.equal(r.status,"hold");assert.equal(r.summary,null);
 }
});

test("uncertainty is not absence and competing preferences are not silently resolved",async()=>{
 const input=voice(p("Maybe call later."),a("Okay."),p("Yes please call."),a("Okay."),p("For the other request don't call."));
 const u=await run(input,[e(input,1,"telephone_callback","uncertain",1,1)]);
 assert.equal(u.summary.telephoneCallback,"uncertain");
 const r=await run(input,[e(input,1,"telephone_callback","uncertain",1,1),e(input,1,"telephone_callback","request",3,3),
  e(input,2,"telephone_callback","reject",5,5)]);
 assert.equal(r.summary.telephoneCallback,"conflicting");
});

test("explicit renewed interest and reported satisfaction retain separate history without verifying contact",async()=>{
 const input=voice(p("Don't call later."),a("Okay."),p("Actually, please call."),a("We've connected you."),p("Yes, I spoke to the person."));
 const r=await run(input,[e(input,1,"telephone_callback","reject",1,1),e(input,1,"telephone_callback","renew",3,3),
  e(input,1,"telephone_callback","report_satisfied",5,4,5)]);
 assert.equal(r.preferences[0].revision,2);
 assert.equal(r.summary.telephoneCallback,"reported_satisfied");assert.deepEqual(r.summary.activeModes,[]);
 assert.equal(Object.hasOwn(r.preferences[0],"contactVerified"),false);
 const bad=await run(input,[e(input,1,"telephone_callback","reject",1,1),e(input,1,"telephone_callback","renew",3,3),
  e(input,1,"telephone_callback","report_satisfied",5,2,5)]);
 assert.deepEqual(bad.issues,["invalid_revision_evidence"]);
});

test("unknown, mismatched, terminal and nonchronological events fail closed",async()=>{
 const input=voice(p("Call later."),a("Okay."),p("No need."),a("Okay."),p("Maybe SMS."));
 for(const events of [
  [e(input,2,"telephone_callback","request",1,1)],
  [e(input,1,"telephone_callback","request",1,1),e(input,1,"sms_reply","withdraw",3,3)],
  [e(input,1,"telephone_callback","request",1,1),e(input,1,"telephone_callback","withdraw",3,3),e(input,1,"sms_reply","correct",5,5)],
  [e(input,1,"telephone_callback","request",1,1),e(input,1,"telephone_callback","correct",3,3)],
  [e(input,1,"telephone_callback","request",1,1),e(input,1,"telephone_callback","withdraw",3,3),e(input,2,"sms_reply","request",1,1)],
  [e(input,1,"telephone_callback","request",1,1),e(input,1,"telephone_callback","withdraw",1,1)]
 ]){const r=await run(input,events);assert.equal(r.status,"hold");assert.deepEqual(r.preferences,[]);}
});

test("fabricated, future, duplicate and unauthorized evidence fields do not validate",async()=>{
 const input=voice(p("Call later."),a("Okay."),p("Thanks."));
 const valid=e(input,1,"telephone_callback","request",1,1);
 for(const event of [{...valid,evidence:[{turn:1,quote:"invented"}]},
  {...valid,evidence:[q(input,1),q(input,3)]},{...valid,evidence:[q(input,1),q(input,1)]},
  {...valid,contactPermission:true},{...valid,destination:"+0000000"}]){
  const r=await run(input,[event]);assert.equal(r.status,"hold");assert.equal(r.summary,null);
  assert.equal(JSON.stringify(r).includes("invented"),false);
  assert.equal(JSON.stringify(r).includes("+0000000"),false);
 }
});

test("current chat reply is scoped to trusted Messenger input and supports multiple languages",async()=>{
 const input={channel:"messenger",complete:true,exchanges:[{message:"ตอบในแชทนี้นะคะ",reply:"ได้ค่ะ"}]};
 let calls=0;
 const f=createContactPreferenceInterpreter({classify:({conversation,schema,system,signal})=>{
  calls++;assert.deepEqual(schema,contactPreferenceSchema());assert.match(system,/Trusted current channel: messenger/);
  assert.ok(signal instanceof AbortSignal);
  const ref={turn:1,quote:conversation.turns[0].text};
  return {review:{state:"meaningful",patientEvidence:[ref],events:[
   {preferenceId:1,mode:"current_chat_reply",action:"request",atTurn:1,evidence:[ref]}
  ]}};
 }});
 const r=await f(input);assert.equal(calls,1);assert.deepEqual(r.summary.activeModes,["current_chat_reply"]);
 assert.equal(JSON.stringify(r).includes(input.exchanges[0].message),false);
 const v=voice(p("Reply here."));
 assert.equal((await run(v,[e(v,1,"current_chat_reply","request",1,1)])).status,"hold");
});

test("incomplete and invalid input never call classifier or infer preference",async()=>{
 const input=voice(p("Call..."));
 let calls=0;const f=createContactPreferenceInterpreter({classify:()=>{calls++;return review(input,[]);}});
 for(const item of [{...input,complete:false},{channel:"unsupported",complete:true}]){
  const r=await f(item);assert.equal(r.status,"hold");assert.equal(r.summary,null);
 }
 assert.equal(calls,0);
 const r=await createContactPreferenceInterpreter({classify:()=>({review:{state:"insufficient"}})})(input);
 assert.deepEqual(r.issues,["review_incomplete"]);
});

test("malformed and oversized output hold; timeout does not retry or reveal provider details",async()=>{
 const input=voice(p("Call later."));
 for(const raw of [null,"invalid JSON","x".repeat(32001),{...review(input,[]),sendSms:true},
  {review:{state:"insufficient",events:[]}},{review:{...review(input,[]).review,events:Array(49).fill(e(input,1,"telephone_callback","request",1,1))}}]){
 const r=await createContactPreferenceInterpreter({classify:()=>raw})(input);assert.equal(r.status,"hold");assert.equal(r.summary,null);
 }
 let calls=0,aborted=false;
 const r=await createContactPreferenceInterpreter({timeoutMs:20,classify:({signal})=>{
  calls++;signal.addEventListener("abort",()=>{aborted=true;});return new Promise(()=>{});
 }})(input);
 assert.equal(calls,1);assert.equal(aborted,true);assert.deepEqual(r.issues,["classifier_unavailable"]);
 const f=await createContactPreferenceInterpreter({classify:()=>{throw Error("private detail");}})(input);
 assert.equal(JSON.stringify(f).includes("private detail"),false);
});
