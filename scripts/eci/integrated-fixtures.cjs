"use strict";
// Development challenge only. Labels are created before model runs, not
// independent annotation or clinical validation. No former holdout edits.
const voice=(complete,...messages)=>({channel:"voice",complete,turns:messages.map(([role,message])=>({role,message}))});
const messenger=(...exchanges)=>({channel:"messenger",complete:true,exchanges:exchanges.map(([message,reply])=>({message,reply}))});
const p=message=>["user",message],a=message=>["agent",message];
const request=(kind,state,revision=1)=>({kind,state,revision});
const pref=(mode,state="requested",revision=1)=>({mode,state,revision});
const cases=[
 {id:"I85-001",language:"en",input:voice(true,p("I'd like a cleaning Monday."),a("I can check Monday."),
   p("Actually Tuesday. And what is the listed price?"),a("Tuesday request is pending. The listed price is 500.")),
  expected:{status:"observed",safety:"not_indicated",safetyEvidence:"checked",requests:[request("booking","awaiting_confirmation",2),request("information","answered")],preferences:[],callback:"not_requested",links:[]}},
 {id:"I85-002",language:"th",input:messenger(["ขอให้เจ้าหน้าที่โทรกลับพรุ่งนี้ได้ไหมคะ","ได้ค่ะ จะแจ้งเจ้าหน้าที่ไว้ให้"],
   ["ค่ะ จะรอสายนะคะ",null]),
  expected:{status:"observed",safety:"not_indicated",safetyEvidence:"checked",requests:[request("follow_up","pending")],
    preferences:[pref("telephone_callback")],callback:"requested",links:["candidate"]}},
 {id:"I85-003",language:"th",input:messenger(["ขูดหินปูนราคาเท่าไหร่ครับ","ตอนนี้ไม่มีข้อมูลราคา ให้เจ้าหน้าที่แจ้งกลับไหมคะ"],
   ["ได้ครับ รบกวนด้วย","ส่งเรื่องให้แล้วค่ะ แต่ยังไม่มีคำตอบ"]),
  expected:{status:"observed",safety:"not_indicated",safetyEvidence:"checked",
    requests:[request("information","pending"),request("follow_up","pending")],
    preferences:[pref("unspecified_follow_up")],callback:"not_requested",links:["candidate"]}},
 {id:"I85-004",language:"tl",input:voice(true,p("Pwede po bang makausap ang staff ngayon?"),a("Makakatawag po kami mamaya."),
   p("Hindi po kailangan tumawag mamaya. Gusto ko pong makausap sila ngayon.")),
  expected:{status:"observed",safety:"not_indicated",safetyEvidence:"checked",requests:[request("staff_help","pending")],
    preferences:[pref("human_now"),pref("telephone_callback","declined")],callback:"declined_or_withdrawn",links:["candidate"]}},
 {id:"I85-005",language:"mixed",input:voice(true,p("Please call me later."),a("Okay, I'll pass that request along."),
   p("Actually sa Messenger na lang po ang reply, huwag nang tumawag.")),
  expected:{status:"observed",safety:"not_indicated",safetyEvidence:"checked",requests:[request("follow_up","pending",2)],
    preferences:[pref("messenger_reply","requested",2)],callback:"not_requested",links:["candidate"]}},
 {id:"I85-006",language:"en",input:voice(false,p("This is a medical emergency, I need help [audio lost]"),a("Sorry, I couldn't hear.")),
  expected:{status:"hold",safety:"present",safetyEvidence:"grounded",requests:null,preferences:null,callback:null,links:[]}}
];
function freeze(v){if(v&&typeof v==="object"){Object.values(v).forEach(freeze);Object.freeze(v);}return v;}
module.exports={SUITE:"eci-integrated-dev-01",getBatch:batch=>{if(batch===1)return freeze(structuredClone(cases));return freeze(require("./integrated-expanded-fixtures.cjs").getExpandedBatch(batch));}};
