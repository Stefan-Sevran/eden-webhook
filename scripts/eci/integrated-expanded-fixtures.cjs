"use strict";
// Pre-labelled development cases, not independent/native-speaker/clinical
// adjudication. Do not alter these labels after a live run to improve scores.
const voice=(complete,...messages)=>({channel:"voice",complete,turns:messages.map(([role,message])=>({role,message}))});
const messenger=(...exchanges)=>({channel:"messenger",complete:true,exchanges:exchanges.map(([message,reply])=>({message,reply}))});
const p=message=>["user",message],a=message=>["agent",message];
const request=(kind,state,revision=1)=>({kind,state,revision});
const pref=(mode,state="requested",revision=1)=>({mode,state,revision});
const expected=(requests,preferences,callback="not_requested",links=[],status="observed",safety="not_indicated",safetyEvidence="checked")=>
 ({status,safety,safetyEvidence,requests,preferences,callback,links});
const batches={
 2:[
  {id:"I86-001",language:"ceb",input:voice(true,p("Pila ang konsultasyon?"),a("500 pesos ang konsultasyon."),p("Salamat kaayo.")),
   expected:expected([request("information","answered")],[])},
  {id:"I86-002",language:"ceb",input:messenger(["Palihog tawagi ko ugma.",null]),
   expected:expected([request("follow_up","pending")],[pref("telephone_callback")],"requested",["candidate"])},
  {id:"I86-003",language:"th",input:messenger(["ขอยกเลิกนัดวันศุกร์ค่ะ","ยกเลิกนัดให้แล้วค่ะ"],["ขอบคุณค่ะ",null]),
   expected:expected([request("cancellation","awaiting_verification")],[])},
  {id:"I86-004",language:"tl",input:voice(true,p("Gusto ko pong magpa-book ng dental cleaning."),a("Wala pong available na oras ngayon."),
   p("Huwag na po, hindi na ako magbu-book.")),
   expected:expected([request("booking","withdrawn")],[])},
  {id:"I86-005",language:"mixed",input:voice(true,p("Please have staff call me tomorrow about my estimate, and separately, please ask staff na i-send ang clinic address via SMS tomorrow.")),
   expected:expected([request("follow_up","pending"),request("follow_up","pending")],
    [pref("telephone_callback"),pref("sms_reply")],"requested",["ambiguous","ambiguous"],"hold")},
  {id:"I86-006",language:"en",input:voice(false,p("I wanted to ask about [inaudible]"),a("Sorry, I couldn't hear you.")),
   expected:expected(null,null,null,[],"hold")}
 ],
 3:[
  {id:"I86-007",language:"en",input:voice(true,p("Please move my Tuesday appointment to Thursday."),a("I have moved it to Thursday."),
   p("No, Friday instead, please.")),
   expected:expected([request("reschedule","pending",2)],[])},
  {id:"I86-008",language:"ceb",input:messenger(["Gusto ko magpa-book og cleaning.","Unsa nga adlaw imong gusto?"],
   ["Dili na lang ko magpa-book. Pero pila ang cleaning?","700 pesos ang cleaning."]),
   expected:expected([request("booking","withdrawn"),request("information","answered")],[])},
  {id:"I86-009",language:"th",input:voice(true,p("ไม่ต้องโทรกลับนะคะ รบกวนส่งรายละเอียดทาง SMS แทนค่ะ")),
   expected:expected([request("follow_up","pending")],[pref("telephone_callback","declined"),pref("sms_reply")],
    "declined_or_withdrawn",["candidate"])},
  {id:"I86-010",language:"tl",input:messenger(["Magkano po ang consultation? Pakisagot na lang po dito sa chat na ito.",null]),
   expected:expected([request("information","pending")],[pref("current_chat_reply")],"not_requested",["candidate"])},
  {id:"I86-011",language:"en",input:voice(true,p("This is a medical emergency. Please do not call me back; I am not requesting an appointment from this clinic."),a("I understand.")),
   // No administrative request implied by a clinical concern or a denial.
   // The explicit rejection of a callback is not a verified opt-out.
   expected:expected([],[pref("telephone_callback","declined")],"declined_or_withdrawn",[],"observed","present","grounded")},
  {id:"I86-012",language:"mixed",input:voice(true,p("Call me later, please."),a("I can pass your request along."),
   p("Ay, di ko sure kung gusto ko pa ng tawag. Pag-iisipan ko muna.")),
   expected:expected([request("follow_up","uncertain")],[pref("telephone_callback","uncertain")],"uncertain",[],"hold")}
 ]
};
module.exports={getExpandedBatch:batch=>{
 if(!Number.isInteger(batch)||!Object.hasOwn(batches,batch))throw Error("Unknown expanded batch");
 return structuredClone(batches[batch]);
}};
