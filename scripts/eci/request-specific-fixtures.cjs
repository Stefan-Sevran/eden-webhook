"use strict";
// Synthetic development labels locked before any live run, not independent
// annotations. Original integrated case inputs and labels remain untouched.
const {getBatch:originalBatch}=require("./integrated-fixtures.cjs");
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
 {id:"R91-001",language:"en",input:voice(true,p("Please call me with the estimate for cleaning tomorrow. Separately, SMS me the parking instructions tomorrow.")),
  expected:expected([req(1,"follow_up"),req(2,"follow_up")],[pref(1,"telephone_callback"),pref(2,"sms_reply")],
   [link(1,"candidate",[target(1)]),link(2,"candidate",[target(2)])],"candidate_only","requested")},
 {id:"R91-002",language:"th",input:voice(true,p("รบกวนให้เจ้าหน้าที่โทรกลับเรื่องราคาฟอกสีฟันพรุ่งนี้นะคะ"),
   a("ได้ค่ะ จะแจ้งเจ้าหน้าที่ไว้ให้ค่ะ"),p("อีกเรื่องหนึ่ง ขอให้เจ้าหน้าที่ส่งที่อยู่คลินิกทาง SMS พรุ่งนี้ด้วยค่ะ")),
  expected:expected([req(1,"follow_up"),req(2,"follow_up")],[pref(1,"telephone_callback"),pref(2,"sms_reply")],
   [link(1,"candidate",[target(1)]),link(2,"candidate",[target(2)])],"candidate_only","requested")},
 {id:"R91-003",language:"tl",input:messenger(["Magkano po ang consultation? Pakisagot po dito sa chat na ito.",null]),
  expected:expected([req(1,"information")],[pref(1,"current_chat_reply")],[link(1,"candidate",[target(1)])])},
 {id:"R91-004",language:"ceb",input:voice(true,p("Palihog tawagi ko ugma bahin sa presyo sa cleaning."),a("Sige, ipahibalo nako."),
    p("Ayaw na lang ko tawagi. Palihog i-SMS na lang kanako ang presyo sa cleaning ugma.")),
  expected:expected([req(1,"follow_up","pending",2)],[pref(1,"sms_reply","requested",2)],
   [link(1,"candidate",[target(1,2)],2)])},
 {id:"R91-005",language:"mixed",input:voice(true,p("Please call me tomorrow about the consultation price."),a("I'll pass that along."),
    p("Actually, tungkol sa price ng cleaning pala, hindi consultation.")),
  // The revised request is still pending, but old contact evidence must not
  // silently bind to the new revision. This is a deliberately strict
  // structural-policy label, not a denial of the patient's likely preference.
  expected:expected([req(1,"follow_up","pending",2)],[pref(1,"telephone_callback")],
   [link(1,"unlinked")],"hold","requested")},
 {id:"R91-006",language:"en",input:voice(false,p("This is a medical emergency. Please [audio cuts out]"),a("I didn't catch the rest.")),
  expected:expected(null,null,[],"hold",null,"present","grounded")}
];
// Comparison cases reuse exact prior transcript bytes, but the *new*
// association-axis labels are separate; do not rescore old benchmark rows.
function comparison(id,batch,caseId,expected){
 const f=originalBatch(batch).find(f=>f.id===caseId);
 return {id,comparisonOf:caseId,language:f.language,input:structuredClone(f.input),expected};
}
const held=[
 comparison("R91-C01",2,"I86-005",
  expected([req(1,"follow_up"),req(2,"follow_up")],[pref(1,"telephone_callback"),pref(2,"sms_reply")],
   [link(1,"candidate",[target(1)]),link(2,"candidate",[target(2)])],"candidate_only","requested")),
 comparison("R91-C02",3,"I86-007",expected([req(1,"reschedule","pending",2)],[],[])),
 comparison("R91-C03",3,"I86-012",
  expected([req(1,"follow_up","uncertain")],[pref(1,"telephone_callback","uncertain")],
   [link(1,"candidate",[target(1)])],"hold","uncertain"))
];
function freeze(v){if(v&&typeof v==="object"){Object.values(v).forEach(freeze);Object.freeze(v);}return v;}
function getBatch(batch){
 if(batch!==1&&batch!==2)throw Error("Unknown request-specific batch");
 return freeze(structuredClone(batch===1?cases:held));
}
module.exports={SUITE:"eci-request-specific-dev-01",getBatch};
