"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {createRequestSpecificReview}=require("../eci/request-specific-review");
const {createIntegratedConversationReview}=require("../eci/integrated-conversation-review");
const {normalizeConversation}=require("../eci/conversation-outcome-interpreter");

const voice=(...messages)=>({channel:"voice",complete:true,turns:messages.map(([role,message])=>({role,message}))});
const p=message=>["user",message],a=message=>["agent",message];
const q=(turn,quote)=>({turn,quote});
const req=(requestId,kind,action,atTurn,...evidence)=>({requestId,kind,action,atTurn,evidence});
const pref=(preferenceId,mode,action,atTurn,...evidence)=>({preferenceId,mode,action,atTurn,evidence});
function options(input,events,preferences,{signal="not_indicated",calls=[]}={}){
  const c=normalizeConversation(input),first=c.turns.find(t=>t.role==="patient");
  const anchor=q(first.turn,first.text);
  const absent={state:"absent"};
  const semantic={review:{state:"meaningful",patientEvidence:[anchor],claims:{resolved:absent,outstandingIntent:absent,declined:absent,callbackRequested:absent}}};
  const response=(key,data)=>async args=>{calls.push({key,system:args.system});return structuredClone(data);};
  return {classifyUrgency:response("urgency",{urgencySignal:{value:signal,evidence:signal==="present"?[anchor]:[]}}),
    classifyBaselineIntent:response("baseline",semantic),
    classifyLifecycle:response("lifecycle",{review:{state:"meaningful",patientEvidence:[anchor],events}}),
    classifyContact:response("contact",{review:{state:"meaningful",patientEvidence:[anchor],events:preferences}})};
}
const phone="Please call me about the estimate tomorrow.";
const sms="Please SMS me the clinic address.";
const combined=voice(p(phone+" "+sms));
const twoRequests=[req(1,"follow_up","open",1,q(1,phone)),req(2,"follow_up","open",1,q(1,sms))];
const twoPrefs=[pref(1,"telephone_callback","request",1,q(1,"call me about the estimate")),
  pref(2,"sms_reply","request",1,q(1,"SMS me the clinic address"))];
const run=(input,events,prefs,config)=>createRequestSpecificReview(options(input,events,prefs,config))(input);
const tuple=r=>[r.requestId,r.requestRevision,r.contactPreferences.map(p=>[p.preferenceId,p.preferenceRevision,p.mode,p.state])];

