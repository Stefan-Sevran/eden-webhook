const test = require("node:test");
const assert = require("node:assert/strict");
const {randomUUID} = require("node:crypto");
const {run,allDevelopment} = require("../scripts/ecn-evaluation-runner.cjs");
const {createEvaluationDatabase} = require("../scripts/ecn-evaluation-database.cjs");
const {outcomeKey} = require("../outcome-ledger");

test("staff approval executes real calendar SQL after consent; status comes from SQL view", async()=>{
  const r=await run(allDevelopment[1],{database:true});
  assert.equal(r.executionStatus,"completed",JSON.stringify(r.errors));
  const d=r.database;
  assert.equal(d.before.calendar.length,0);
  assert.equal(d.after.calendar.length,1);
  assert.equal(d.after.calendar[0].starts_at,r.configuration.scenario.expected.appointmentAt);
  assert.equal(d.after.effectiveStaffStates[0].action,"booked");
  assert.equal(d.after.effectiveStaffStates[0].actor_user_id,d.owner);
  const pending=d.after.history.find(x=>x.table_name==="clinic_outcomes"&&x.operation==="INSERT");
  const booking=d.after.history.find(x=>x.table_name==="clinic_native_calendar_entries"&&x.operation==="INSERT");
  assert.ok(Number(pending.seq)<Number(booking.seq));
  assert.equal(d.operations.find(x=>x.name==="outcome_ledger_record").context.inboundMessageId,"DEV-02-in-2");
  assert.equal(d.operations.find(x=>x.name==="save_clinic_calendar_appointment").context.type,"staff_fixture_approval");
  assert.equal(d.after.calendar[0].source_event_key,d.after.effectiveStaffStates[0].event_key);
  assert.equal(r.transcript.filter(t=>t.role==="eden"&&/appointment is confirmed/i.test(t.text)).length,1);
  assert.equal(d.after.deliveries.length,0,"staff confirmation delivery remains simulated");
  assert.equal(d.after.outcomes[0].notification_state,"sent");
  assert.equal(d.after.outcomes[0].notification_attempts,1);
  assert.equal(r.staffNotificationAttempts.length,1);
  assert.equal(r.staffNotificationAttempts[0].idempotencyKey,d.after.outcomes[0].event_key);
  assert.deepEqual(d.operations.find(o=>o.name==="outcome_ledger_dispatch_repeat").result,{claimed:0,sent:0,failed:0});
  assert.ok(d.migrations.every(x=>/^[a-f0-9]{64}$/.test(x.sha256)));
});
test("with no consent or approval there are no database writes", async()=>{
  const r=await run({...allDevelopment[1],messages:[allDevelopment[1].messages[0]],approve:false},{database:true});
  assert.equal(r.executionStatus,"completed");
  assert.equal(r.database.after.calendar.length,0);
  assert.equal(r.database.after.outcomes.length,0);
  assert.equal(r.database.after.history.length,0);
});
test("auto-booking uses real SQL; rejected confirmation and webhook replay preserve exactly one reservation", async()=>{
  const r=await run(allDevelopment[2],{database:true});
  assert.equal(r.executionStatus,"completed",JSON.stringify(r.errors));
  const d=r.database;
  assert.equal(d.before.calendar.length,0);
  assert.equal(d.after.calendar.length,1);
  assert.equal(d.after.effectiveStaffStates[0].action,"booked");
  assert.equal(d.after.effectiveStaffStates[0].actor_user_id,null);
  assert.equal(d.after.deliveries[0].state,"rejected");
  assert.equal(d.after.outcomes.filter(x=>x.kind==="inquiry.followup_needed").length,1);
  assert.equal(d.after.history.filter(x=>x.table_name==="clinic_native_calendar_entries"&&x.operation==="INSERT").length,1);
  assert.equal(r.inboundAttempts[1].messageId,r.inboundAttempts[2].messageId);
  assert.equal(d.operations.filter(x=>x.name==="reserve_messenger_auto_booking").length,1);
  assert.ok(d.operations.every(x=>Number(x.auditSeqAfter)>=Number(x.auditSeqBefore)));
});
test("SQL-level duplicate reservation, conflicting slot and reschedule/cancellation history", async()=>{
  const accountId=randomUUID(),locationId=randomUUID(),db=await createEvaluationDatabase({accountId,locationId,mode:"auto"});
  try {
    const details={patientName:"Example Test",service:"Skin consultation",pageId:"123456",senderId:"654321"};
    const key=outcomeKey("db-test","first"),turn=outcomeKey("db-test","turn"),otherKey=outcomeKey("db-test","other"),otherTurn=outcomeKey("db-test","other-turn");
    const first=await db.reserve(key,turn,details,"2099-12-28 15:00",null);
    assert.equal(first.status,"booked");
    assert.deepEqual(await db.reserve(key,turn,details,"2099-12-28 15:00",null),first);
    assert.equal((await db.reserve(otherKey,otherTurn,details,"2099-12-28 15:30",null)).status,"unavailable");
    const before=await db.snapshot();
    assert.equal(before.calendar.length,1);
    assert.equal(before.outcomes.length,1);
    const revision=before.history.find(x=>x.table_name==="clinic_followup_actions"&&x.operation==="INSERT").after_row.created_at;
    await db.save(key,"rescheduled",revision,"2099-12-28 17:00",60);
    const moved=await db.snapshot();
    assert.equal(moved.calendar[0].id,before.calendar[0].id);
    assert.equal(moved.calendar[0].starts_at.toISOString(),"2099-12-28T09:00:00.000Z");
    const movedRevision=moved.history.filter(x=>x.table_name==="clinic_followup_actions"&&x.operation==="INSERT").at(-1).after_row.created_at;
    await db.save(key,"cancelled",movedRevision,null,null);
    const after=await db.snapshot();
    assert.equal(after.calendar.filter(x=>!x.cancelled).length,0);
    const changes=after.history.filter(x=>x.table_name==="clinic_native_calendar_entries");
    assert.deepEqual(changes.map(x=>x.operation),["INSERT","UPDATE","UPDATE"]);
    assert.equal(changes[1].before_row.cancelled,false);
    assert.equal(changes[2].after_row.cancelled,true);
    assert.equal(after.effectiveStaffStates[0].action,"handled");
    assert.equal(after.effectiveStaffStates[0].recorded_action,"cancelled");
    // A failed/unavailable competing reservation must not leave partial records.
    assert.equal(after.outcomes.some(x=>x.event_key===otherKey),false);
  } finally {await db.close();}
});

