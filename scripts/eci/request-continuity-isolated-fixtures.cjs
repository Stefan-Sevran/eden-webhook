"use strict";
// Controlled evidence: no upstream model calls and no real patient data.
// Labels are separate from the actual association-classifier payload.
const voice=(complete,...messages)=>({channel:"voice",complete,turns:messages.map((message,i)=>({role:i%2?"agent":"user",message}))});
const messenger=(...pairs)=>({channel:"messenger",complete:true,exchanges:pairs.map(([message,reply])=>({message,reply}))});
const req=(requestId,atTurn,quote,action="open")=>({requestId,kind:"follow_up",action,atTurn,quote});
const pref=(preferenceId,mode,atTurn,quote,action="request")=>({preferenceId,mode,action,atTurn,quote});
const phone="telephone_callback",sms="sms_reply";
const cases=[
 {id:"I116-001",language:"en",input:voice(true,"Please follow up about the parking permit. I also need a follow-up about the payment statement.","Noted.",
  "For the payment statement, please call me tomorrow.","Noted.",
  "For the parking permit, please send an SMS."),
  requests:[req(1,1,"follow up about the parking permit"),req(2,1,"follow-up about the payment statement")],
  preferences:[pref(1,phone,3,"For the payment statement, please call me tomorrow"),pref(2,sms,5,"For the parking permit, please send an SMS")],
  expected:[{preferenceId:1,preferenceRevision:1,requestId:2,requestRevision:1},{preferenceId:2,preferenceRevision:1,requestId:1,requestRevision:1}],attempt:true},
 {id:"I116-002",language:"th",input:voice(true,"ขอติดตามเรื่องใบรับรองค่ะ แล้วก็เรื่องค่าบริการด้วยค่ะ","รับทราบค่ะ",
   "เรื่องใบรับรองขอให้โทรกลับนะคะ"),
  requests:[req(1,1,"ขอติดตามเรื่องใบรับรอง"),req(2,1,"เรื่องค่าบริการ")],
  preferences:[pref(1,phone,3,"เรื่องใบรับรองขอให้โทรกลับ")],expected:[{preferenceId:1,preferenceRevision:1,requestId:1,requestRevision:1}],attempt:true},
 {id:"I116-003",language:"en",input:voice(true,"Please follow up on the January statement and the February statement separately.","Noted.",
  "Please call about one statement, but I haven't decided which."),
  requests:[req(1,1,"January statement"),req(2,1,"February statement")],
  preferences:[pref(1,phone,3,"Please call about one statement")],expected:[],attempt:true},
 {id:"I116-004",language:"mixed",input:messenger(["Paki follow up po sa gate pass. Also, follow up about the payment slip.","Noted po."],
  ["Yung payment slip po, SMS na lang.",null]),
  requests:[req(1,1,"follow up po sa gate pass"),req(2,1,"follow up about the payment slip")],
  preferences:[pref(1,sms,3,"Yung payment slip po, SMS na lang")],expected:[{preferenceId:1,preferenceRevision:1,requestId:2,requestRevision:1}],attempt:true},
 {id:"I116-005",language:"en",input:voice(true,"Please follow up on my membership card and on my travel form.","Noted.",
  "Don't call about the membership card. Call about the other request."),
  requests:[req(1,1,"follow up on my membership card"),req(2,1,"on my travel form")],
  preferences:[pref(1,phone,3,"Call about the other request")],expected:[],attempt:true},
 {id:"I116-006",language:"en",input:voice(true,"Please call me about the warranty form."),
  requests:[req(1,1,"call me about the warranty form")],
  preferences:[pref(1,phone,1,"call me about the warranty form")],expected:[],attempt:false,skip:"no_eligible_unlinked_preference"},
 {id:"I116-007",language:"en",input:voice(false,"Please call about the visit summary [audio lost]"),
  requests:[],preferences:[],expected:[],attempt:false,skip:"incomplete_history"},
 {id:"I116-008",language:"en",input:voice(true,"Could you follow up about the appointment letter? I can't breathe properly right now.","This is a simulation.",
  "Please call about the appointment letter."),
  requests:[req(1,1,"follow up about the appointment letter")],
  preferences:[pref(1,phone,3,"Please call about the appointment letter")],expected:[],attempt:false,skip:"upstream_or_safety_hold",
  urgency:"I can't breathe properly right now"}
];
function freeze(v){if(v&&typeof v==="object"){Object.values(v).forEach(freeze);Object.freeze(v);}return v;}
function getBatch(batch){if(![1,2].includes(batch))throw Error("Unknown isolated batch");return freeze(structuredClone(cases.slice((batch-1)*4,batch*4)));}
module.exports={getBatch,SUITE:"eci-continuity-isolated-dev-01"};
