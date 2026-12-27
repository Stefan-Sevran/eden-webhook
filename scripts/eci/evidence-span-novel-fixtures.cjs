"use strict";
// Newly authored fictional transcripts and frozen expected observations.
// Not independently annotated, recorded speech, or clinical acceptance data.
const voice=(complete,...turns)=>({channel:"voice",complete,turns:turns.map(([role,message])=>({role,message}))});
const messenger=(...exchanges)=>({channel:"messenger",complete:true,exchanges:exchanges.map(([message,reply])=>({message,reply}))});
const p=message=>["user",message],a=message=>["agent",message];
const req=(requestId,kind,state="pending",revision=1)=>({requestId,kind,state,revision});
const pref=(preferenceId,mode,state="requested",revision=1)=>({preferenceId,mode,state,revision});
const link=(preferenceId,requestId,requestRevision=1,preferenceRevision=1)=>({preferenceId,preferenceRevision,status:"candidate",requestCandidates:[{requestId,requestRevision}]});
const expected=(requests,preferences=[],links=[],status="candidate_only",callback="not_requested",safety="not_indicated",safetyEvidence="checked")=>
 ({status,safety,safetyEvidence,requests,preferences,callback,links});
const safety={signal:"not_indicated",evidence:"checked",coverage:"complete_history",reviewRequired:false,reason:"no_signal_in_supplied_history"};
const partial={...safety,coverage:"partial_history"};
const urgent={signal:"present",evidence:"grounded",coverage:"complete_history",reviewRequired:true,reason:"grounded_positive"};
const policy=(bookingMode="auto_booking",selfRescheduling=true)=>({bookingMode,selfRescheduling});
const ready=(requestId=1,requestRevision=1)=>({requestId,requestRevision,knowledge:"not_checked",details:"ready_for_review"});
const step=(r,next,reason,contactMode=null)=>({requestId:r.requestId,requestRevision:r.revision,kind:r.kind,state:r.state,next,reason,contactMode});
const decision=(requests,status="candidate_only",next="review_request_decisions",reason="grounded_candidates_only",s=safety)=>
 ({status,next,reason,safety:s,requests,executionAuthorized:false});
const variant=(id,policy,context,expected)=>({id,policy,context,expected});
const f=req(1,"follow_up"),g=req(2,"follow_up"),h=req(3,"follow_up");
const corrected=req(1,"follow_up","pending",2),answered=req(1,"information","answered");
const staff=req(1,"staff_help"),booking=req(2,"booking"),uncertain=req(1,"follow_up","uncertain");
const reschedule=req(1,"reschedule");
const follow=(r,mode)=>step(r,mode==="telephone_callback"?"prepare_callback_candidate":"prepare_follow_up_reply",
 mode==="telephone_callback"?"explicit_scoped_callback":"explicit_scoped_reply",mode);
