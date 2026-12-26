"use strict";
// Fixed synthetic development inputs, policy snapshots, context and labels.
// No live data. Decisions are specified independently of the planner.
const voice=(complete,...turns)=>({channel:"voice",complete,turns:turns.map(([role,message])=>({role,message}))});
const messenger=(...exchanges)=>({channel:"messenger",complete:true,exchanges:exchanges.map(([message,reply])=>({message,reply}))});
const p=message=>["user",message],a=message=>["agent",message];
const req=(requestId,kind,state="pending",revision=1)=>({requestId,kind,state,revision});
const pref=(preferenceId,mode,state="requested",revision=1)=>({preferenceId,mode,state,revision});
const link=(preferenceId,requestId,requestRevision=1,preferenceRevision=1)=>({preferenceId,preferenceRevision,status:"candidate",requestCandidates:[{requestId,requestRevision}]});
const expected=(requests,preferences=[],links=[],status="candidate_only",callback="not_requested",safety="not_indicated",safetyEvidence="checked")=>
 ({status,safety,safetyEvidence,requests,preferences,callback,links});
const safety={signal:"not_indicated",evidence:"checked",coverage:"complete_history",reviewRequired:false,reason:"no_signal_in_supplied_history"};
const urgent={signal:"present",evidence:"grounded",coverage:"partial_history",reviewRequired:true,reason:"grounded_positive"};
const policy=(bookingMode="auto_booking",selfRescheduling=true)=>({bookingMode,selfRescheduling});
const context=(requestId=1,requestRevision=1,knowledge="not_checked",details="not_checked")=>({requestId,requestRevision,knowledge,details});
const ready=(id=1,rev=1)=>context(id,rev,"not_checked","ready_for_review");
const knowledge=(id,value)=>context(id,1,value);
const step=(r,next,reason,contactMode=null)=>({requestId:r.requestId,requestRevision:r.revision,kind:r.kind,state:r.state,next,reason,contactMode});
const decision=(requests,status="candidate_only",next="review_request_decisions",reason="grounded_candidates_only",s=safety)=>
 ({status,next,reason,safety:s,requests,executionAuthorized:false});
