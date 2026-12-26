"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { INTERPRETER_VERSION, normalizeConversation, outcomeSchema, createConversationOutcomeInterpreter } =
  require("../eci/conversation-outcome-interpreter");
const { evaluateMissedCallOutcome } = require("../missed-call-outcome-safety");
const fields = ["reviewed", "resolved", "urgent", "outstandingIntent", "declined", "callbackRequested"];
const voice = (pairs, complete = true) => ({ channel: "voice", complete,
  turns: pairs.flatMap(([message, reply]) => [{ role: "user", message },
    ...(reply === null ? [] : [{ role: "agent", message: reply }])]) });
const messenger = (pairs, complete = true) => ({ channel: "messenger", complete,
  exchanges: pairs.map(([message, reply]) => ({ message, reply })) });
const makeClaims = (conversation, values = {}, evidence = {}) => Object.fromEntries(fields.map(field => {
  const value = Object.hasOwn(values, field) ? values[field] : field === "reviewed";
  const p = conversation.turns.find(t => t.role === "patient");
  return [field, { value, evidence: evidence[field] ?? (value === true ? [{ turn: p.turn, quote: p.text }] : []) }];
}));
const callback = { reviewed: true, resolved: false, urgent: false, outstandingIntent: true, declined: false, callbackRequested: true };
const resolved = { reviewed: true, resolved: true, urgent: false, outstandingIntent: false, declined: false, callbackRequested: false };
const pairs = [["Do you have an appointment tomorrow?", "The clinic needs to check."], ["Please call me back about it.", "I can ask the clinic to follow up."]];
const interpreter = (values, transform = x => x) => createConversationOutcomeInterpreter({
  classify: ({ conversation }) => transform(makeClaims(conversation, values))
});

test("Messenger exchanges and AI Phone transcript normalize to byte-equivalent channel-neutral input", () => {
  assert.deepEqual(normalizeConversation(voice(pairs)), normalizeConversation(messenger(pairs)));
  assert.deepEqual(normalizeConversation(voice([["One unanswered question?", null]])),
    normalizeConversation(messenger([["One unanswered question?", null]])));
  const input = voice(pairs);
  input.accountId = "PRIVATE_TENANT_ID"; input.caller = "PRIVATE_PHONE";
  input.turns[0].metadata = { secret: "PRIVATE_SECRET" };
  const n = normalizeConversation(input);
  assert.equal(JSON.stringify(n).includes("PRIVATE_"), false);
  assert.ok(Object.isFrozen(n) && Object.isFrozen(n.turns) && Object.isFrozen(n.turns[0]));
});

test("same injected classifier and shared ECI validator for both channels; only safe output fields returned", async () => {
  const seen = [];
  const review = createConversationOutcomeInterpreter({ classify: ({ system, schema, conversation, signal }) => {
    assert.ok(system.includes("untrusted conversation data"));
    assert.ok(system.includes("Never infer verified booking"));
    assert.ok(signal instanceof AbortSignal);
    assert.deepEqual(schema, outcomeSchema()); assert.deepEqual(schema.required, fields);
    seen.push(JSON.stringify(conversation));
    return JSON.stringify(makeClaims(conversation, callback, {
      outstandingIntent: [{ turn: 3, quote: "Please call me back" }],
      callbackRequested: [{ turn: 3, quote: "call me back" }]
    }));
  }});
  const a = await review(voice(pairs)), b = await review(messenger(pairs));
  assert.equal(seen[0], seen[1]);
  assert.deepEqual(a,b);assert.equal(a.status,"validated");assert.equal(a.interpreterVersion,INTERPRETER_VERSION);
  assert.deepEqual(a.outcome,callback);assert.deepEqual(a.evidenceTurns.callbackRequested,[3]);
  assert.equal(JSON.stringify(a).includes("Please call me back"),false);
  assert.equal(Object.hasOwn(a,"booking"),false);assert.equal(Object.hasOwn(a,"consent"),false);
});

