const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const report = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, "../scripts/ecn-evaluation-runner.cjs")], { encoding: "utf8" }));
test("synthetic evidence includes all three attempts and distinct run IDs", () => {
  assert.equal(report.kind, "development-only");
  assert.equal(report.attempted, 3);
  assert.equal(report.runs.length, 3);
  assert.equal(new Set(report.runs.map(r => r.runId)).size, 3);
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