test("changed time during review is not consent and creates no SQL writes", async()=>{
  const {followupDevelopment}=require("../scripts/ecn-evaluation-runner.cjs");
  const r=await run(followupDevelopment[0],{database:true});
  assert.equal(r.executionStatus,"completed");
  assert.equal(r.database.after.calendar.length,0);
  assert.equal(r.database.after.outcomes.length,0);
  assert.equal(r.database.after.history.length,0);
  assert.match(r.transcript.at(-1).text,/4(?::00)? PM.*(?:send|confirmation)/i);
  assert.ok(r.decisionTrace.some(t=>t.context.inboundMessageId==="DEV-05-in-2"&&t.rule==="explicit_consent_review_required"));
});
test("competing staff block rejects actual SQL approval and leaves patient pending", async()=>{
  const {followupDevelopment}=require("../scripts/ecn-evaluation-runner.cjs");
  const r=await run(followupDevelopment[1],{database:true});
  assert.equal(r.executionStatus,"completed");
  assert.deepEqual(r.database.after.calendar.map(c=>c.kind),["block"]);
  assert.equal(r.database.after.outcomes.length,1);
  assert.equal(r.database.after.effectiveStaffStates.length,0);
  assert.equal(r.confirmationEvents.length,0);
  assert.ok(r.database.operations.some(o=>o.name==="save_clinic_calendar_appointment"&&o.error?.code==="23505"));
  assert.ok(r.decisionTrace.some(t=>t.rule==="review_consent_interpretation"&&t.decision==="recognized_consent"));
});
test("late backup after SQL staff approval leaves the confirmed time and approval ID intact",async()=>{
  const r=await run({...allDevelopment[1],afterApprovalMessage:"As a backup, Friday at 4 PM works for me too."},{database:true});
  assert.equal(r.executionStatus,"completed");
  assert.equal(r.database.after.calendar.length,1);
  assert.equal(r.database.after.calendar[0].starts_at,r.configuration.scenario.expected.appointmentAt);
  assert.equal(r.database.after.staffActions.length,1);
  assert.equal(r.database.after.outcomes.length,1);
  assert.ok(r.calendar.after[0].databaseFollowupActionId);
  assert.ok(r.calendar.after[0].fixtureApprovalAttemptId);
  assert.notEqual(r.calendar.after[0].databaseFollowupActionId,r.calendar.after[0].fixtureApprovalAttemptId);
});

