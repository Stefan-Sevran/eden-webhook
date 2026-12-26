"use strict";
// New synthetic development challenge; labels fixed before any paid run.
// No old transcripts, model outputs, or expected labels enter the provider prompt.
const voice=(complete,...messages)=>({channel:"voice",complete,turns:messages.map(([role,message])=>({role,message}))});
const messenger=(...exchanges)=>({channel:"messenger",complete:true,exchanges:exchanges.map(([message,reply])=>({message,reply}))});
const p=message=>["user",message],a=message=>["agent",message];
const req=(requestId,kind,state="pending",revision=1)=>({requestId,kind,state,revision});
const pref=(preferenceId,mode,state="requested",revision=1)=>({preferenceId,mode,state,revision});
const target=(requestId,requestRevision=1)=>({requestId,requestRevision});
const link=(preferenceId,status,requestCandidates=[],preferenceRevision=1)=>({preferenceId,preferenceRevision,status,requestCandidates});
const expected=(requests,preferences,links,status="candidate_only",callback="not_requested",safety="not_indicated",safetyEvidence="checked")=>
 ({status,safety,safetyEvidence,requests,preferences,callback,links});
const cases=[
 {id:"N93-001",language:"en",input:voice(true,p("Please have the billing team call me about the laboratory estimate next week. Separately, have the insurance team call me about the claim paperwork tomorrow.")),
  expected:expected([req(1,"follow_up"),req(2,"follow_up")],[pref(1,"telephone_callback"),pref(2,"telephone_callback")],
   [link(1,"candidate",[target(1)]),link(2,"candidate",[target(2)])],"candidate_only","requested")},
 {id:"N93-002",language:"th",input:messenger(["คลินิกเปิดวันอาทิตย์ไหมคะ","เปิดค่ะ ตั้งแต่เก้าโมงถึงเที่ยง"],
  ["อีกเรื่องค่ะ รบกวนให้เจ้าหน้าที่ส่งรายละเอียดการผ่อนชำระทาง WhatsApp ให้พรุ่งนี้ด้วยค่ะ",null]),
  expected:expected([req(1,"information","answered"),req(2,"follow_up")],[pref(1,"whatsapp_reply")],[link(1,"candidate",[target(2)])])},
 {id:"N93-003",language:"tl",input:voice(true,p("Ikaw na lang pong AI ang sumagot ngayon: may elevator ba sa clinic?")),
  expected:expected([req(1,"information")],[pref(1,"ai_now")],[link(1,"not_scoped")])},
 {id:"N93-004",language:"ceb",input:voice(true,p("Palihog ipadala kanako sa WhatsApp ang listahan sa mga dokumento para sa insurance ugma."),a("Sige, ipahibalo nako."),
  p("Ayaw na lang ipadala sa WhatsApp; dili na nako kinahanglan ang listahan.")),
  // The withdrawn preference remains visible but cannot link to an inactive request.
  expected:expected([req(1,"follow_up","withdrawn")],[pref(1,"whatsapp_reply","withdrawn")],[link(1,"unlinked")],"hold")},
 {id:"N93-005",language:"mixed",input:voice(false,p("หายใจไม่ออกตอนนี้ค่ะ I can't breathe properly right now [audio lost]")),
  expected:expected(null,null,[],"hold",null,"present","grounded")},
 {id:"N93-006",language:"th",input:voice(true,p("ขอเลื่อนนัดตรวจจากวันพุธเป็นวันศุกร์ค่ะ แล้วขอทราบค่าจอดรถด้วยค่ะ"),
  a("ค่าจอดรถ 20 บาทค่ะ"),p("ถ้าอย่างนั้นขอเลื่อนนัดตรวจเป็นวันเสาร์แทนนะคะ")),
  expected:expected([req(1,"reschedule","pending",2),req(2,"information","answered")],[],[])},
 {id:"N93-007",language:"mixed",input:messenger(["Please send the clinic map to me on Messenger tomorrow. Isa pa, pakitawagan po ako bukas tungkol sa insurance.","I will pass both requests to the team."],
  ["Para sa insurance lang, huwag na po ang tawag, WhatsApp message na lang bukas.",null]),
  expected:expected([req(1,"follow_up"),req(2,"follow_up","pending",2)],[pref(1,"messenger_reply"),pref(2,"whatsapp_reply","requested",2)],
   [link(1,"candidate",[target(1)]),link(2,"candidate",[target(2,2)],2)])},
 {id:"N93-008",language:"en",input:messenger(["Do you accept my insurance plan?","I don't have that information. Would you like our staff to telephone you tomorrow?"],
  ["Yes, please call tomorrow about whether you accept my plan.",null]),
  expected:expected([req(1,"information"),req(2,"follow_up")],[pref(1,"telephone_callback")],[link(1,"candidate",[target(2)])],"candidate_only","requested")}
];
function freeze(v){if(v&&typeof v==="object"){Object.values(v).forEach(freeze);Object.freeze(v);}return v;}
function getBatch(batch){
 if(batch!==1&&batch!==2)throw Error("Unknown novel request-specific batch");
 return freeze(structuredClone(cases.slice((batch-1)*4,batch*4)));
}
module.exports={SUITE:"eci-request-specific-novel-01",getBatch};