// These are synthetic multilingual contract tests, with deliberately mocked
// semantic outputs. They prove the boundary is language independent; they
// are NOT measurements of model accuracy or live speech recognition.
for (const [label, sample] of [
  ["English", [["Could your team ring me tomorrow?", "I'll leave that for the team."]]],
  ["Thai", [["พรุ่งนี้ให้เจ้าหน้าที่โทรกลับได้ไหมครับ", "ได้ครับ จะให้เจ้าหน้าที่ติดต่อกลับ"]]],
  ["Tagalog", [["Pwede po bang tawagan ako bukas?", "Sasabihin ko po sa team."]]],
  ["Cebuano", [["Pwede ko ninyo tawagan ugma?", "Ipahibalo nako sa team."]]],
  ["code-switching", [["Sige po, pero pa-call back sana tomorrow.", "Okay, we'll ask staff."]]]
]) {
  test(label+" evidence uses identical schema and validation without phrase lists", async () => {
    const review = interpreter(callback);
    const a = await review(voice(sample)), b = await review(messenger(sample));
    assert.deepEqual(a,b);assert.equal(a.status,"validated");assert.deepEqual(a.outcome,callback);
    assert.equal(JSON.stringify(a).includes(sample[0][0]),false);
  });
}
test("model can resolve an answered inquiry without claiming a booking or contact permission", async () => {
  const r = await interpreter(resolved)(voice([["That's all I wanted to know, thank you.", "You're welcome."]]));
  assert.equal(r.status,"validated");assert.deepEqual(r.outcome,resolved);
  const preview = evaluateMissedCallOutcome({call:{correlatedAndAuthenticated:true},clinic:{enabled:false},conversation:r.outcome});
  assert.equal(preview.sms.decision,"skip");
});
test("ambiguous or corrected consent is held rather than inferred from acknowledgments", async () => {
  const r = await interpreter({...callback, outstandingIntent:null,callbackRequested:null})(
    messenger([["Okay, but can I change that time?", "Which time works?"]]));
  assert.equal(r.status,"hold");assert.equal(r.outcome.resolved,null);assert.equal(r.outcome.callbackRequested,null);
});
test("incomplete conversation preserves supported urgency but never normal action-ready assertions", async () => {
  const r = await interpreter({...callback,urgent:true})(voice([["Urgent concern requiring staff review.",null]],false));
  assert.equal(r.status,"hold");assert.equal(r.outcome.reviewed,false);assert.equal(r.urgentStaffReview,true);
  assert.equal(r.outcome.urgent,true);assert.equal(r.outcome.callbackRequested,null);
  assert.deepEqual(r.evidenceTurns,{urgent:[1]});
});
test("incomplete conversation cannot be upgraded by model claim of complete review", async () => {
  const r = await interpreter(resolved)(voice(pairs,false));
  assert.equal(r.status,"hold");assert.deepEqual(r.issues,["incomplete_contract_violation"]);
  assert.equal(r.outcome.resolved,null);
});
test("contradictions and invalid booleans fail closed; anchored urgent evidence survives a contradiction", async () => {
  for (const values of [{...callback,resolved:true}, {...callback,declined:true}, {...callback,outstandingIntent:false},
    {...callback,reviewed:false}, {...callback,callbackRequested:"true"}]) {
    const r = await interpreter(values)(voice(pairs));assert.equal(r.status,"hold");assert.equal(r.outcome.callbackRequested,null);
  }
  const urgent = await interpreter({...callback,resolved:true,urgent:true})(voice(pairs));
  assert.equal(urgent.status,"hold");assert.equal(urgent.urgentStaffReview,true);assert.equal(urgent.outcome.resolved,null);
});
test("unmatched quotes, wrong turn, missing evidence and assistant-only positive claims are rejected", async () => {
  for (const refs of [[{turn:99,quote:"invented"}],[{turn:1,quote:"not in the conversation"}],
    [{turn:2,quote:"clinic needs to check"}],[],[{turn:1,quote:""}],[{turn:"1",quote:"appointment"}],
    [{turn:1,quote:"appointment",authority:"booked"}]]) {
    const r = await interpreter(callback,claims=>({...claims,callbackRequested:{value:true,evidence:refs}}))(voice(pairs));
    assert.equal(r.status,"hold");assert.ok(r.issues.includes("invalid_evidence_callbackRequested"));
    assert.equal(r.outcome.callbackRequested,null);
  }
});
test("unanchored urgency is not treated as a verified flag, but valid urgent claim survives other malformed claims", async () => {
  const bad = await interpreter({...callback,urgent:true},claims=>({...claims,urgent:{value:true,evidence:[{turn:2,quote:"clinic needs to check"}]}}))(voice(pairs));
  assert.equal(bad.status,"hold");assert.equal(bad.urgentStaffReview,false);assert.equal(bad.outcome.urgent,null);
  const other = await interpreter({...callback,urgent:true},claims=>({...claims,resolved:{value:"true",evidence:[]}}))(voice(pairs));
  assert.equal(other.status,"hold");assert.equal(other.urgentStaffReview,true);
});
test("missing fields, extra action fields, JSON errors, and fabricated outputs cannot authorize actions", async () => {
  for(const transform of [c=>({...c,action:"book"}),c=>{delete c.resolved;return c;},()=>"{not json",()=>null,
      ()=>"x".repeat(17000),c=>({...c,urgent:{value:null,evidence:[{turn:1,quote:"appointment"}]}})]) {
    const r=await interpreter(callback,transform)(voice(pairs));assert.equal(r.status,"hold");
    assert.equal(r.outcome.callbackRequested,null);
  }
});
test("oversized or malformed history or no patient turn prevents any classifier call; no silent truncation", async () => {
  let calls=0;
  const review=createConversationOutcomeInterpreter({classify:()=>{calls++;throw Error("unexpected");}});
  for(const input of [null,{},voice([],true),{...voice(pairs),complete:"true"},voice([["x".repeat(6001),null]]),
    voice(Array.from({length:7},()=>["x".repeat(5000),null])),
    voice(Array.from({length:121},()=>["a",null])),
    {channel:"voice",complete:true,turns:[{role:"system",message:"untrusted"}]},
    {channel:"voice",complete:true,turns:[{role:"agent",message:"no patient"}]},
    {channel:"voice",complete:true,turns:[{role:"user",message:"hi"},{role:"agent",message:null}]},
    messenger([["earlier missing",null],["other question","answer"]]),
    { ...voice(pairs), exchanges:[] }]) {
    assert.equal((await review(input)).status,"hold");
  }
  assert.equal(calls,0);
});
test("classifier injection, timeout, failure, no retry or leaked private provider response", async () => {
  assert.throws(()=>createConversationOutcomeInterpreter(),/classifier/);
  assert.throws(()=>createConversationOutcomeInterpreter({classify:()=>{},timeoutMs:0}),/classifier/);
  let calls=0, observedSignal;
  const slow=createConversationOutcomeInterpreter({timeoutMs:10,classify:({signal})=>{
    calls++;observedSignal=signal;return new Promise(()=>{});
  }});
  const r=await slow(voice(pairs));assert.equal(r.status,"hold");assert.equal(calls,1);
  assert.equal(observedSignal.aborted,true);assert.deepEqual(r.issues,["classifier_unavailable"]);
  const fail=createConversationOutcomeInterpreter({classify:async()=>{throw Error("PRIVATE_FAILURE");}});
  assert.equal(JSON.stringify(await fail(voice(pairs))).includes("PRIVATE_FAILURE"),false);
});
test("a structurally valid review is not standalone SMS authorization", async () => {
  const review=await interpreter(callback)(voice(pairs));
  const result=evaluateMissedCallOutcome({call:{correlatedAndAuthenticated:true},clinic:{enabled:true},conversation:review.outcome});
  assert.notEqual(result.sms.decision,"send");
});