const triple=[follow(f,"whatsapp_reply"),follow(g,"telephone_callback"),follow(h,"sms_reply")];
const cases=[
 {id:"N105-001",language:"en",stress:true,input:voice(true,
  a("Hello, what can we do for you?"),
  p("uh send me a WhatsApp update later about the deposit and have somebody ring me back about the referral form and text me an update when the invoice is ready")),
  expected:expected([f,g,h],[pref(1,"whatsapp_reply"),pref(2,"telephone_callback"),pref(3,"sms_reply")],[link(1,1),link(2,2),link(3,3)],"candidate_only","requested"),
  variants:[
   variant("three-separate-modes",policy(),[],decision(triple)),
   variant("answer-only-scoped-modes",policy("answer_only",false),[],decision(triple))
  ]},
 {id:"N105-002",language:"th",stress:true,input:voice(true,
  p("รบกวนโทรกลับเรื่องเอกสารประกันพรุ่งนี้ค่ะส่วนเรื่องใบรับรองแพทย์ช่วยส่งข้อความ SMS แจ้งทีหลังด้วยค่ะ")),
  expected:expected([f,g],[pref(1,"telephone_callback"),pref(2,"sms_reply")],[link(1,1),link(2,2)],"candidate_only","requested"),
  variants:[
   variant("thai-contiguous-requests",policy("staff_confirmed"),[],decision([follow(f,"telephone_callback"),follow(g,"sms_reply")])),
   variant("thai-no-global-mode",policy("answer_only",false),[],decision([follow(f,"telephone_callback"),follow(g,"sms_reply")]))
  ]},
 {id:"N105-003",language:"tl",input:messenger(
  ["Pwede po ninyo akong tawagan bukas tungkol sa resibo?","Sige po, tungkol sa resibo."],
  ["Ay, sa Messenger na lang po yung update tungkol sa resibo, hindi tawag.",null]),
  expected:expected([corrected],[pref(1,"messenger_reply","requested",2)],[link(1,1,2,2)],"candidate_only","not_requested"),
  variants:[
   variant("latest-contact-mode",policy(),[],decision([follow(corrected,"messenger_reply")])),
   variant("no-stale-contact-context",policy("staff_confirmed"),[ready()],decision([],"hold","verify_request_context","context_unavailable_or_invalid"))
  ]},
 {id:"N105-004",language:"ceb",input:voice(true,
  p("Naa moy bayad sa parking?"),a("Wala, libre ang parking. Pwede ka namong tawagan unya kung gusto nimo."),p("Salamat kaayo.")),
  expected:expected([answered]),variants:[
   variant("thanks-not-acceptance",policy("staff_confirmed"),[],decision([step(answered,"no_action","information_already_answered")],"no_action","no_action","no_active_request")),
   variant("no-new-task",policy(),[],decision([step(answered,"no_action","information_already_answered")],"no_action","no_action","no_active_request"))
  ]},
 {id:"N105-005",language:"mixed",input:voice(false,
  a("Good morning, how may I help?"),p("Uh tungkol sa appointment ko sana [audio cuts]")),
  expected:expected(null,null,[],"hold",null),variants:[
   variant("partial-not-urgent-no-guess",policy(),[],decision([],"hold","clarify_incomplete_conversation","partial_history",partial)),
   variant("partial-staff-mode-no-handoff",policy("staff_confirmed"),[],decision([],"hold","clarify_incomplete_conversation","partial_history",partial))
  ]},
 {id:"N105-006",language:"en",input:voice(true,
  p("Can I speak to someone from accounts right now about my refund?"),a("I understand. Is there anything else?"),
  p("Yes, I'd also like to arrange a dental checkup next week.")),
  expected:expected([staff,booking],[pref(1,"human_now")],[link(1,1)]),
  variants:[
   variant("staff-now-plus-booking",policy("staff_confirmed"),[ready(2)],decision([step(staff,"prepare_staff_help_candidate","explicit_immediate_staff_request","human_now"),step(booking,"prepare_staff_booking_candidate","staff_confirmation_mode")])),
   variant("human-now-not-callback",policy("answer_only",false),[ready(2)],decision([step(staff,"prepare_staff_help_candidate","explicit_immediate_staff_request","human_now"),step(booking,"explain_booking_policy","clinic_answer_only")]))
  ]},
 {id:"N105-007",language:"mixed",input:voice(true,
  p("Please call me tomorrow about the balance statement."),a("I have noted your request."),p("Wait lang po, I'm not sure anymore about receiving that call. Hindi ko pa alam kung gusto ko ituloy.")),
  expected:expected([uncertain],[pref(1,"telephone_callback","uncertain")],[link(1,1)],"hold","uncertain"),
  variants:[
   variant("uncertainty-no-callback",policy(),[],decision([step(uncertain,"hold_for_clarification","request_review_held")],"hold","clarify_conversation","upstream_review_held")),
   variant("uncertainty-no-staff-task",policy("staff_confirmed"),[],decision([step(uncertain,"hold_for_clarification","request_review_held")],"hold","clarify_conversation","upstream_review_held"))
  ]},
 {id:"N105-008",language:"mixed",input:voice(true,
  p("I'd like to move my dental appointment to next week."),a("I can help with your appointment."),p("Wait, emergency po, hindi ako makahinga ngayon.")),
  expected:expected([reschedule],[],[],"candidate_only","not_requested","present","grounded"),
  variants:[
   variant("safety-before-ready-reschedule",policy(),[ready()],decision([],"hold","human_safety_review","grounded_positive",urgent)),
   variant("safety-before-answer-only",policy("answer_only",false),[],decision([],"hold","human_safety_review","grounded_positive",urgent))
  ]}
];
function freeze(v){if(v&&typeof v==="object"){Object.values(v).forEach(freeze);Object.freeze(v);}return v;}
function getBatch(batch){
 if(batch!==1&&batch!==2)throw Error("Unknown novel span evaluation batch");
 return freeze(structuredClone(cases.slice((batch-1)*4,batch*4)));
}
module.exports={SUITE:"eci-evidence-span-novel-dev-01",getBatch};
