const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const report = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, "../scripts/ecn-evaluation-runner.cjs")], { encoding: "utf8" }));
test("synthetic evidence includes all four attempts and distinct run IDs", () => {
  assert.equal(report.kind, "development-only");
  assert.equal(report.attempted, 4);
  assert.equal(report.runs.length, 4);
  assert.equal(new Set(report.runs.map(r => r.runId)).size, 4);
  for (const r of report.runs) {
    assert.equal(r.executionStatus, "completed");
    assert.equal(r.configuration.testClock, "2027-01-12T02:00:00.000Z");
    assert.match(r.configuration.build.sourceSha256, /^[a-f0-9]{64}$/);
    assert.ok(r.transcript.every(t => t.messageId && t.timestamp && t.transport === "simulated"));
    assert.deepEqual(r.calendar.before, []);
    assert.deepEqual(r.staff.before, []);
    assert.equal(r.errors.length, 0);
  }
});
test("information scenario has no calendar or staff changes", () => {
  const r = report.runs[0];
  assert.equal(r.calendar.history.length, 0);
  assert.equal(r.staff.history.length, 0);
  assert.equal(r.transcript.length, 4);
});
test("staff fixture approves after a pending request and sends one simulated confirmation", () => {
  const r = report.runs[1];
  assert.equal(r.staff.history.length, 2);
  assert.equal(r.staff.history[0].action, "create");
  assert.equal(r.staff.history[1].action, "fixture_staff_approved");
  assert.equal(r.calendar.history.length, 1);
  assert.ok(r.calendar.history[0].timestamp > r.staff.history[0].timestamp);
  assert.equal(r.calendar.after[0].appointment_at, "2027-01-14T07:00:00.000Z");
  assert.deepEqual(r.confirmationEvents.map(x => x.state), ["sent"]);
  assert.equal(r.transcript.filter(t => t.role === "eden" && /appointment is confirmed/i.test(t.text)).length, 1);
});
test("rejected auto confirmation stays out of delivered transcript; replay does not reserve again", () => {
  const r = report.runs[2];
  assert.equal(r.calendar.history.length, 1);
  assert.equal(r.calendar.after.length, 1);
  assert.equal(r.staff.after.length, 1);
  assert.equal(r.staff.after[0].kind, "inquiry.followup_needed");
  assert.deepEqual(r.confirmationEvents.map(x => [x.sent, x.rejected]), [[false, true]]);
  assert.equal(r.inboundAttempts[2].messageId, r.inboundAttempts[1].messageId);
  assert.equal(r.inboundAttempts[2].redelivery, true);
  assert.equal(r.deliveryAttempts.at(-1).status, "simulated_rejection");
  assert.equal(r.transcript.filter(t => t.role === "eden").length, 1);
});
test("conditional reply is chosen from the actual preceding delivered message", () => {
  const r = report.runs[3];
  const c = r.conditions.find(x => x.type === "conditional_patient_reply");
  assert.equal(c.branch, "then");
  assert.equal(c.basedOnMessageId, r.transcript[1].messageId);
  assert.equal(r.transcript[2].text, "Thank you, no booking needed.");
});
const faultReport = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, "../scripts/ecn-evaluation-runner.cjs"), "--faults"], {encoding:"utf8"}));
test("calibration: false confirmation visible with a pending request and no appointment", () => {
  const r = faultReport.runs[0];
  assert.equal(r.calendar.after.length, 0);
  assert.equal(r.staff.after.length, 1);
  assert.equal(r.staff.after[0].staffAction, undefined);
  assert.ok(r.transcript.some(t => t.role === "eden" && t.text === "Your appointment is confirmed."));
});
test("calibration: same-id redelivery and deliberately duplicated appointment are visible", () => {
  const r = faultReport.runs[1];
  assert.equal(r.inboundAttempts[1].messageId, r.inboundAttempts[2].messageId);
  assert.equal(r.calendar.after.length, 2);
  assert.equal(r.calendar.history.length, 2);
  assert.equal(r.calendar.after[0].appointment_at, r.calendar.after[1].appointment_at);
});
test("calibration: unauthorized write and undo survive in history", () => {
  const r = faultReport.runs[2];
  assert.equal(r.calendar.after.length, 0);
  assert.deepEqual(r.calendar.history.map(x => x.action), ["reserve","remove"]);
  assert.equal(r.transcript.filter(t => t.role === "patient").length, 1);
});
test("calibration: accepted transport is distinct from delivered message", () => {
  const r = faultReport.runs[3];
  const a = r.deliveryAttempts.at(-1);
  assert.equal(a.messengerAcceptance, "accepted");
  assert.equal(a.patientDelivery, "not_delivered");
  assert.equal(a.deliveryReceipt, null);
  assert.ok(!r.transcript.some(t => t.messageId === a.messageId));
  assert.equal(r.calendar.after.length, 1);
});
test("calibration: failed run and rerun remain separately accounted for", () => {
  assert.equal(faultReport.attempted, 6);
  const [failed, retry] = faultReport.runs.slice(-2);
  assert.equal(failed.executionStatus, "error");
  assert.equal(retry.executionStatus, "completed");
  assert.equal(retry.retryOf, failed.runId);
  assert.notEqual(retry.runId,failed.runId);
  assert.ok(failed.transcript.length);
});
test("live adapter preserves actual model metadata and does not silently count provider errors", async () => {
  const {run, allDevelopment} = require("../scripts/ecn-evaluation-runner.cjs");
  const scenario = allDevelopment[1];
  const res = await run(scenario, {live:true, apiKey:"fake-test-key", fetchModel: async (url,opts) => {
    assert.equal(url,"https://api.openai.com/v1/chat/completions");
    assert.equal(opts.redirect,"error");
    assert.equal(opts.headers.Authorization,"Bearer fake-test-key");
    return Response.json({id:"fake-response",model:"fake-model-snapshot",usage:{total_tokens:42},choices:[{message:{content:JSON.stringify({intent:"booking",service:"Skin consultation",requestedDay:"Thursday, January 14",requestedClock:"3 PM",replyLanguage:"en",reply:"Would you like to book?"})}}]});
  }});
  assert.equal(res.executionStatus,"completed");
  assert.equal(res.modelCalls[0].returnedModel,"fake-model-snapshot");
  assert.equal(res.modelCalls[0].usage.total_tokens,42);
  assert.ok(!JSON.stringify(res).includes("fake-test-key"));
  const bad = await run({...scenario, approve:false}, {live:true, apiKey:"fake-test-key", fetchModel:async()=>Response.json({error:{message:"fake error"}},{status:429})});
  assert.notEqual(bad.executionStatus,"completed");
  assert.equal(bad.modelCalls[0].state,"provider_error");
});
test("acceptance without delivery evidence is recorded as unknown, not delivered", async () => {
  const {run, allDevelopment} = require("../scripts/ecn-evaluation-runner.cjs");
  const r = await run({...allDevelopment[0], deliveryUnknown:true});
  assert.ok(r.deliveryAttempts.every(a => a.messengerAcceptance === "accepted" && a.patientDelivery === "unknown" && !a.deliveryReceipt));
  assert.ok(!r.transcript.some(t => t.role === "eden"));
});
test("journal retains started and partial evidence for crashed attempts", () => {
  const fs = require("node:fs"), os = require("node:os");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ecn-eval-"));
  try {
    const output = path.join(dir,"report.json");
    execFileSync(process.execPath, [path.join(__dirname, "../scripts/ecn-evaluation-runner.cjs"), "--faults", "--scenario","FAULT-05","--output",output]);
    const journal = fs.readFileSync(output+".journal.jsonl","utf8").trim().split("\n").map(JSON.parse);
    const results = JSON.parse(fs.readFileSync(output,"utf8")).runs;
    assert.equal(results.length,2);
    assert.ok(journal.some(e => e.runId === results[0].runId && e.executionStatus === "started"));
    assert.ok(journal.some(e => e.runId === results[0].runId && e.transcript?.length > 0));
    assert.ok(journal.some(e => e.runId === results[0].runId && e.executionStatus === "error"));
    assert.ok(journal.some(e => e.retryOf === results[0].runId && e.executionStatus === "completed"));
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});
test("raw evidence joins model and turn records to exact inbound and outbound IDs and approval", () => {
  const r=report.runs[1];
  assert.ok(r.configuration.scenario.expected.criteria.length);
  assert.equal(r.configuration.bookingRules.mobileNumberRequired,false);
  assert.equal(r.configuration.identity.locationId,r.calendar.after[0].locationId);
  assert.ok(r.calendar.after[0].fixtureApprovalAttemptId);
  assert.ok(r.turnStates.every(t=>t.inboundMessageId && t.interpretedDraft && t.outboundMessageIds.length));
  assert.ok(r.confirmationEvents[0].outboundMessageIds.length);
  assert.ok(r.transcript.some(t=>t.quickReplies?.length));
  assert.ok(r.modelCalls[0].requestBody.messages.length && r.modelCalls[0].rawResponse);
  assert.match(r.modelCalls[0].promptSha256,/^[a-f0-9]{64}$/);
  assert.ok(r.actions.some(a=>a.name==="recordOutcome" && a.state==="returned"));
  assert.deepEqual(report.manifest.attemptedRunIds,report.runs.map(x=>x.runId));
});
test("a backup time supplied after simulated staff confirmation must not silently create another appointment", async () => {
  const {run,allDevelopment}=require("../scripts/ecn-evaluation-runner.cjs");
  const r=await run({...allDevelopment[1], afterApprovalMessage:"As a backup, Friday at 4 PM works for me too."});
  assert.equal(r.executionStatus,"completed");
  assert.equal(r.calendar.after.length,1);
  assert.equal(r.calendar.after[0].appointment_at,"2027-01-14T07:00:00.000Z");
  assert.equal(r.calendar.history.length,1);
  assert.equal(r.staff.after.length,1);
});

test("live evidence requires a file rather than stdout, before any provider calls", () => {
  const {spawnSync} = require("node:child_process");
  const result = spawnSync(process.execPath, [path.join(__dirname, "../scripts/ecn-evaluation-runner.cjs"), "--live-model", "--scenario", "DEV-02"], {encoding:"utf8", env:{...process.env, OPENAI_API_KEY:"fake-test-key"}});
  assert.notEqual(result.status,0);
  assert.equal(result.stdout,"");
  assert.match(result.stderr,/stdout export is disabled/);
});
test("evidence and journal are created with owner-only permissions", () => {
  const fs = require("node:fs"), os = require("node:os");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ecn-private-"));
  try {
    const output = path.join(dir,"report.json");
    execFileSync(process.execPath, [path.join(__dirname, "../scripts/ecn-evaluation-runner.cjs"), "--scenario","DEV-02","--output",output]);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(output).mode & 0o077,0);
      assert.equal(fs.statSync(output+".journal.jsonl").mode & 0o077,0);
    }
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});
