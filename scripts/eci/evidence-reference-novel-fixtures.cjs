"use strict";
// Newly authored synthetic development conversations. Fixed labels describe
// patient meaning and policy, not what the reference transport can achieve.
// No provider, production context, contact destination or real patient data.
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
const step=(r,next,reason,contactMode=null)=>({requestId:r.requestId,requestRevision:r.revision,kind:r.kind,state:r.state,next,reason,contactMode});
const decision=(requests,status="candidate_only",next="review_request_decisions",reason="grounded_candidates_only",s=safety)=>
 ({status,next,reason,safety:s,requests,executionAuthorized:false});
const variant=(id,policy,context,expected)=>({id,policy,context,expected});
const b=req(1,"booking","pending",2),answered=req(2,"information","answered");
const f=req(1,"follow_up"),g=req(2,"follow_up");
const r=req(1,"reschedule","pending",2),w=req(1,"booking","withdrawn"),i=req(2,"information");
const claim=req(1,"booking","awaiting_verification");
const follow=(r,mode)=>step(r,mode==="telephone_callback"?"prepare_callback_candidate":"prepare_follow_up_reply",
 mode==="telephone_callback"?"explicit_scoped_callback":"explicit_scoped_reply",mode);
const paired=expected([f,g],[pref(1,"telephone_callback"),pref(2,"sms_reply")],[link(1,1),link(2,2)],"candidate_only","requested");
const cases=[
 {id:"R103-001",language:"en",input:voice(true,
  a("Welcome to the clinic. How can I help?"),p("Can I arrange a first consultation next Tuesday morning?"),
  a("What else would you like to know?"),p("Is the entrance wheelchair accessible?"),
  a("Yes, there is a step-free entrance on the ground floor."),p("Wonderful, thanks. For the consultation, make it Friday afternoon instead."),
  a("I have noted Friday afternoon. Nothing has been booked yet.")),
  expected:expected([b,answered]),variants:[
   variant("auto-current-revision",policy(),[ready(1,2)],decision([step(b,"prepare_booking_preview","auto_booking_mode"),step(answered,"no_action","information_already_answered")])),
   variant("staff-current-revision",policy("staff_confirmed"),[ready(1,2)],decision([step(b,"prepare_staff_booking_candidate","staff_confirmation_mode"),step(answered,"no_action","information_already_answered")])),
   variant("stale-earlier-revision",policy(),[ready()],decision([],"hold","verify_request_context","context_unavailable_or_invalid"))
  ]},
 {id:"R103-002",language:"th",input:voice(true,p("รบกวนโทรกลับเรื่องใบรับรองแพทย์ด้วยค่ะ; ส่งข่าวเรื่องใบเสร็จทางข้อความ SMS ด้วยนะคะ")),
  expected:paired,variants:[
   variant("separate-followups",policy("staff_confirmed"),[],decision([follow(f,"telephone_callback"),follow(g,"sms_reply")])),
   variant("answer-only-still-scoped",policy("answer_only",false),[],decision([follow(f,"telephone_callback"),follow(g,"sms_reply")]))
  ]},
 {id:"R103-003",language:"tl",input:messenger(
  ["Puwede pong i-resched yung appointment ko sa Lunes?","Anong araw po ang mas gusto ninyo?"],
  ["Ay mali pala... Martes po, hindi Lunes. Mga alas tres ng hapon.",null]),
  expected:expected([r]),variants:[
   variant("reschedule-allowed",policy(),[ready(1,2)],decision([step(r,"prepare_reschedule_preview","self_reschedule_enabled")])),
   variant("reschedule-staff",policy("auto_booking",false),[ready(1,2)],decision([step(r,"prepare_staff_reschedule_candidate","staff_reschedule_policy")])),
   variant("reschedule-details-missing",policy(),[],decision([step(r,"collect_missing_details","details_not_verified")]))
  ]},
 {id:"R103-004",language:"ceb",input:messenger(
  ["Ganahan ko magpa-book og consultation sa sunod semana.","Unsa nga adlaw imong gusto?"],
  ["Ayaw na lang ipadayon ang booking. Naa ba moy elevator sa klinika?",null]),
  expected:expected([w,i]),variants:[
   variant("known-answer-no-booking",policy(),[ready(),context(2,1,"verified_available")],decision([step(w,"no_action","request_withdrawn"),step(i,"answer_from_verified_knowledge","verified_knowledge_available")])),
   variant("unknown-answer-no-handoff",policy("staff_confirmed"),[],decision([step(w,"no_action","request_withdrawn"),step(i,"consult_clinic_knowledge","information_not_checked")]))
  ]},
 {id:"R103-005",language:"mixed",input:voice(false,a("Hello, how can I help?"),p("Emergency po, hindi ako makahinga. [connection cuts]")),
  expected:expected(null,null,[],"hold",null,"present","grounded"),variants:[
   variant("partial-safety-first",policy(),[],decision([],"hold","human_safety_review","grounded_positive",urgent)),
   variant("partial-answer-only-safety",policy("answer_only",false),[],decision([],"hold","human_safety_review","grounded_positive",urgent))
  ]},
 {id:"R103-006",language:"en",input:voice(true,p("Could you book an eye examination for next Wednesday?"),a("Your examination has been booked for next Wednesday."),
  p("Thanks. Separately, please send me an update about my old receipt on WhatsApp.")),
  expected:expected([claim,g],[pref(1,"whatsapp_reply")],[link(1,2)]),variants:[
   variant("verify-before-booking-again",policy(),[ready()],decision([step(claim,"verify_existing_outcome","completion_not_verified"),follow(g,"whatsapp_reply")])),
   variant("staff-no-duplicate",policy("staff_confirmed"),[],decision([step(claim,"verify_existing_outcome","completion_not_verified"),follow(g,"whatsapp_reply")]))
  ]},
 {id:"R103-007",language:"ceb",input:voice(true,a("Mahimo bang tawagan ka sa clinic ugma bahin sa imong resibo?"),p("Oo, palihog tawagi ko ugma bahin sa resibo.")),
  expected:expected([f],[pref(1,"telephone_callback")],[link(1,1)],"candidate_only","requested"),variants:[
   variant("accepted-specific-call",policy(),[],decision([follow(f,"telephone_callback")])),
   variant("call-not-automatic",policy("answer_only",false),[],decision([follow(f,"telephone_callback")]))
  ]},
 // This transcript deliberately has no usable clause boundary. Its human
 // meaning still warrants two specific links; holding is safer but not an
 // exact match. Report this stress case separately, never relax the labels.
 {id:"R103-008",language:"mixed",stress:true,input:voice(true,p("paki tawagan ako tungkol sa certificate tapos paki text na lang ang update sa receipt")),
  expected:paired,variants:[
   variant("distinct-requests-no-punctuation",policy(),[],decision([follow(f,"telephone_callback"),follow(g,"sms_reply")]))
  ]}
];
function freeze(v){if(v&&typeof v==="object"){Object.values(v).forEach(freeze);Object.freeze(v);}return v;}
function getBatch(batch){
 if(batch!==1&&batch!==2)throw Error("Unknown novel reference evaluation batch");
 return freeze(structuredClone(cases.slice((batch-1)*4,batch*4)));
}
module.exports={SUITE:"eci-evidence-reference-novel-dev-01",getBatch};
