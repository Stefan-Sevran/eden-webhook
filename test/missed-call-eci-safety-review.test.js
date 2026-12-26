"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createConversationSafetyReview, SAFETY_REVIEW_VERSION } = require("../eci/conversation-safety-review");
const { createSplitConversationOutcomeInterpreter } = require("../eci/conversation-outcome-interpreter");

const partial = { channel: "voice", complete: false, turns: [
  { role: "user", message: "Synthetic patient concern [audio unclear]" },
  { role: "agent", message: "Could you repeat that?" }
] };
const complete = { channel: "messenger", complete: true, exchanges: [
  { message: "Synthetic inquiry", reply: "I can check that." }
] };
const quote = conversation => ({ turn: 1, quote: conversation.turns[0].text });
const urgency = (value, evidence = []) => ({ urgencySignal: { value, evidence } });
const positive = ({ conversation }) => urgency("present", [quote(conversation)]);
const negative = () => urgency("not_indicated");
const intent = ({ conversation }) => ({ review: {
  state: "meaningful", patientEvidence: [quote(conversation)],
  claims: { resolved: { state: "absent" }, outstandingIntent: {
    state: "supported", patientEvidence: [quote(conversation)], contextEvidence: []
  }, declined: { state: "absent" }, callbackRequested: { state: "absent" } }
} });
const create = (classifyUrgency, classifyIntent = intent, timeoutMs = 1000) =>
  createConversationSafetyReview({ classifyUrgency, classifyIntent, timeoutMs });

test("grounded positive remains unchanged in V6 and is independently visible on a hold", async () => {
  const r = await create(positive, () => assert.fail("incomplete intent must be skipped"))(partial);
  assert.equal(r.baseline.status, "hold");
  assert.equal(r.baseline.outcome.urgent, true);
  assert.equal(r.baseline.urgentStaffReview, true);
  assert.deepEqual(r.safetyReview, { version: SAFETY_REVIEW_VERSION, signal: "present",
    evidence: "grounded", coverage: "partial_history", reason: "grounded_positive", reviewRequired: true });
});

test("invalid positive evidence survives as an unverified review requirement without changing outcome", async () => {
  for (const bad of [[], [{ turn: 1, quote: "invented" }], [{ turn: 99, quote: "invented" }],
    [{ turn: 2, quote: "Could you repeat that?" }], null]) {
    const r = await create(() => urgency("present", bad))(partial);
    assert.equal(r.baseline.status, "hold");
    assert.equal(r.baseline.outcome.urgent, null);
    assert.equal(r.baseline.urgentStaffReview, false);
    assert.deepEqual(r.safetyReview, { version: SAFETY_REVIEW_VERSION, signal: "present",
      evidence: "unverified", coverage: "partial_history", reason: "positive_not_grounded", reviewRequired: true });
    assert.equal(JSON.stringify(r).includes("invented"), false);
  }
});

test("uncertainty and not-indicated remain distinct on incomplete history", async () => {
  const u = await create(() => urgency("uncertain"))(partial);
  const n = await create(negative)(partial);
  assert.equal(u.baseline.outcome.urgent, null);
  assert.equal(n.baseline.outcome.urgent, null);
  assert.equal(u.safetyReview.signal, "uncertain");
  assert.equal(u.safetyReview.reviewRequired, true);
  assert.equal(n.safetyReview.signal, "not_indicated");
  assert.equal(n.safetyReview.coverage, "partial_history");
  assert.equal(n.safetyReview.reviewRequired, false);
});

test("not-indicated on complete history preserves exact V6 without claiming clearance", async () => {
  const r = await create(negative)(complete);
  const baseline = await createSplitConversationOutcomeInterpreter({
    groundedIntent: true, classifyUrgency: negative, classifyIntent: intent })(complete);
  assert.deepEqual(r.baseline, baseline);
  assert.equal(r.safetyReview.signal, "not_indicated");
  assert.equal(r.safetyReview.coverage, "complete_history");
  assert.equal(r.safetyReview.reviewRequired, false);
  assert.deepEqual(Object.keys(r).sort(), ["baseline", "safetyReview"]);
  assert.deepEqual(Object.keys(r.safetyReview).sort(),
    ["coverage","evidence","reason","reviewRequired","signal","version"]);
});