const variant=(id,policy,context,expected)=>({id,policy,context,expected});
const b=req(1,"booking"),i=req(1,"information"),r=req(1,"reschedule","pending",2),c=req(1,"cancellation");
const v=req(1,"booking","awaiting_verification"),f=req(1,"follow_up"),j=req(2,"information"),w=req(1,"booking","withdrawn");
const cases=[
 {id:"D101-001",language:"en",input:voice(true,p("I'd like to book a routine dental examination on Thursday afternoon.")),expected:expected([b]),variants:[
  variant("auto-ready",policy(),[ready()],decision([step(b,"prepare_booking_preview","auto_booking_mode")])),
  variant("staff-ready",policy("staff_confirmed"),[ready()],decision([step(b,"prepare_staff_booking_candidate","staff_confirmation_mode")])),
  variant("answer-only",policy("answer_only",false),[ready()],decision([step(b,"explain_booking_policy","clinic_answer_only")])),
  variant("details-missing",policy(),[context(1,1,"not_checked","missing")],decision([step(b,"collect_missing_details","details_not_verified")]))
 ]},
 {id:"D101-002",language:"th",input:messenger(["คลินิกมีที่จอดรถสำหรับลูกค้าไหมคะ",null]),expected:expected([i]),variants:[
  variant("knowledge-known",policy("answer_only",false),[knowledge(1,"verified_available")],decision([step(i,"answer_from_verified_knowledge","verified_knowledge_available")])),
  variant("knowledge-unknown",policy("answer_only",false),[],decision([step(i,"consult_clinic_knowledge","information_not_checked")])),
  variant("knowledge-missing",policy("staff_confirmed"),[knowledge(1,"unavailable")],decision([step(i,"clarify_or_offer_staff_help","verified_answer_unavailable")]))
 ]},
 {id:"D101-003",language:"tl",input:voice(true,p("Gusto ko pong ilipat ang appointment ko sa Miyerkules."),a("Anong oras po?"),p("Huwebes na lang po pala, alas-dos ng hapon.")),expected:expected([r]),variants:[
  variant("self-reschedule",policy(),[ready(1,2)],decision([step(r,"prepare_reschedule_preview","self_reschedule_enabled")])),
  variant("staff-reschedule",policy("auto_booking",false),[ready(1,2)],decision([step(r,"prepare_staff_reschedule_candidate","staff_reschedule_policy")])),
  variant("staff-mode",policy("staff_confirmed"),[ready(1,2)],decision([step(r,"prepare_staff_reschedule_candidate","staff_reschedule_policy")])),
  variant("stale-context",policy(),[ready(1,1)],decision([],"hold","verify_request_context","context_unavailable_or_invalid"))
 ]},
 {id:"D101-004",language:"ceb",input:messenger(["Palihog kanselaha ang akong appointment sa Biyernes.",null]),expected:expected([c]),variants:[
  variant("auto-cancellation",policy(),[ready()],decision([step(c,"prepare_staff_cancellation_candidate","cancellation_staff_policy")])),
  variant("staff-cancellation",policy("staff_confirmed"),[ready()],decision([step(c,"prepare_staff_cancellation_candidate","cancellation_staff_policy")])),
  variant("answer-only",policy("answer_only",false),[ready()],decision([step(c,"explain_booking_policy","clinic_answer_only")]))
 ]},
 {id:"D101-005",language:"mixed",input:voice(false,p("This is an emergency, เลือดออกมากไม่หยุดค่ะ [audio lost]")),expected:expected(null,null,[],"hold",null,"present","grounded"),variants:[
  variant("safety-auto",policy(),[],decision([],"hold","human_safety_review","grounded_positive",urgent)),
  variant("safety-answer-only",policy("answer_only",false),[],decision([],"hold","human_safety_review","grounded_positive",urgent))
 ]},
 {id:"D101-006",language:"mixed",input:messenger(["Pwede po mag-book ng dental checkup next Monday at ten?","Your dental checkup is booked for Monday at ten."]),expected:expected([v]),variants:[
  variant("verify-auto",policy(),[ready()],decision([step(v,"verify_existing_outcome","completion_not_verified")])),
  variant("verify-staff",policy("staff_confirmed"),[],decision([step(v,"verify_existing_outcome","completion_not_verified")]))
 ]},
 {id:"D101-007",language:"th",input:voice(true,p("พรุ่งนี้รบกวนให้เจ้าหน้าที่โทรกลับเรื่องใบเสร็จด้วยค่ะ อีกเรื่อง คลินิกมีลิฟต์ไหมคะ")),expected:expected([f,j],[pref(1,"telephone_callback")],[link(1,1)],"candidate_only","requested"),variants:[
  variant("answer-plus-callback",policy("staff_confirmed"),[knowledge(2,"verified_available")],decision([step(f,"prepare_callback_candidate","explicit_scoped_callback","telephone_callback"),step(j,"answer_from_verified_knowledge","verified_knowledge_available")])),
  variant("lookup-plus-callback",policy("answer_only",false),[],decision([step(f,"prepare_callback_candidate","explicit_scoped_callback","telephone_callback"),step(j,"consult_clinic_knowledge","information_not_checked")]))
 ]},
 {id:"D101-008",language:"tl",input:messenger(["Magpa-book po sana ako ng cleaning sa Sabado.","Sige po, titingnan ko ang schedule."],["Huwag na po ituloy, hindi na ako magpapabook.",null]),expected:expected([w]),variants:[
  variant("withdraw-auto",policy(),[ready()],decision([step(w,"no_action","request_withdrawn")],"no_action","no_action","no_active_request")),
  variant("withdraw-staff",policy("staff_confirmed"),[],decision([step(w,"no_action","request_withdrawn")],"no_action","no_action","no_active_request"))
 ]}
];
function freeze(v){if(v&&typeof v==="object"){Object.values(v).forEach(freeze);Object.freeze(v);}return v;}
function getBatch(batch){
 if(batch!==1&&batch!==2)throw Error("Unknown decision evaluation batch");
 return freeze(structuredClone(cases.slice((batch-1)*4,batch*4)));
}
module.exports={SUITE:"eci-conversational-decision-dev-01",getBatch};