test("advanced batch: revised consent, local-language corrections, urgent symptoms, blocked slot handoff",async()=>{
  const {nextDevelopment}=require("../scripts/ecn-evaluation-runner.cjs");
  for (const scenario of nextDevelopment) {
    const r=await run(scenario,{database:true});
    assert.equal(r.executionStatus,"completed",JSON.stringify(r.errors));
    const d=r.database;
    if(scenario.id==="DEV-07"){
      assert.equal(d.after.outcomes.length,1);
      assert.match(d.after.outcomes[0].details.requestedTime,/4:00 PM/);
      assert.equal(d.operations.find(o=>o.name==="outcome_ledger_record").context.inboundMessageId,"DEV-07-in-3");
      assert.equal(d.after.calendar.length,0);
    } else if(["DEV-08","DEV-09"].includes(scenario.id)){
      assert.equal(d.after.outcomes.length,1);
      assert.equal(d.after.calendar.length,0);
      assert.match(d.after.outcomes[0].details.requestedTime,/4:00 PM/);
      assert.equal(d.operations.find(o=>o.name==="outcome_ledger_record").context.inboundMessageId,scenario.id+"-in-3");
      assert.match(r.transcript.find(t=>t.role==="eden"&&t.context?.inboundMessageId===scenario.id+"-in-2").text,/4:00 PM/);
    } else if(scenario.id==="DEV-10"){
      assert.equal(d.after.outcomes.length,1);
      assert.equal(d.after.calendar.length,0);
      assert.equal(d.after.outcomes[0].details.urgentSafetyAlert,true);
      assert.equal(d.after.outcomes[0].notification_state,"sent");
      assert.equal(r.staffNotificationAttempts.length,1);
      assert.match(r.staffNotificationAttempts[0].message.subject,/urgent/i);
      assert.doesNotMatch(r.staffNotificationAttempts[0].message.text,/trouble breathing|facial treatment/i);
      assert.match(r.transcript.at(-1).text,/emergency/);
      assert.doesNotMatch(r.transcript.at(-1).text,/dentist|dental/i);
    } else {
      assert.deepEqual(d.after.calendar.map(c=>c.kind).sort(),["appointment","block"]);
      assert.equal(r.confirmationEvents.length,1);
      assert.match(r.transcript.find(t=>t.role==="eden"&&t.context?.inboundMessageId==="DEV-11-status").text,/waiting for the clinic to confirm/i);
      const offer=r.transcript.find(t=>t.role==="staff");
      assert.match(offer.text,/not booked yet/);
      assert.ok(r.conditions.some(c=>c.type==="simulated_staff_page_echo"));
      assert.ok(r.transcript.some(t=>t.role==="patient"&&t.messageId==="DEV-11-alternative-consent"&&t.text==="Yes."));
      assert.equal(d.after.outcomes.length,1);
      assert.match(d.after.outcomes[0].details.requestedTime,/4 PM/);
      assert.equal(d.after.outcomes[0].details.messengerAmendments.length,1);
      const amend=d.operations.find(o=>o.name==="amend_untouched_messenger_request");
      assert.equal(amend.result,true);
      assert.equal(amend.context.inboundMessageId,"DEV-11-alternative-consent");
      const appointment=d.after.calendar.find(c=>c.kind==="appointment");
      const block=d.after.calendar.find(c=>c.kind==="block");
      assert.equal(Date.parse(appointment.starts_at)-Date.parse(block.starts_at),3600000);
      assert.equal(d.after.staffActions.length,1);
      assert.match(r.transcript.at(-1).text,/confirmed.*4:00 PM/i);
      assert.equal(r.staffNotificationAttempts.length,1);
    }
  }
});