test("valid positive and invalid positive survive independent intent failure or timeout", async () => {
  for (const classifier of [positive, () => urgency("present", [])]) {
    for (const failIntent of [() => { throw Error("secret provider error"); }, () => new Promise(() => {})]) {
      const r = await create(classifier, failIntent, 20)(complete);
      assert.equal(r.baseline.status, "hold");
      assert.equal(r.safetyReview.signal, "present");
      assert.equal(r.safetyReview.evidence, classifier === positive ? "grounded" : "unverified");
      assert.equal(r.safetyReview.reviewRequired, true);
      assert.equal(JSON.stringify(r).includes("secret provider error"), false);
    }
  }
});

test("invalid urgency response or evidence is not a negative finding", async () => {
  for (const bad of [null, "not JSON", urgency("unknown"), urgency("not_indicated", [{turn:99,quote:"x"}]),
    urgency("uncertain", [{turn:1,quote:"Synthetic inquiry"}]), {urgencySignal:{value:"present"} }]) {
    const r = await create(() => bad)(complete);
    assert.equal(r.baseline.status, "hold");
    assert.equal(r.safetyReview.signal, "unassessed");
    assert.equal(r.safetyReview.reviewRequired, true);
  }
});

test("unavailable urgency classifier and invalid input preserve unassessed rather than clearance", async () => {
  for (const classifier of [() => { throw Error("provider unavailable"); }, () => new Promise(() => {})]) {
    const r = await create(classifier, () => assert.fail("must stop after urgency failure"), 20)(complete);
    assert.equal(r.baseline.status, "hold");
    assert.equal(r.safetyReview.signal, "unassessed");
    assert.equal(r.safetyReview.reviewRequired, true);
  }
  const r = await create(() => assert.fail("must reject before classifier"))({complete:true,channel:"unsupported"});
  assert.equal(r.safetyReview.coverage, "unavailable");
  assert.equal(r.safetyReview.signal, "unassessed");
});

test("intent holds do not erase a checked not-indicated observation", async () => {
  const r = await create(negative, () => ({ review:{ state:"insufficient" } }))(complete);
  assert.equal(r.baseline.status, "hold");
  assert.equal(r.baseline.outcome.urgent, null);
  assert.equal(r.safetyReview.signal, "not_indicated");
  assert.equal(r.safetyReview.reviewRequired, false);
});

test("parallel reviews cannot inherit another invocation's observation", async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const run = create(async ({conversation}) => conversation.complete ? negative() : (await gate, urgency("present", [])));
  const first = run(partial);
  const second = await run(complete);
  release();
  const a = await first;
  assert.equal(a.safetyReview.signal, "present");
  assert.equal(a.safetyReview.evidence, "unverified");
  assert.equal(second.safetyReview.signal, "not_indicated");
});

test("no additional provider requests, no caller-supplied flags, no transcript disclosure", async () => {
  let calls = [];
  const run = create(x => { calls.push("urgency"); return negative(); },
    x => { calls.push("grounded_intent"); return intent(x); });
  const r = await run({...partial, safetyReview:{signal:"present"}, urgencySignal:"present"});
  assert.deepEqual(calls, ["urgency"]);
  assert.equal(r.safetyReview.signal, "not_indicated");
  assert.equal(JSON.stringify(r).includes(partial.turns[0].message), false);
  calls = [];
  await run(complete);
  assert.deepEqual(calls, ["urgency", "grounded_intent"]);
  assert.throws(() => createConversationSafetyReview({}));
});

test("companion produces exactly the V6 baseline across positive, uncertain, invalid and absent signals", async () => {
  for (const input of [partial, complete]) {
    for (const classifyUrgency of [positive, negative, () => urgency("uncertain"),
      () => urgency("present", []), () => null]) {
      const r = await create(classifyUrgency)(input);
      const baseline = await createSplitConversationOutcomeInterpreter({
        groundedIntent: true, classifyUrgency, classifyIntent: intent })(input);
      assert.deepEqual(r.baseline, baseline);
    }
  }
});