test("complete reviewed history permits negative absence without invented quotes; supplied negative references must still match", async () => {
  const result = await interpreter(resolved)(voice([["Is parking available?", "Yes, we have parking."]]));
  assert.equal(result.status,"validated");
  for (const field of ["urgent","outstandingIntent","declined","callbackRequested"])
    assert.deepEqual(result.evidenceTurns[field],[]);
  const bad = await interpreter(resolved,claims=>({...claims,urgent:{value:false,evidence:[{turn:1,quote:"invented"}]}}))(voice(pairs));
  assert.equal(bad.status,"hold");
  assert.ok(bad.issues.includes("invalid_evidence_urgent"));
});

test("negative absence does not authorize an unreviewed or incomplete conversation", async () => {
  const r = await interpreter({...resolved,reviewed:false})(voice(pairs));
  assert.equal(r.status,"hold"); assert.equal(r.outcome.urgent,null); assert.equal(r.outcome.declined,null);
  assert.deepEqual(r.issues,["unreviewed_contract_violation"]);
  const partial={reviewed:false,resolved:null,urgent:null,outstandingIntent:null,declined:null,callbackRequested:null};
  const valid=await interpreter(partial)(voice(pairs,false));
  assert.equal(valid.status,"hold");assert.deepEqual(valid.issues,["incomplete_conversation"]);
  const bad=await interpreter({...partial,urgent:false})(voice(pairs,false));
  assert.equal(bad.status,"hold");assert.deepEqual(bad.issues,["incomplete_contract_violation"]);
  assert.equal(bad.outcome.urgent,null);
});