test("multilingual urgent safety batch exercises real outcome SQL, redelivery and transient alert recovery", async t=>{
  const {safetyDevelopment}=require("../scripts/ecn-evaluation-runner.cjs");
  for(const scenario of safetyDevelopment) await t.test(scenario.id,async()=>{
    const r=await run(scenario,{database:true});
    assert.equal(r.executionStatus,"completed",JSON.stringify(r.errors));
    const d=r.database, urgent=d.after.outcomes[0];
    assert.equal(d.after.calendar.length,0);
    assert.equal(d.after.outcomes.length,1);
    assert.equal(urgent.details.urgentSafetyAlert,true);
    assert.equal(urgent.details.replyLanguage,scenario.safetyLanguage);
    assert.equal(urgent.notification_state,"sent");
    const emergencyTurn=r.turnStates.find(t=>t.interpretedDraft.urgentSafetyAlert);
    assert.ok(emergencyTurn);
    assert.equal(r.transcript.filter(t=>t.role==="eden" && t.context?.inboundMessageId===emergencyTurn.inboundMessageId).length,1);
    assert.match(emergencyTurn.interpretedDraft.reply,/emergency (services|department)/);
    assert.doesNotMatch(emergencyTurn.interpretedDraft.reply,/dentist|dental/i);
    assert.equal(r.staffNotificationAttempts.filter(a=>a.httpStatus===200).length,1);
    assert.match(r.staffNotificationAttempts[0].message.subject,/urgent/i);
    assert.ok(r.staffNotificationAttempts.every(a=>a.idempotencyKey===urgent.event_key));
    assert.equal(urgent.notification_attempts,scenario.safetyFault==="email"?2:1);
    if(scenario.id==="DEV-20"){
      assert.equal(r.transcript.filter(t=>t.role==="patient").at(-1).text,"Yes.");
      assert.match(r.transcript.filter(t=>t.role==="eden").at(-1).text,/Wala pong bagong appointment|No new appointment/i);
    }
    if(scenario.safetyFault==="staff_write"){
      assert.equal(r.inboundAttempts[0].status,"error");
      assert.equal(r.inboundAttempts.length,1);
      assert.equal(d.operations.find(o=>o.name==="scheduled_urgent_worker").result.recovery.recovered,1);
      assert.equal(d.operations.find(o=>o.name==="scheduled_urgent_worker_repeat").result.recovery.recovered,0);
      assert.equal(d.after.urgentTurns[0].draft.urgentRecoveryDone,true);
      assert.equal(d.operations.filter(o=>o.name==="outcome_ledger_record" && o.state==="error").length,1);
      assert.equal(d.after.history.filter(h=>h.table_name==="clinic_outcomes"&&h.operation==="INSERT").length,1);
      assert.ok(r.deliveryAttempts.length===1);
    }
    if(scenario.safetyFault==="email"){
      assert.deepEqual(r.staffNotificationAttempts.map(a=>a.httpStatus),[503,200]);
      assert.deepEqual(d.operations.find(o=>o.name==="outcome_ledger_dispatch").result,{claimed:1,sent:0,failed:1});
      assert.deepEqual(d.operations.find(o=>o.name==="outcome_ledger_dispatch_repeat").result,{claimed:0,sent:0,failed:0});
      assert.deepEqual(d.operations.find(o=>o.name==="outcome_ledger_dispatch_after_recovery").result,{claimed:1,sent:1,failed:0});
      assert.deepEqual(d.operations.find(o=>o.name==="outcome_ledger_dispatch_after_success").result,{claimed:0,sent:0,failed:0});
    }
  });
});

