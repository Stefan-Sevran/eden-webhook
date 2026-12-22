const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { outcomeKey } = require("../outcome-ledger");
const { resolve } = require("node:path");
const { PGlite } = require("@electric-sql/pglite");
const { btree_gist } = require("@electric-sql/pglite/contrib/btree_gist");

const account = "b602d378-97fd-4ae4-8a7b-46db55ec84f0";
const location = "e6976652-b262-47ca-b7a6-fd2a0790ecc9";
const owner = "157f4a9b-449c-4280-953f-ff809b6b5f82";
const outsider = "aced9a02-b340-4051-835c-dbdecb341c11";

test("Daily Action confirms, moves and cancels one scoped calendar reservation", async () => {
  const db = new PGlite({ extensions: { btree_gist } });
  try {
    await db.exec(`
      create role anon; create role authenticated; create role service_role;
      create schema auth;
      create function auth.uid() returns uuid language sql stable
        as 'select nullif(current_setting(''request.jwt.claim.sub'', true), '''')::uuid';
      create schema extensions;
      create table public.clinic_locations (id uuid primary key, account_id uuid not null, timezone text not null);
      create table public.clinic_memberships (account_id uuid not null, user_id uuid not null, role text);
      create table public.clinic_outcomes (
        event_key text primary key, account_id uuid, location_id uuid, clinic_id text,
        kind text, channel text, status text, summary text, details jsonb, notification_state text,
        occurred_at timestamptz default clock_timestamp()
      );
      create table public.clinic_followup_actions (
        id uuid default gen_random_uuid() primary key,
        account_id uuid, location_id uuid, event_key text, actor_user_id uuid,
        action text constraint clinic_followup_actions_action_check check (action in ('booked', 'handled', 'reopened', 'claimed')),
        appointment_at timestamptz, prior_action_at timestamptz, assigned_user_id uuid,
        created_at timestamptz,
        constraint clinic_followup_appointment_check check (appointment_at is null or action = 'booked')
      );
      create table public.clinic_google_calendars (location_id uuid primary key);
      create table public.pearlsmile_calendar_claims (
        location_id uuid, attempt_until timestamptz, ends_at timestamptz, slot_at timestamptz
      );
      create table public.clinic_visit_completions (
        event_key text primary key, account_id uuid, location_id uuid, appointment_at timestamptz, completed_at timestamptz
      );
      create table public.clinic_messenger_turns (conversation_key text, received_at timestamptz);
      create view public.clinic_followup_states as
        select distinct on (event_key) event_key, account_id, location_id,
          case when action in ('rescheduled','restored') then 'booked' else action end as action,
          actor_user_id, created_at, appointment_at, action as recorded_action,
          null::timestamptz as previous_appointment_at
        from public.clinic_followup_actions order by event_key, created_at desc, id desc;
     `);
    for (const path of ["sql/clinic-native-calendar.sql", "sql/clinic-shared-calendar.sql", "supabase/migrations/20261205133000_clinic_workspace_calendar.sql",
      "supabase/migrations/20261205145000_allow_agreed_inquiry_bookings.sql",
      "supabase/migrations/20261205174000_messenger_visit_responses.sql",
      "supabase/migrations/20261205181000_clinic_messenger_delivery.sql",
      "supabase/migrations/20261205190000_messenger_patient_reschedule.sql",
      "supabase/migrations/20261206044240_harborlight_visit_followup.sql",
      "supabase/migrations/20261206053211_messenger_patient_checkin.sql",
      "supabase/migrations/20261206063345_save_manual_booking_in_eden_calendar.sql",
      "supabase/migrations/20261208090000_messenger_same_day_reminder.sql",
      "supabase/migrations/20261208100000_messenger_reminder_opt_in.sql",
      "supabase/migrations/20261208141000_messenger_automatic_booking_beta.sql",
      "supabase/migrations/20261209130000_messenger_reminders_after_booking.sql"]) {
      await db.exec(readFileSync(resolve(__dirname, "..", path), "utf8"));
    }
    await db.exec(`
      alter table public.clinic_messenger_auto_booking_pilots add column if not exists self_reschedule boolean default false;
      alter table public.clinic_messenger_auto_booking_rules add column if not exists booking_windows jsonb;
    `);
    await db.exec(readFileSync(resolve(__dirname, "../supabase/migrations/20261218083000_messenger_conversational_reschedule.sql"), "utf8"));
    await db.exec(readFileSync(resolve(__dirname, "../supabase/migrations/20261220100000_messenger_booking_confirmation_retry.sql"), "utf8"));
    await db.exec(`create trigger clinic_followup_transition before insert on public.clinic_followup_actions
      for each row execute function public.guard_clinic_followup_transition();`);
    await db.query("insert into public.clinic_locations values ($1,$2,'Asia/Manila')", [location, account]);
    await db.query("insert into public.clinic_memberships values ($1,$2,'owner')", [account, owner]);
    await db.query(`insert into public.clinic_outcomes (event_key, account_id, location_id, kind, details)
      values ('request-a',$1,$2,'booking.requested','{"service":"Consultation"}'),
      ('request-b',$1,$2,'booking.requested','{"service":"Cleaning"}'),
      ('staff-inquiry',$1,$2,'inquiry.followup_needed','{"service":"Braces"}'),
      ('related-inquiry',$1,$2,'inquiry.followup_needed','{"service":"Braces","messengerRequestAction":"change_time"}')`, [account, location]);
    const authenticate = async user => {
      await db.exec("set role authenticated");
      await db.query("select set_config('request.jwt.claim.sub', $1, false)", [user]);
    };
    const save = (request, action, prior, localTime, duration) => db.query(
      "select public.save_clinic_calendar_appointment($1,$2,$3,$4,$5,$6,$7)",
      [account, location, request, action, prior, localTime, duration]
    );
    const view = async () => (await db.query("select * from public.read_clinic_workspace_calendar($1,$2,'2099-12-21')",
      [account, location])).rows;

    await authenticate(owner);
    await save("request-a", "booked", null, "2099-12-21 10:00", 30);
    await save("request-a", "booked", null, "2099-12-21 10:00", 30);
    const entries = await view();
    assert.equal(entries.length, 1);
    assert.equal(entries[0].starts_at.toISOString(), "2099-12-21T02:00:00.000Z");
    await assert.rejects(save("request-b", "booked", null, "2099-12-21 10:15", 30), { code: "23505" });
    await authenticate(outsider);
    await assert.rejects(view(), { code: "42501" });
    await assert.rejects(save("request-b", "booked", null, "2099-12-21 13:00", 30), { code: "42501" });

    const latestAction = async () => {
      await db.exec("reset role");
      const { rows } = await db.query("select created_at::text as created from public.clinic_followup_actions order by created_at desc limit 1");
      await authenticate(owner);
      return rows[0].created;
    };
    await save("request-a", "rescheduled", await latestAction(), "2099-12-21 11:00", 45);
    assert.equal((await view())[0].id, entries[0].id);
    await save("request-a", "cancelled", await latestAction(), null, null);
    assert.equal((await view()).length, 0);
    await assert.rejects(save("staff-inquiry", "booked", null, "2099-12-21 14:00", 60), { code: "22023" });
    const agree = event => db.query(
      "select public.save_clinic_calendar_appointment($1,$2,$3,'booked',null,'2099-12-21 14:00',60,true)",
      [account, location, event]);
    await assert.rejects(agree("related-inquiry"), { code: "22023" });
    await agree("staff-inquiry");
    assert.equal((await view())[0].service, "Braces");

    await db.exec("reset role");
    const key = "a".repeat(64);
    await db.query(`insert into public.clinic_outcomes (event_key, account_id, location_id, channel, kind, details)
      values ($3,$1,$2,'facebook_messenger','booking.requested',
        '{"service":"Cleaning","pageId":"123456","senderId":"654321"}')`, [account, location, key]);
    await authenticate(owner);
    await save(key, "booked", null, "2099-12-21 15:00", 30);
    const prior = await latestAction();
    const version = Date.parse(prior);
    await assert.rejects(db.query(
      "select public.record_messenger_visit_response($1,$2,'123456','654321',$3,$4,'attend')",
      [account, location, key.slice(0, 12), version]), { code: "42501" });
    await db.exec("reset role");
    const response = async (sender, type, score) => (await db.query(
      "select public.record_messenger_visit_response($1,$2,'123456',$3,$4,$5,$6,$7) as saved",
      [account, location, sender, key.slice(0, 12), version, type, score])).rows[0].saved;
    assert.equal(await response("654323", "attend", null), false);
    assert.equal(await response("654321", "rate", 5), false);
    assert.equal(await response("654321", "attend", null), true);
    assert.equal(await response("654321", "attend", null), true);
    assert.equal((await db.query("select count(*)::int as count from public.clinic_visit_completions")).rows[0].count, 0);

    await authenticate(owner);
    const attendance = async () => (await db.query(
      "select count(*)::int as count from public.read_clinic_calendar_attendance($1,$2,'2099-12-21') where plans_to_attend",
      [account, location])).rows[0].count;
    assert.equal(await attendance(), 1);
    await save(key, "rescheduled", prior, "2099-12-21 16:00", 30);
    assert.equal(await attendance(), 0);
    await db.exec("reset role");
    assert.equal(await response("654321", "attend", null), false);
    const thread = outcomeKey("clinic_messenger_thread", account, location, "123456", "654321");
    const due = async () => (await db.query(
      "select kind from public.clinic_messenger_due_deliveries($1, now() - interval '2 days', $2)",
      [location, key])).rows.map(row => row.kind);
    const claim = async () => (await db.query(
      "select * from public.claim_clinic_messenger_delivery($1, now() - interval '2 days')",
      [location])).rows.length;
    const setRelativeTime = async (hoursAhead, minutesSinceBooking) => {
      await db.query(`with action as (
        update public.clinic_followup_actions set appointment_at = now() + $2 * interval '1 hour',
          created_at = now() - $3 * interval '1 minute' where event_key = $1 and action = 'rescheduled'
        returning appointment_at
      )
      update public.clinic_native_calendar_entries set starts_at = action.appointment_at,
        ends_at = action.appointment_at + interval '30 minutes' from action where source_event_key = $1`,
      [key, hoursAhead, minutesSinceBooking]);
    };
    await db.query("update public.clinic_followup_actions set created_at = now() - interval '2 days' where event_key = $1 and action = 'booked'", [key]);
    await setRelativeTime(32, 1);
    assert.deepEqual(await due(), []);
    await db.query("insert into public.clinic_messenger_turns values ($1, now() - interval '2 minutes')", [thread]);
    assert.deepEqual(await due(), ["confirmation"]);
    assert.equal(await claim(), 1);
    assert.equal(await claim(), 0);
    await setRelativeTime(47, 25 * 60);
    assert.deepEqual(await due(), ["reminder"]);
    assert.equal(await claim(), 1);
    await setRelativeTime(1, 25 * 60);
    assert.deepEqual(await due(), ["reminder_2h"]);
    assert.equal(await claim(), 0);
    const claimSameDay = () => db.query(
      "select * from public.claim_clinic_messenger_delivery($1, now() - interval '2 days', true, true, true)", [location]);
    assert.equal((await claimSameDay()).rows.length, 1);
    assert.equal((await claimSameDay()).rows.length, 0);
    await db.query("update public.clinic_native_calendar_entries set cancelled = true where source_event_key = $1", [key]);
    assert.deepEqual(await due(), []);
    await db.query("update public.clinic_native_calendar_entries set cancelled = false where source_event_key = $1", [key]);
    await db.exec("update public.clinic_messenger_turns set received_at = now() - interval '25 hours'");
    assert.deepEqual(await due(), []);
    const optIn = async sender => (await db.query(
      "select public.set_clinic_appointment_reminder($1,$2,'123456',$3,$4,'email','alex@example.test',now()) as saved",
      [account, location, sender, key])).rows[0].saved;
    assert.equal(await optIn("654322"), false);
    assert.deepEqual(await due(), []);
    assert.equal(await optIn("654321"), true);
    assert.deepEqual(await due(), ["email_reminder_2h"]);
    assert.equal((await claimSameDay()).rows.length, 0);
    const claimContact = (channels) => db.query(
      "select * from public.claim_clinic_messenger_delivery($1, now() - interval '2 days', true, true, true, $2::text[])",
      [location, channels]);
    assert.equal((await claimContact(["sms"])).rows.length, 0);
    assert.equal((await claimContact(["email"])).rows.length, 1);
    assert.equal((await claimContact(["email"])).rows.length, 0);
    await db.query("select public.stop_clinic_appointment_reminders($1,$2,'123456','654322')", [account, location]);
    assert.deepEqual(await due(), ["email_reminder_2h"]);
    await db.query("select public.stop_clinic_appointment_reminders($1,$2,'123456','654321')", [account, location]);
    assert.deepEqual(await due(), []);
    const moveKey = "b".repeat(64);
    await db.query(`insert into public.clinic_outcomes (event_key, account_id, location_id, channel, kind, details)
      values ($3,$1,$2,'facebook_messenger','booking.requested',
        '{"service":"Cleaning","pageId":"123456","senderId":"654322"}')`, [account, location, moveKey]);
    const localSlot = (await db.query(`select ((now() at time zone 'Asia/Manila')::date + 3 + time '15:00')::text as slot`)).rows[0].slot;
    await authenticate(owner);
    await save(moveKey, "booked", null, localSlot, 30);
    const call = async (sender, reference, version, event, slot) => (await db.query(
      "select public.messenger_patient_reschedule($1,$2,'123456',$3,$4,$5,'Cleaning',$6,$7,false) as result",
      [account, location, sender, reference, version, event, slot])).rows[0].result;
    await assert.rejects(call("654322", null, null, null, null), {code:"42501"});
    await db.exec("reset role");
    const appointmentRow = async () => (await db.query(
      "select id, starts_at from public.clinic_native_calendar_entries where source_event_key=$1", [moveKey])).rows[0];
    const original = await appointmentRow();
    assert.equal((await call("654322", null, null, null, null)).status, "unavailable");
    await db.query(`insert into public.clinic_patient_reschedule_rules (location_id,service,weekdays,opens_at,closes_at)
      values($1,'cleaning',array[0,1,2,3,4,5,6],'10:00','19:00')`, [location]);
    assert.equal((await call("654323", null, null, null, null)).status, "unavailable");
    const offers = await call("654322", null, null, null, null);
    assert.equal(offers.status, "options");
    assert.equal(offers.slots.length, 4);
    assert.equal(offers.more_days, true);
    assert.ok(offers.slots.every(slot => new Date(slot).toISOString().slice(0, 10) === localSlot.slice(0, 10)));
    const moreDays = (await db.query(`select public.messenger_patient_reschedule(
      $1,$2,'123456','654322',$3,$4,null,null,null,true) as result`,
      [account, location, offers.reference, offers.version])).rows[0].result;
    assert.equal(moreDays.status, "options");
    assert.ok(moreDays.slots.every(slot => new Date(slot).toISOString().slice(0, 10) !== localSlot.slice(0, 10)));
    assert.deepEqual(await appointmentRow(), original);
    const laterTimes = (await db.query(`select public.messenger_patient_reschedule(
      $1,$2,'123456','654322',null,null,'Cleaning',null,null,false,$3) as result`,
      [account, location, -1])).rows[0].result;
    assert.equal(laterTimes.status, "options");
    assert.ok(laterTimes.slots.every(slot => Date.parse(slot) > original.starts_at.getTime() &&
      slot.slice(0, 10) === localSlot.slice(0, 10)));
    await db.query(`update public.clinic_patient_reschedule_rules set closes_at='15:30' where location_id=$1`, [location]);
    const noLater = (await db.query(`select public.messenger_patient_reschedule(
      $1,$2,'123456','654322',null,null,'Cleaning',null,null,false,-1) as result`, [account, location])).rows[0].result;
    assert.equal(noLater.status, "no_later_slots");
    await db.query(`update public.clinic_patient_reschedule_rules set closes_at='19:00' where location_id=$1`, [location]);

    for (const [eventKey, relatedRequestKey, requestAction] of [
      ["old-time-change", moveKey, "change_time"], ["unrelated-time-change", "another-booking", "change_time"],
      ["cancel-request", moveKey, "cancel"]
    ]) {
      await db.query(`insert into public.clinic_outcomes (event_key, account_id, location_id, channel, kind, details)
        values ($3,$1,$2,'facebook_messenger','inquiry.followup_needed',$4)`,
        [account, location, eventKey, JSON.stringify({relatedRequestKey, messengerRequestAction: requestAction})]);
    }
    const requestState = async eventKey => (await db.query(
      "select action from public.clinic_followup_states where event_key=$1", [eventKey])).rows[0]?.action;
    const [contested] = offers.slots;
    const [next] = moreDays.slots;
    await db.query(`insert into public.clinic_native_calendar_entries (location_id,id,kind,title,starts_at,ends_at)
      values($1,gen_random_uuid(),'block','Staff block',$2::timestamptz,$2::timestamptz+interval '30 minutes')`, [location, contested]);
    const attest = "c".repeat(64);
    assert.equal((await call("654322", offers.reference, offers.version, attest, contested)).status, "taken");
    assert.deepEqual(await appointmentRow(), original);
    assert.equal(await requestState("old-time-change"), undefined);
    const moved = await call("654322", offers.reference, offers.version, attest, next);
    assert.equal(await requestState("old-time-change"), "handled");
    assert.equal(await requestState("unrelated-time-change"), undefined);
    assert.equal(await requestState("cancel-request"), undefined);
    await db.query(`insert into public.clinic_outcomes (event_key, account_id, location_id, channel, kind, details)
      values ('new-time-change',$1,$2,'facebook_messenger','inquiry.followup_needed',$3)`,
      [account, location, JSON.stringify({relatedRequestKey: moveKey, messengerRequestAction:"change_time"})]);
    assert.equal(await requestState("new-time-change"), undefined);
    assert.equal(moved.status, "moved");
    assert.notEqual(moved.version, offers.version);
    assert.equal((await db.query("select previous_appointment_at from public.clinic_followup_states where event_key=$1",
      [moveKey])).rows[0].previous_appointment_at.getTime(), original.starts_at.getTime());
    assert.equal((await appointmentRow()).id, original.id);
    assert.equal((await appointmentRow()).starts_at.getTime(), Date.parse(next));
    assert.equal((await call("654322", offers.reference, offers.version, attest, next)).version, moved.version);
    assert.equal((await call("654322", offers.reference, offers.version, "d".repeat(64), next)).status, "changed");
    const {rows: audit} = await db.query(
      "select action, actor_user_id, patient_messenger_event_key from public.clinic_followup_actions where event_key=$1 order by created_at desc limit 1",
      [moveKey]);
    assert.deepEqual(audit, [{action: "rescheduled", actor_user_id: null, patient_messenger_event_key: attest}]);
    await db.query("update public.clinic_patient_reschedule_rules set cutoff_minutes=10080 where location_id=$1", [location]);
    assert.equal((await call("654322", null, null, null, null)).status, "cutoff");
    // Model a completed historical visit without waiting for the live clock.
    const retro = await db.query(`update public.clinic_followup_actions
      set appointment_at = now() - interval '4 hours'
      where event_key = $1 and action = 'rescheduled'
      returning floor(extract(epoch from created_at) * 1000)::bigint as version, appointment_at`, [key]);
    const rating = async score => (await db.query(
      "select public.record_messenger_visit_response($1,$2,'123456','654321',$3,$4,'rate',$5) as saved",
      [account, location, key.slice(0, 12), retro.rows[0].version, score])).rows[0].saved;
    assert.equal(await rating(4), false);
    await db.query(`update public.clinic_native_calendar_entries set starts_at=$2, ends_at=$2::timestamptz+interval '30 minutes'
      where source_event_key=$1`, [key, retro.rows[0].appointment_at]);
    await db.query("update public.clinic_messenger_turns set received_at=now() - interval '5 hours'");
    await db.query(`insert into public.clinic_visit_completions
      values ($1, $2, $3, $4, now() - interval '119 minutes')`, [key, account, location, retro.rows[0].appointment_at]);
    const feedbackDue = async () => (await db.query(`select kind from public.clinic_messenger_due_deliveries(
      $1, now() - interval '7 days', $2) where kind = 'feedback'`, [location, key])).rowCount;
    assert.equal(await feedbackDue(), 0);
    await db.query("update public.clinic_visit_completions set completed_at=now() - interval '2 hours'");
    assert.equal(await feedbackDue(), 1);
    await db.query("update public.clinic_messenger_turns set received_at=now() - interval '25 hours'");
    assert.equal(await feedbackDue(), 0);
    await db.query("update public.clinic_messenger_turns set received_at=now() - interval '5 hours'");
    const claimFeedback = async clause => (await db.query(`select job->>'kind' as kind
      from public.claim_clinic_messenger_delivery($1, now() - interval '7 days'${clause}) job`,
      [location])).rows.map(row => row.kind);
    assert.deepEqual(await claimFeedback(''), []);
    assert.deepEqual(await claimFeedback(', true'), ["feedback"]);
    assert.deepEqual(await claimFeedback(', true'), []);
    assert.equal(await rating(4), true);
    assert.equal(await feedbackDue(), 0);
    assert.equal(await rating(1), true);
    assert.equal((await db.query("select details->'privateVisitFeedback'->>'score' as score from public.clinic_outcomes where event_key=$1",
      [key])).rows[0].score, "4");

    const checkinThread = outcomeKey("clinic_messenger_thread", account, location, "123456", "654322");
    await db.query("insert into public.clinic_messenger_turns values ($1, now() - interval '5 hours')", [checkinThread]);
    const setCheckinTime = async minutesAgo => (await db.query(`with latest as (
      update public.clinic_followup_actions set appointment_at=now() - ($2+30) * interval '1 minute'
      where event_key=$1 and action='rescheduled' returning appointment_at, created_at
    ) update public.clinic_native_calendar_entries c
      set starts_at=latest.appointment_at, ends_at=latest.appointment_at + interval '30 minutes'
      from latest where source_event_key=$1
      returning floor(extract(epoch from latest.created_at) * 1000)::bigint as version`, [moveKey, minutesAgo])).rows[0].version;
    await setCheckinTime(119);
    assert.deepEqual(await claimFeedback(', true, true'), []);
    const createManual = async (submission, localTime) => (await db.query(
      "select public.create_manual_clinic_booking($1,$2,$3,'Calendar test patient','Consultation',$4) as key",
      [account,location,submission,localTime])).rows[0].key;
    const submission = "10000000-0000-4000-8000-000000000001";
    const overlap = "10000000-0000-4000-8000-000000000002";
    await authenticate(outsider);
    await assert.rejects(createManual(submission,"2099-12-28 11:00"),{code:"42501"});
    await authenticate(owner);
    const manualKey = await createManual(submission,"2099-12-28 11:00");
    assert.equal(await createManual(submission,"2099-12-28 11:00"),manualKey);
    await assert.rejects(createManual(submission,"2099-12-28 12:00"),{code:"22023"});
    await assert.rejects(createManual(overlap,"2099-12-28 11:15"),{code:"23505"});
    await db.exec("reset role");
    const manual = await db.query(`select e.channel, f.action,
      extract(epoch from c.ends_at - c.starts_at)::integer as duration
      from public.clinic_outcomes e join public.clinic_followup_states f on f.event_key=e.event_key
      join public.clinic_native_calendar_entries c on c.source_event_key=e.event_key
      where e.event_key=$1`,[manualKey]);
    assert.deepEqual(manual.rows,[{channel:"staff_booking",action:"booked",duration:1800}]);
    assert.equal((await db.query("select * from public.clinic_outcomes where summary='Staff booking'")).rowCount,1);
    const checkinVersion = await setCheckinTime(120);
    const checkinReply = async (sender, action, score = null, version = checkinVersion) => (await db.query(
      "select public.record_messenger_visit_response($1,$2,'123456',$3,$4,$5,$6,$7) as saved",
      [account, location, sender, moveKey.slice(0, 12), version, action, score])).rows[0].saved;
    assert.equal(await checkinReply("654322", "visited"), false);
    assert.deepEqual(await claimFeedback(', true'), []);
    assert.deepEqual(await claimFeedback(', true, true'), ["checkin"]);
    assert.deepEqual(await claimFeedback(', true, true'), []);
    assert.equal(await checkinReply("654321", "visited"), false);
    assert.equal(await checkinReply("654322", "visited", null, Number(checkinVersion) - 1), false);
    assert.equal(await checkinReply("654322", "rate", 4), false);
    assert.equal(await checkinReply("654322", "visited"), true);
    assert.equal(await checkinReply("654322", "visited"), true);
    assert.equal(await checkinReply("654322", "missed"), false);
    assert.equal(await checkinReply("654322", "rate", 4), true);
    assert.equal((await db.query("select * from public.clinic_visit_completions where event_key=$1", [moveKey])).rowCount, 0);
    await db.query(`insert into public.clinic_visit_completions
      select event_key,account_id,location_id,appointment_at,now()-interval '2 hours'
      from public.clinic_followup_states where event_key=$1`, [moveKey]);
    assert.deepEqual(await claimFeedback(', true, true'), []);

    await db.query("insert into public.clinic_messenger_auto_booking_pilots values ($1)", [location]);
    const settings = async (service, enabled) => (await db.query(
      "select public.workspace_messenger_auto_booking($1,$2,$3,array[0,1,2,3,4,5,6]::smallint[],'10:00','19:00',30,30) as value",
      [location,service,enabled])).rows[0].value;
    await authenticate(outsider);
    await assert.rejects(settings("Cleaning", true), { code: "42501" });
    await authenticate(owner);
    await assert.rejects(settings("Cleaning", true), { code: "22023" });
    await db.query("select public.workspace_messenger_auto_booking($1,p_select_eden => true)", [location]);
    assert.equal((await settings("Standard Cleaning", true)).rules[0].service, "cleaning");
    assert.deepEqual((await settings("Consultation", true)).rules.map(rule=>rule.service), ["cleaning","consultation"]);
    assert.deepEqual((await settings("Consultation", false)).rules.map(rule=>rule.service), ["cleaning"]);

    const reserve = async (label, service, primary, backup = null, betaAccount = account, senderId = "654322") => (await db.query(
      "select public.reserve_messenger_auto_booking($1,$2,$3,$4,$5,$6,$7) as value",
      [betaAccount,location,outcomeKey("beta-case",label),outcomeKey("beta-turn",label),
        { service, patientName:"Test Patient", pageId:"123456", senderId },
        primary,backup])).rows[0].value;
    await assert.rejects(reserve("forbidden","Cleaning","2099-12-28 11:00"), { code:"42501" });
    await db.exec("reset role");
    assert.equal((await reserve("not opted","Consultation","2099-12-28 11:00")).status, "disabled");
    assert.equal((await reserve("different service","Extended cleaning","2099-12-28 11:00")).status, "disabled");
    assert.equal((await reserve("after hours","Cleaning","2099-12-28 19:00")).status, "unavailable");
    assert.equal((await reserve("both taken","Cleaning","2099-12-28 11:00","2099-12-28 11:15")).status, "unavailable");
    await assert.rejects(reserve("wrong account","Cleaning","2099-12-28 11:00",null,outsider), { code:"22023" });
    const primary = await reserve("first choice","Cleaning","2099-12-28 13:00","2099-12-28 15:00");
    assert.equal(primary.status, "booked");
    assert.equal(new Date(primary.starts_at).toISOString(), "2099-12-28T05:00:00.000Z");
    const backup = await reserve("backup choice","teeth cleaning","2099-12-28 11:00","2099-12-28 15:00");
    assert.equal(backup.status, "booked");
    assert.equal(new Date(backup.starts_at).toISOString(), "2099-12-28T07:00:00.000Z");
    assert.deepEqual(await reserve("backup choice","teeth cleaning","2099-12-28 11:00","2099-12-28 15:00"),backup);
    const finishConfirmation = (label, turnLabel, sent) => db.query(
      "select public.finish_messenger_auto_booking_confirmation($1,$2,$3,$4,$5)",
      [account,location,outcomeKey("beta-case",label),outcomeKey("beta-turn",turnLabel),sent]);
    const deliveryState = async label => (await db.query(
      "select state from public.clinic_messenger_deliveries where event_key=$1 and kind='confirmation'",
      [outcomeKey("beta-case",label)])).rows[0].state;
    await finishConfirmation("backup choice", "wrong turn", true);
    assert.equal(await deliveryState("backup choice"), "skipped");
    await finishConfirmation("backup choice", "backup choice", false);
    assert.equal(await deliveryState("backup choice"), "needs_review");
    await finishConfirmation("backup choice", "backup choice", true);
    await finishConfirmation("backup choice", "backup choice", false);
    assert.equal(await deliveryState("backup choice"), "sent");
    const rejectConfirmation = turnLabel => db.query(
      "select public.finish_messenger_auto_booking_confirmation($1,$2,$3,$4,false,true)",
      [account, location, outcomeKey("beta-case", "first choice"), outcomeKey("beta-turn", turnLabel)]);
    await rejectConfirmation("backup choice");
    assert.equal(await deliveryState("first choice"), "skipped");
    await rejectConfirmation("first choice");
    assert.equal(await deliveryState("first choice"), "rejected");
    await finishConfirmation("first choice", "first choice", false);
    assert.equal(await deliveryState("first choice"), "rejected");
    const { rows: beta } = await db.query(`select e.channel, f.action,
        c.starts_at, c.source_event_key
      from public.clinic_outcomes e join public.clinic_followup_states f on f.event_key=e.event_key
        join public.clinic_native_calendar_entries c on c.source_event_key=e.event_key
      where e.details ? 'automaticBookingTurn' order by c.starts_at`);
    assert.deepEqual(beta.map(row=>[row.channel,row.action,row.starts_at.toISOString(),row.source_event_key]), [
      ["facebook_messenger","booked","2099-12-28T05:00:00.000Z",outcomeKey("beta-case","first choice")],
      ["facebook_messenger","booked","2099-12-28T07:00:00.000Z",outcomeKey("beta-case","backup choice")]
    ]);
    const sharedTime = "2099-12-28 16:00";
    const contenders = [["first contender", "654322"], ["second contender", "654323"]];
    const results = await Promise.all(contenders.map(([label, senderId]) =>
      reserve(label, "Cleaning", sharedTime, null, account, senderId)));
    assert.deepEqual(results.map(({ status }) => status).sort(), ["booked", "unavailable"]);
    const winner = results.findIndex(({ status }) => status === "booked");
    const [label, senderId] = contenders[winner];
    assert.deepEqual(await reserve(label, "Cleaning", sharedTime, null, account, senderId), results[winner]);
    const winnerKey = outcomeKey("beta-case", label);
    const collisionKeys = contenders.map(([candidate]) => outcomeKey("beta-case", candidate));
    const { rows: collisionOutcomes } = await db.query("select event_key from public.clinic_outcomes where event_key = any($1)", [collisionKeys]);
    const { rows: collisionCalendar } = await db.query("select source_event_key from public.clinic_native_calendar_entries where source_event_key = any($1)", [collisionKeys]);
    assert.deepEqual(collisionOutcomes, [{ event_key: winnerKey }]);
    assert.deepEqual(collisionCalendar, [{ source_event_key: winnerKey }]);
    await db.query(`insert into public.clinic_outcomes (event_key,account_id,location_id,channel,kind,details)
      values ('staff-slot-retry',$1,$2,'facebook_messenger','booking.requested','{"service":"Cleaning"}')`, [account, location]);
    await authenticate(owner);
    await assert.rejects(save("staff-slot-retry", "booked", null, sharedTime, 30), { code: "23505" });
    await db.exec("reset role");
    assert.equal((await db.query("select event_key from public.clinic_followup_states where event_key = 'staff-slot-retry'")).rowCount, 0);
    await authenticate(owner);
    await save("staff-slot-retry", "booked", null, "2099-12-28 17:00", 30);
    await db.exec("reset role");
    const { rows: staffBooking } = await db.query("select action, appointment_at from public.clinic_followup_states where event_key = 'staff-slot-retry'");
    assert.deepEqual(staffBooking.map(row => [row.action, row.appointment_at.toISOString()]), [["booked", "2099-12-28T09:00:00.000Z"]]);

    // Exercise both arrival orders on the same calendar. PGlite queues calls on one connection.
    for (const [staffFirst, hour] of [[true, 11], [false, 13]]) {
      const staffKey = "staff-vs-messenger-" + hour;
      const automaticLabel = "auto-vs-staff-" + hour;
      const automaticKey = outcomeKey("beta-case", automaticLabel);
      const localTime = `2099-12-29 ${hour}:00`;
      await db.query(`insert into public.clinic_outcomes (event_key,account_id,location_id,channel,kind,details)
        values ($1,$2,$3,'facebook_messenger','booking.requested','{"service":"Cleaning","patientName":"Shared visit"}')`,
      [staffKey, account, location]);
      const staff = () => save(staffKey, "booked", null, localTime, 30);
      const automatic = () => reserve(automaticLabel, "Cleaning", localTime);
      const [first, second] = await Promise.allSettled(staffFirst ? [staff(), automatic()] : [automatic(), staff()]);
      assert.equal(first.status, "fulfilled");
      if (staffFirst) {
        assert.equal(second.status, "fulfilled");
        assert.equal(second.value.status, "unavailable");
      } else {
        assert.equal(first.value.status, "booked");
        assert.equal(second.status, "rejected");
        assert.equal(second.reason.code, "23505");
      }
      const delayedApproval = await automatic();
      assert.equal(delayedApproval.status, staffFirst ? "unavailable" : "booked");
      const { rows } = await db.query(`select c.source_event_key, c.starts_at, s.action
        from public.clinic_native_calendar_entries c
        join public.clinic_followup_states s on s.event_key = c.source_event_key
        where c.source_event_key = any($1) and not c.cancelled`, [[staffKey, automaticKey]]);
      assert.deepEqual(rows.map(row => [row.source_event_key, row.starts_at.toISOString(), row.action]), [
        [staffFirst ? staffKey : automaticKey, `2099-12-29T0${hour - 8}:00:00.000Z`, "booked"]
      ]);
    }
  } finally {
    await db.close();
  }
});