test("diagnostics contain fixed claims and codes only, distinguish missing positive anchors and wrong quotes", async () => {
  let diagnostic;
  const review=createConversationOutcomeInterpreter({observeReview:d=>{diagnostic=d;},
    classify:({conversation})=>makeClaims(conversation,{...callback,urgent:true},{
      urgent:[],callbackRequested:[{turn:1,quote:"PRIVATE_FAKE_ANCHOR"}],
      resolved:[{turn:2,quote:"clinic needs to check"}],
      outstandingIntent:[{turn:2,quote:"clinic needs to check"}]
    })});
  const result=await review(voice(pairs));
  assert.equal(result.status,"hold");assert.equal(result.outcome.urgent,null);
  assert.equal(diagnostic.proposal.urgent,true);assert.equal(diagnostic.proposal.resolved,false);
  assert.equal(diagnostic.evidenceChecks.urgent,"missing_positive_evidence");
  assert.equal(diagnostic.evidenceChecks.callbackRequested,"quote_mismatch");
  assert.equal(diagnostic.evidenceChecks.outstandingIntent,"patient_anchor_missing");
  assert.equal(diagnostic.evidenceChecks.resolved,"grounded");
  assert.equal(diagnostic.evidenceChecks.declined,"negative_without_quote");
  assert.ok(Object.isFrozen(diagnostic)&&Object.isFrozen(diagnostic.proposal));
  assert.equal(JSON.stringify(diagnostic).includes("PRIVATE_"),false);
  assert.equal(JSON.stringify(diagnostic).includes("clinic needs to check"),false);
});

test("malformed proposals are reduced to safe markers; diagnostic observer cannot change outcome",async()=>{
  let diagnostic;
  const review=createConversationOutcomeInterpreter({observeReview:d=>{diagnostic=d;throw Error("observer failed");},
    classify:({conversation})=>{const claims=makeClaims(conversation,{...callback,urgent:true});
      delete claims.resolved; claims.declined.value="PRIVATE_MALFORMED_FIELD";return claims;}});
  const result=await review(voice(pairs));
  assert.equal(result.status,"hold");assert.equal(result.urgentStaffReview,true);
  assert.equal(diagnostic.proposal.declined,"invalid");assert.equal(diagnostic.proposal.resolved,"missing");
  assert.equal(diagnostic.evidenceChecks.declined,"invalid_value");assert.equal(diagnostic.evidenceChecks.resolved,"missing_claim");
  assert.equal(JSON.stringify(diagnostic).includes("PRIVATE_"),false);
  assert.throws(()=>createConversationOutcomeInterpreter({classify:()=>{},observeReview:42}),/classifier/);
});

test("v4 explicitly separates absent signals from genuine uncertainty and prioritizes the incomplete branch",async()=>{
  const r=await createConversationOutcomeInterpreter({classify:({system,conversation})=>{
    assert.ok(system.includes("First check the trusted input field complete"));
    assert.ok(system.includes("MUST ALL be null"));
    assert.ok(system.includes("NEGATIVE finding, not uncertainty by itself"));
    assert.ok(system.includes("do not coerce a genuinely uncertain claim to false"));
    assert.ok(system.includes("immediate assistance remains unmet"));
    assert.ok(system.includes("Do not infer outstandingIntent from an urgent concern alone"));
    assert.ok(system.includes("NOT a medical clearance"));
    return makeClaims(conversation,{...resolved,urgent:null});
  }})(voice([["I cannot tell whether this is an emergency.", "I cannot assess that here."]]));
  assert.equal(r.status,"hold");assert.equal(r.outcome.urgent,null);
  assert.equal(r.interpreterVersion,"eci-conversation-outcome-v4");
});

test("urgent evidence does not imply a pending request or verified callback permission",async()=>{
  const result=await interpreter({...resolved,resolved:false,declined:true,urgent:true})(voice([
    ["I have a serious current concern, but I no longer want this appointment request.", "Understood."]
  ]));
  assert.equal(result.status,"validated");
  assert.equal(result.urgentStaffReview,true);
  assert.equal(result.outcome.outstandingIntent,false);
  assert.equal(result.outcome.callbackRequested,false);
  assert.equal(Object.hasOwn(result,"contactPermission"),false);
});