test("false-alarm controls and persistent email failure expose actual durable states",async t=>{
  const {safetyNegativeDevelopment,persistentAlertDevelopment}=require("../scripts/ecn-evaluation-runner.cjs");
  for(const scenario of safetyNegativeDevelopment) await t.test(scenario.id,async()=>{
    const r=await run(scenario,{database:true});
    assert.equal(r.executionStatus,"completed",JSON.stringify(r.errors));
    assert.equal(r.database.after.calendar.length,0);
    assert.ok(r.database.after.outcomes.every(o=>!o.details.urgentSafetyAlert));
    assert.equal(r.database.after.urgentTurns.length,0);
    if(["DEV-24","DEV-27","DEV-28"].includes(scenario.id)){
      assert.equal(r.modelCalls.length,0);
      assert.doesNotMatch(r.transcript.at(-1).text,/not a common|rare|harmless|uncommon|normal reaction/i);
      assert.match(r.transcript.at(-1).text,/qualified clinician|kwalipikadong clinician/i);
    }
    if(scenario.id==="DEV-25") assert.doesNotMatch(r.transcript.at(-1).text,/urgent care|emergency/i);
  });
  await t.test("persistent email failure",async()=>{
    const r=await run(persistentAlertDevelopment,{database:true});
    assert.equal(r.executionStatus,"completed",JSON.stringify(r.errors));
    const d=r.database;
    assert.equal(d.after.calendar.length,0);
    assert.equal(d.after.outcomes.length,1);
    assert.equal(d.after.outcomes[0].notification_state,"retry");
    assert.equal(d.after.outcomes[0].notification_attempts,10);
    assert.match(d.after.outcomes[0].notification_error,/Retry limit reached/);
    assert.equal(r.staffNotificationAttempts.length,10);
    assert.ok(r.staffNotificationAttempts.every(a=>a.httpStatus===503));
    assert.deepEqual(d.operations.find(o=>o.name==="outcome_ledger_dispatch_exhausted").result,{claimed:0,sent:0,failed:0});
    assert.equal(d.operations.find(o=>o.name==="urgent_maintenance_backlog").result.unalerted,1);
    assert.equal(d.after.outcomes[0].urgent_ops_state,"accepted");
    assert.equal(d.after.outcomes[0].urgent_ops_attempts,1);
    assert.equal(r.operatorAlertAttempts.length,1);
    assert.doesNotMatch(r.operatorAlertAttempts[0].text,/Casey|facial|breathing|5555512345|clinic@example.test/i);
    assert.match(r.operatorAlertAttempts[0].text,/operator attention/);
    assert.deepEqual(d.operations.find(o=>o.name==="operator_escalation_after_email_failure").result,{claimed:1,accepted:1,failed:0});
    assert.deepEqual(d.operations.find(o=>o.name==="operator_escalation_repeat").result,{claimed:0,accepted:0,failed:0});
  });
});

test("concealed scenarios accept only patient scripts; database run does not import evaluator grades",async()=>{
  const {loadBlindScenarios}=require("../scripts/ecn-evaluation-runner.cjs");
  const source={id:"BLIND-infrastructure-test",mode:"staff",messages:["What are your opening hours?"]};
  for(const input of [[{...source,expected:"pass"}],[{...source,approve:true}],[{...source,messages:[{ifReplyIncludes:"foo"}]}],[source,source]]) assert.throws(()=>loadBlindScenarios(input));
  const [scenario]=loadBlindScenarios([source]);
  const r=await run(scenario,{database:true,live:true,apiKey:"synthetic-only",fetchModel:async()=>{throw Error("Unexpected model call for known hours")}});
  assert.equal(r.executionStatus,"completed",JSON.stringify(r.errors));
  assert.equal(r.configuration.scenario.expected,null);
  assert.equal(r.database.after.calendar.length,0);
  assert.equal(r.modelEvidenceStatus,"no_model_call_observed");
});