test("separate same-turn requests receive distinct candidate preferences without replacing the original hold",async()=>{
  const calls=[];
  const r=await run(combined,twoRequests,twoPrefs,{calls});
  assert.deepEqual(r.requests.map(tuple),[[1,1,[[1,1,"telephone_callback","requested"]]],[2,1,[[2,1,"sms_reply","requested"]]]]);
  assert.equal(r.status,"candidate_only");
  assert.equal(r.integrated.status,"hold");
  assert.deepEqual(r.integrated.links.map(l=>l.status),["ambiguous","ambiguous"]);
  assert.deepEqual(r.links.map(l=>l.evidence),["contained_patient_spans","contained_patient_spans"]);
  assert.deepEqual(r.unresolvedPreferenceIds,[]);
  assert.deepEqual(calls.map(c=>c.key),["urgency","baseline","lifecycle","contact"]);
  assert.equal(calls[0].system.includes("shortest exact, distinctive"),false);
  assert.equal(calls[1].system.includes("shortest exact, distinctive"),false);
  assert.equal(calls[2].system.includes("shortest exact, distinctive"),true);
  assert.equal(calls[3].system.includes("shortest exact, distinctive"),true);
  const serialized=JSON.stringify(r);
  assert.ok(!serialized.includes(phone)&&!serialized.includes(sms)&&!serialized.includes("call me about the estimate"));
});
test("whole-turn evidence and repeated phrases never arbitrarily choose IDs",async()=>{
  const all=combined.turns[0].message;
  const r=await run(combined,twoRequests.map(e=>({...e,evidence:[q(1,all)]})),twoPrefs);
  assert.equal(r.status,"hold");assert.deepEqual(r.links.map(l=>l.status),["ambiguous","ambiguous"]);
  assert.deepEqual(r.unresolvedPreferenceIds,[1,2]);
  assert.ok(r.requests.every(r=>r.contactPreferences.length===0));
  const repeated=voice(p("Call me about my cleaning. Call me about my filling."));
  const x=await run(repeated,[req(1,"follow_up","open",1,q(1,"Call me about my cleaning."))],
    [pref(1,"telephone_callback","request",1,q(1,"Call me"))]);
  assert.equal(x.links[0].status,"uncertain");
  assert.equal(x.status,"hold");
});
test("partial overlap cannot defeat an otherwise plausible competing request",async()=>{
  const input=voice(p("Please call about the cleaning estimate and send details."));
  const r=await run(input,[req(1,"follow_up","open",1,q(1,"Please call about the cleaning estimate")),
    req(2,"follow_up","open",1,q(1,"cleaning estimate and send details"))],
    [pref(1,"telephone_callback","request",1,q(1,"about the cleaning estimate"))]);
  assert.equal(r.links[0].status,"ambiguous");
  assert.equal(r.status,"hold");
});
test("disjoint evidence or incompatible request kind cannot establish a contact association",async()=>{
  const r=await run(combined,[req(1,"follow_up","open",1,q(1,sms))],twoPrefs.slice(0,1));
  assert.equal(r.links[0].status,"unlinked");assert.equal(r.status,"hold");
  const x=await run(combined,[req(1,"booking","open",1,q(1,phone))],twoPrefs.slice(0,1));
  assert.equal(x.links[0].status,"unlinked");
});
test("latest revision invalidates earlier associations without modifying old observations",async()=>{
  const input=voice(p("Please call me about Thursday."),a("Certainly."),p("Actually Friday instead."));
  const r=await run(input,[req(1,"follow_up","open",1,q(1,"Please call me about Thursday.")),
    req(1,"follow_up","correct",3,q(3,"Actually Friday instead."))],
    [pref(1,"telephone_callback","request",1,q(1,"Please call me"))]);
  assert.equal(r.requests[0].requestRevision,2);assert.equal(r.links[0].status,"unlinked");
  assert.equal(r.integrated.contact.summary.telephoneCallback,"requested");
  assert.equal(r.requests[0].contactPreferences.length,0);
});
test("a corrected channel is scoped only to the current preference and request revisions",async()=>{
  const input=voice(p("Call me with my estimate."),a("OK."),p("SMS me the estimate instead."));
  const r=await run(input,[req(1,"follow_up","open",1,q(1,"Call me with my estimate.")),
    req(1,"follow_up","correct",3,q(3,"SMS me the estimate instead."))],
    [pref(1,"telephone_callback","request",1,q(1,"Call me")),
     pref(1,"sms_reply","correct",3,q(3,"SMS me"))]);
  assert.deepEqual(r.requests.map(tuple),[[1,2,[[1,2,"sms_reply","requested"]]]]);
  assert.equal(r.links.length,1);assert.equal(r.integrated.contact.summary.telephoneCallback,"not_requested");
});
test("opposite telephone preferences stay request-specific and do not erase global conflict",async()=>{
  const yes="Call me about the estimate.",no="Do not call me about the address.";
  const input=voice(p(yes+" "+no));
  const r=await run(input,[req(1,"follow_up","open",1,q(1,yes)),req(2,"follow_up","open",1,q(1,no))],
    [pref(1,"telephone_callback","request",1,q(1,yes)),pref(2,"telephone_callback","reject",1,q(1,no))]);
  assert.deepEqual(r.requests.map(tuple),[[1,1,[[1,1,"telephone_callback","requested"]]],[2,1,[[2,1,"telephone_callback","declined"]]]]);
  assert.equal(r.integrated.contact.summary.telephoneCallback,"conflicting");
  assert.equal(r.status,"hold");assert.ok(r.issues.includes("conflicting_callback_preferences"));
});
test("withdrawn and answered requests are retained but not assigned current contact candidates",async()=>{
  const input=voice(p("Call me about booking."),a("OK."),p("Forget the booking."));
  const r=await run(input,[req(1,"booking","open",1,q(1,"Call me about booking.")),
    req(1,"booking","withdraw",3,q(3,"Forget the booking."))],[pref(1,"telephone_callback","request",1,q(1,"Call me"))]);
  assert.equal(r.requests[0].state,"withdrawn");assert.equal(r.links[0].status,"unlinked");
  const answered=voice(p("SMS me the price."),a("The price is 500."),p("Thanks."));
  const x=await run(answered,[req(1,"information","open",1,q(1,"SMS me the price.")),
    req(1,"information","answer",2,q(1,"SMS me the price."),q(2,"The price is 500."))],
    [pref(1,"sms_reply","request",1,q(1,"SMS me"))]);
  assert.equal(x.requests[0].state,"answered");assert.equal(x.links[0].status,"unlinked");
});
test("grounded safety remains visible and independent even when a contact scope cannot be established",async()=>{
  const input=voice(p("This is a medical emergency. Do not call me."));
  const r=await run(input,[],[pref(1,"telephone_callback","reject",1,q(1,"Do not call me."))],{signal:"present"});
  assert.equal(r.integrated.safetyReview.signal,"present");assert.equal(r.integrated.safetyReview.reviewRequired,true);
  assert.deepEqual(r.requests,[]);assert.equal(r.links[0].status,"unlinked");assert.equal(r.status,"hold");
});
test("held contact response preserves lifecycle, never fabricates a preference or leaks rejected evidence",async()=>{
  const opt=options(combined,twoRequests,twoPrefs);
  opt.classifyContact=()=>({review:{state:"meaningful",patientEvidence:[q(1,phone)],events:[
    pref(1,"telephone_callback","request",1,q(1,"PRIVATE_INVALID_QUOTE"))]}});
  const r=await createRequestSpecificReview(opt)(combined);
  assert.equal(r.status,"hold");assert.equal(r.integrated.contact.status,"hold");
  assert.ok(r.issues.includes("request_specific_evidence_unavailable"));
  assert.equal(r.requests.length,2);assert.deepEqual(r.links,[]);
  assert.equal(JSON.stringify(r).includes("PRIVATE_INVALID_QUOTE"),false);
});
test("incomplete histories skip all intent scopes and invalid input invokes no classifiers",async()=>{
  const calls=[],input={...combined,complete:false},opt=options(input,[],[],{calls});
  const review=createRequestSpecificReview(opt);
  const r=await review(input);
  assert.equal(r.status,"hold");assert.equal(r.requests,null);assert.deepEqual(calls.map(c=>c.key),["urgency"]);
  calls.length=0;const invalid=await review(null);assert.equal(invalid.status,"hold");assert.deepEqual(calls,[]);
});
test("current Messenger reply scopes an unanswered question and matches original model outcome",async()=>{
  const message="Magkano po ang cleaning? Pakisagot po dito sa chat.";
  const input={channel:"messenger",complete:true,exchanges:[{message,reply:null}]};
  const opt=options(input,[req(1,"information","open",1,q(1,message))],
    [pref(1,"current_chat_reply","request",1,q(1,"dito sa chat"))]);
  const r=await createRequestSpecificReview(opt)(input);
  assert.equal(r.links[0].status,"candidate");
  const baseline=await createIntegratedConversationReview(opt)(input);
  assert.deepEqual(r.integrated,baseline);
});
test("concurrent calls keep captured evidence local and reject invalid configuration",async()=>{
  assert.throws(()=>createRequestSpecificReview({}));
  const other=voice(p("Send my estimate by SMS."));
  const opt=options(combined,twoRequests,twoPrefs);
  const otherOpt=options(other,[req(1,"follow_up","open",1,q(1,"Send my estimate by SMS."))],
    [pref(1,"sms_reply","request",1,q(1,"by SMS"))]);
  const adapter=key=>async args=>{const first=args.conversation.turns[0].text;
    if(first===combined.turns[0].message){await new Promise(r=>setTimeout(r,5));return opt[key](args);}
    return otherOpt[key](args);};
  const review=createRequestSpecificReview(Object.fromEntries(Object.keys(opt).map(k=>[k,adapter(k)])));
  const [a,b]=await Promise.all([review(combined),review(other)]);
  assert.deepEqual(a.requests.map(tuple),[[1,1,[[1,1,"telephone_callback","requested"]]],[2,1,[[2,1,"sms_reply","requested"]]]]);
  assert.deepEqual(b.requests.map(tuple),[[1,1,[[1,1,"sms_reply","requested"]]]]);
});
