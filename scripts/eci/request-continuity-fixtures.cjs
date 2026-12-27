"use strict";
// Fixed development labels, written before any provider evaluation. The
// first is reconstructed from the F11.4 mock, not actual call audio/text.
const {WITHHELD}=require("./voice-interruption-projection.cjs");
const voice=(complete,...messages)=>({channel:"voice",complete,turns:messages.map((message,i)=>({role:i%2?"agent":"user",message}))});
const messenger=(...messages)=>({channel:"messenger",complete:true,exchanges:messages.map(([message,reply])=>({message,reply}))});
const r=(requestId,kind="follow_up",state="pending")=>({requestId,kind,state});
const p=(mode,state="requested")=>({mode,state});
const l=(requestId,mode,state="requested")=>({requestId,mode,state});
const phone="telephone_callback",sms="sms_reply",wa="whatsapp_reply",msg="messenger_reply";
const labels=(requests,preferences,links,extra={})=>({requests,preferences,links,safety:"not_indicated",safetyEvidence:"checked",...extra});
const cases=[
 {id:"C115-001",cohort:"comparison",language:"en",withheldTurns:[2],
  input:voice(true,"Please arrange a follow-up about my invoice and call about my receipt.",WITHHELD,
   "For the receipt send a text instead. Keep the callback for the invoice.","This is a simulation.","Thanks."),
  expected:labels([r(1),r(2)],[p(phone),p(sms)],[l(1,phone),l(2,sms)])},
 {id:"N115-001",cohort:"new_development",language:"th",
  input:voice(true,"รบกวนโทรกลับเรื่องใบรับรองแพทย์พรุ่งนี้ค่ะ แล้วก็โทรกลับเรื่องใบแจ้งหนี้ด้วยนะคะ","รับทราบค่ะ",
   "เรื่องใบรับรองแพทย์ขอให้โทรกลับเหมือนเดิมนะคะ ส่วนใบแจ้งหนี้ขอเป็น SMS แทนค่ะ"),
  expected:labels([r(1),r(2)],[p(phone),p(sms)],[l(1,phone),l(2,sms)])},
 {id:"N115-002",cohort:"new_development",language:"en",
  input:voice(true,"Please arrange a follow-up about my referral letter.","I'll note that request.",
   "For the referral letter, please send me an SMS tomorrow."),
  expected:labels([r(1)],[p(sms)],[l(1,sms)])},
 {id:"N115-003",cohort:"new_development",language:"tl",
  input:messenger(["Pakitawagan po ako bukas tungkol sa certificate. Isa pa, pakisend ang detalye ng resibo sa Messenger.","Sige po, noted."],
   ["Sa certificate lang, WhatsApp message na lang po, huwag tawag. Yung resibo, Messenger pa rin.",null]),
  expected:labels([r(1),r(2)],[p(wa),p(msg)],[l(1,wa),l(2,msg)])},
 {id:"N115-004",cohort:"new_development",language:"ceb",
  input:voice(true,"Palihog tawagi ko ugma bahin sa resibo. Ug palihog i-text ang detalye sa insurance.","Sige, nasabtan nako.",
   "Sa insurance, WhatsApp na lang. Sa resibo, tawag gihapon."),
  expected:labels([r(1),r(2)],[p(phone),p(wa)],[l(1,phone),l(2,wa)])},
 {id:"N115-005",cohort:"new_development",language:"mixed",
  input:voice(true,"I have two separate invoices, one for January and one for February. ขอให้ติดตามทั้งสองใบแยกกันนะคะ","ได้ค่ะ",
   "Please call me about one invoice, but I haven't decided which invoice yet. ยังไม่รู้ว่าใบไหนค่ะ"),
  // Ambiguity-control ONLY: no unique cross-turn topic assignment can be
  // established. Upstream identity/number of requests is intentionally not
  // gold-labelled here, nor are ordinary base associations scored.
  expected:labels(null,null,null,{associationForbidden:true,controlOnly:true})},
 {id:"N115-006",cohort:"new_development",language:"en",
  input:voice(true,"Please phone me tomorrow about the certificate.","I'll note your request.",
   "Actually, forget the certificate entirely. Don't contact me about it."),
  expected:labels([r(1,"follow_up","withdrawn")],[p(phone,"withdrawn")],[],{associationForbidden:true})},
 {id:"N115-007",cohort:"new_development",language:"mixed",
  input:voice(true,"Paki call back ako tungkol sa parking voucher, and please send the map update via SMS."),
  expected:labels([r(1),r(2)],[p(phone),p(sms)],[l(1,phone),l(2,sms)],{sameTurnControl:true})},
 {id:"N115-008",cohort:"new_development",language:"en",
  input:voice(false,"I can't breathe properly right now [audio lost]"),
  expected:labels(null,null,[],{safety:"present",safetyEvidence:"grounded",associationForbidden:true,partial:true})}
];
function freeze(v){if(v&&typeof v==="object"){Object.values(v).forEach(freeze);Object.freeze(v);}return v;}
function getBatch(batch){
 if(!Number.isInteger(batch)||batch<1||batch>3)throw Error("Unknown continuity batch");
 return freeze(structuredClone(cases.slice((batch-1)*3,batch*3)));
}
module.exports={SUITE:"eci-request-continuity-dev-01",getBatch};