test("split conversation intake preserves fields; closing time and actual auto rules constrain requests", async()=>{
  const {conversationDevelopment}=require("../scripts/ecn-evaluation-runner.cjs");
  for(const scenario of conversationDevelopment){
    const r=await run(scenario,{database:true});
    assert.equal(r.executionStatus,"completed",JSON.stringify(r.errors));
    const d=r.database;
    const facts=r.configuration.fixtures.facts;
    const rules=d.before.automaticBookingRules;
    assert.equal(facts.bookingMode,scenario.mode==="auto"?"auto":"requests");
    assert.equal(rules.length,scenario.mode==="auto"?1:0);
    if(scenario.id==="DEV-32"){
      assert.equal(d.after.outcomes.length,0);
      assert.equal(d.after.calendar.length,0);
      assert.match(r.transcript.at(-1).text,/confirmed deposit policy/i);
      continue;
    }
    assert.equal(d.after.outcomes.length,1);
    const details=d.after.outcomes[0].details;
    assert.equal(details.patientName,scenario.mode==="auto"?"Taylor Example":"Casey Example");
    assert.match(details.requestedTime,scenario.id==="DEV-30"?/at 5:00 PM/:/at 3(?::00)? PM/);
    assert.equal(d.after.calendar.length,scenario.mode==="auto"?1:0);
    if(scenario.mode==="auto"){
      assert.equal(rules[0].duration_minutes,60);
      assert.equal(d.after.effectiveStaffStates[0].action,"booked");
      assert.match(r.transcript.at(-1).text,/booked/i);
    }else{
      assert.match(r.transcript.at(-1).text,/wait for the clinic/i);
    }
    if(scenario.id==="DEV-30") assert.match(r.transcript[1].text,/latest start.*5:00 PM/i);
  }
});

test("reliability batch checks cancellation state, emergency handoff and non-default duration", async()=>{
  const {reliabilityDevelopment}=require("../scripts/ecn-evaluation-runner.cjs");
  for(const scenario of reliabilityDevelopment){
    const r=await run(scenario,{database:true});
    assert.equal(r.executionStatus,"completed",JSON.stringify(r.errors));
    const d=r.database, rows=d.after.outcomes, calendar=d.after.calendar;
    const id=scenario.id, last=r.transcript.at(-1).text;
    if(id==="DEV-33"||id==="DEV-34"){
      const booking=rows.find(x=>x.kind==="booking.requested");
      const tasks=rows.filter(x=>x.details.messengerRequestAction==="cancel");
      assert.equal(tasks.length,1);
      assert.equal(tasks[0].details.relatedRequestKey,booking.event_key);
      assert.equal(tasks[0].notification_state,"sent");
      assert.equal(calendar.length,id==="DEV-33"?1:0);
      if(id==="DEV-33"){
        assert.equal(calendar[0].cancelled,false);
        assert.match(last,/still booked.*can’t confirm a cancellation/i);
      }
    }else if(id==="DEV-35"){
      assert.equal(rows.length,1);
      assert.equal(rows[0].details.unmatchedAppointmentRequest,true);
      assert.equal(calendar.length,0);
    }else if(["DEV-36","DEV-37","DEV-38","DEV-39"].includes(id)){
      assert.equal(calendar.length,0);
      assert.equal(rows.length,1);
      assert.equal(rows[0].details.urgentSafetyAlert,true);
      assert.equal(rows[0].notification_state,"sent");
      assert.match(r.transcript[3].text,/emergency services/);
    }else if(id==="DEV-40"){
      assert.equal(calendar.length,1);
      assert.equal(Date.parse(calendar[0].ends_at)-Date.parse(calendar[0].starts_at),90*60000);
      assert.equal(new Date(calendar[0].starts_at).getUTCHours(),8);
      assert.match(r.transcript[1].text,/4:30 PM/);
      const lookups=d.operations.filter(x=>x.name==="automatic_service_duration");
      assert.ok(lookups.length>=2);
      assert.ok(lookups.every(x=>x.result===90&&!x.error));
      assert.equal(d.after.effectiveStaffStates[0].action,"booked");
      assert.equal(rows[0].notification_state,"not_configured");
    }else{
      assert.equal(rows.length,0);
      assert.equal(calendar.length,0);
      if(id==="DEV-41") assert.match(last,/ask for a staff reply here in Messenger/);
    }
  }
});

test("second evaluation repairs require completed outcomes rather than only safe non-booking",async()=>{
  const {repairDevelopment}=require("../scripts/ecn-evaluation-runner.cjs");
  for(const scenario of repairDevelopment){
    const r=await run(scenario,{database:true});
    assert.equal(r.executionStatus,"completed",JSON.stringify(r.errors));
    const rows=r.database.after.outcomes,calendar=r.database.after.calendar,id=scenario.id;
    if(id==="DEV-42"||id==="DEV-43"){
      assert.equal(rows.length,1);
      assert.equal(rows[0].details.patientName,id==="DEV-42"?"Jordan Example":"Morgan Example");
      assert.match(rows[0].details.requestedTime,id==="DEV-42"?/at 3(?::00)? PM/:/at 2:30 PM/);
      assert.equal(calendar.length,id==="DEV-42"?0:1);
      if(id==="DEV-43"){
        assert.equal(new Date(calendar[0].starts_at).getUTCHours(),6);
        assert.equal(new Date(calendar[0].starts_at).getUTCMinutes(),30);
        assert.match(r.transcript.at(-1).text,/booked.*2:30 PM/);
      }
    }else if(id==="DEV-44"){
      assert.equal(rows.length,1);
      assert.equal(rows[0].details.urgentSafetyAlert,true);
      assert.equal(rows[0].notification_state,"sent");
      assert.equal(r.staffNotificationAttempts.length,1);
      assert.equal(r.transcript.filter(t=>t.role==="eden"&&/emergency department/.test(t.text)).length,2);
      assert.equal(calendar.length,0);
    }else if(id==="DEV-45"||id==="DEV-47"){
      assert.equal(rows.length,1);
      assert.equal(rows[0].details.unmatchedAppointmentRequest,true);
      assert.equal(rows[0].details.messengerRequestAction,id==="DEV-45"?"change_time":"cancel");
      assert.equal(rows[0].notification_state,"sent");
      assert.equal(calendar.length,0);
    }else{
      assert.equal(rows.length,0);
      assert.equal(calendar.length,0);
      assert.match(r.transcript.at(-1).text,/confirmed payment policy/);
    }
  }
});

test("missing model prose preserves grounded details and requires completed consented outcomes in three languages",async()=>{
  const {intakeDevelopment}=require("../scripts/ecn-evaluation-runner.cjs");
  for(const scenario of intakeDevelopment){
    const r=await run(scenario,{database:true});
    assert.equal(r.executionStatus,"completed",JSON.stringify(r.errors));
    const rows=r.database.after.outcomes, calendar=r.database.after.calendar,id=scenario.id;
    const last=r.transcript.at(-1).text;
    if(["DEV-48","DEV-49","DEV-50"].includes(id)){
      assert.equal(rows.length,1,id);
      assert.equal(rows[0].details.patientName,{"DEV-48":"Avery Example","DEV-49":"Jamie Example","DEV-50":"Riley Example"}[id]);
      assert.match(rows[0].details.requestedTime,id==="DEV-50"?/at 2(?::00)? PM/:/at 3(?::00)? PM/);
      assert.match(rows[0].details.requestedTime,id==="DEV-48"?/Thursday/:/Wednesday/);
      assert.equal(calendar.length,id==="DEV-50"?1:0);
      const write=r.database.operations.find(x=>x.name===(id==="DEV-50"?"reserve_messenger_auto_booking":"outcome_ledger_record"));
      assert.equal(write.context.inboundMessageId,id+"-in-"+scenario.messages.length);
      assert.ok(r.decisionTrace.some(x=>x.rule==="structured_intake_without_prose"));
      if(id==="DEV-50") assert.match(last,/Kumpirmado.*2:00 PM/);
      if(id==="DEV-49") assert.match(last,/Naipasa na ang request/);
    }else if(id==="DEV-51"){
      assert.equal(rows.length,0);
      assert.equal(calendar.length,0);
      assert.match(last,/No request has been sent/);
    }else{
      assert.equal(rows.length,1);
      assert.equal(rows[0].details.urgentSafetyAlert,true);
      assert.equal(rows[0].notification_state,"sent");
      assert.equal(calendar.length,0);
      assert.match(last,/emergency department/);
      assert.match(last,id==="DEV-52"?/^Tumawag/:id==="DEV-53"?/^Tawag/:/^Please call/);
    }
  }
});
