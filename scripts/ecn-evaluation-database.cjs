// Test-only, ephemeral PostgreSQL. Schema bootstrap mirrors test/clinic-workspace-calendar-sql.test.js.
const {readFileSync} = require("node:fs");
const {resolve} = require("node:path");
const {randomUUID, createHash} = require("node:crypto");
async function createEvaluationDatabase({accountId,locationId,mode,durationMinutes=60,service="Skin consultation",timezone="Asia/Manila",opens="10:00",closes="18:00"}) {
  const {PGlite} = require("@electric-sql/pglite");
  const {btree_gist} = require("@electric-sql/pglite/contrib/btree_gist");
  const db = new PGlite({extensions:{btree_gist}});
  const owner = randomUUID(), migrations = [];
  const loadMigration = async path => {
    const bytes = readFileSync(resolve(__dirname,"..",path));
    await db.exec(bytes.toString("utf8"));
    migrations.push({path,sha256:createHash("sha256").update(bytes).digest("hex")});
  };
  try {
    await db.exec(`
      create role anon; create role authenticated; create role service_role bypassrls;
      create schema auth;
      create function auth.uid() returns uuid language sql stable
        as 'select nullif(current_setting(''request.jwt.claim.sub'', true), '''')::uuid';
      create schema extensions;
      create table public.clinic_locations (id uuid primary key, account_id uuid not null, timezone text not null, alert_email text);
      create table public.clinic_memberships (account_id uuid not null, user_id uuid not null, role text);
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
      create table public.clinic_messenger_turns (event_key text primary key, conversation_key text, received_at timestamptz, updated_at timestamptz default now(), state text default 'prepared', draft jsonb, case_key text);
      create view public.clinic_followup_states as
        select distinct on (event_key) event_key, account_id, location_id,
          case when action in ('rescheduled','restored') then 'booked' else action end as action,
          actor_user_id, created_at, appointment_at, action as recorded_action,
          null::timestamptz as previous_appointment_at
        from public.clinic_followup_actions order by event_key, created_at desc, id desc;
     `);
    await loadMigration("sql/clinic-outcomes.sql");
    await db.exec("alter table public.clinic_outcomes add column account_id uuid, add column location_id uuid");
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
      await loadMigration(path);
    }
    await db.exec(`
      alter table public.clinic_messenger_auto_booking_pilots add column if not exists self_reschedule boolean default false;
      alter table public.clinic_messenger_auto_booking_rules add column if not exists booking_windows jsonb;
    `);
    await loadMigration("supabase/migrations/20261218083000_messenger_conversational_reschedule.sql");
    await loadMigration("supabase/migrations/20261220100000_messenger_booking_confirmation_retry.sql");
    await loadMigration("supabase/migrations/20261222193000_urgent_handoff_recovery.sql");
    await loadMigration("supabase/migrations/20261222200000_urgent_operator_escalation.sql");
    await db.exec("grant select,insert,update on public.clinic_messenger_turns to service_role; grant select on public.clinic_locations to service_role");
    await db.exec(`create trigger clinic_followup_transition before insert on public.clinic_followup_actions
      for each row execute function public.guard_clinic_followup_transition();`);

    // Isolated-only snapshot of staging's existing amendment RPC (2026-12-22).
    // This is not a remote migration. Preserve its tenant, event and staff-action guards.
    const amendmentSql = `
      create or replace function public.amend_untouched_messenger_request(target_account uuid, target_location uuid, target_page text, target_sender text, target_event text, change_event text, change_kind text, new_service text, new_time text)
      returns boolean language plpgsql set search_path to '' as $function$
      declare outcome public.clinic_outcomes%rowtype; amendments jsonb;
      begin
        if change_kind is null or change_kind not in ('change_time','change_service','add_backup')
          or target_event is null or change_event is null or target_event !~ '^[a-f0-9]{64}$' or change_event !~ '^[a-f0-9]{64}$'
          or (change_kind in ('change_time','add_backup') and coalesce(length(btrim(new_time)),0) not between 1 and 160)
          or (change_kind='change_service' and coalesce(length(btrim(new_service)),0) not between 1 and 100) then return false; end if;
        perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(target_event,0));
        select * into outcome from public.clinic_outcomes
        where event_key=target_event and account_id=target_account and location_id=target_location
          and channel='facebook_messenger' and kind in ('booking.requested','inquiry.followup_needed')
          and details->>'pageId'=target_page and details->>'senderId'=target_sender
          and coalesce(details->>'demo','false')<>'true' and not (details ? 'messengerRequestAction')
          and (change_kind<>'add_backup' or (kind='booking.requested' and status='AWAITING_CLINIC'
            and nullif(details->>'requestedTime','') is not null and details->>'requestedTime'<>btrim(new_time)))
          and (kind='booking.requested' or nullif(details->>'requestedTime','') is not null) for update;
        if not found then return false; end if;
        amendments:=coalesce(outcome.details->'messengerAmendments','[]'::jsonb);
        if amendments @> jsonb_build_array(jsonb_build_object('eventKey',change_event)) then return true; end if;
        if exists(select 1 from public.clinic_followup_actions where event_key=target_event and account_id=target_account and location_id=target_location)
          then return false; end if;
        update public.clinic_outcomes set details=outcome.details ||
          case change_kind when 'change_time' then jsonb_build_object('requestedTime',btrim(new_time))
            when 'add_backup' then jsonb_build_object('backupRequestedTime',btrim(new_time))
            else jsonb_build_object('service',btrim(new_service)) end ||
          jsonb_build_object('messengerAmendments',amendments || jsonb_build_array(jsonb_build_object(
            'eventKey',change_event,'action',change_kind,'priorService',outcome.details->>'service',
            'priorRequestedTime',outcome.details->>'requestedTime','at',pg_catalog.clock_timestamp())))
        where event_key=target_event and account_id=target_account and location_id=target_location;
        return true;
      end; $function$;
      revoke all on function public.amend_untouched_messenger_request(uuid,uuid,text,text,text,text,text,text,text) from public,anon,authenticated;
      grant execute on function public.amend_untouched_messenger_request(uuid,uuid,text,text,text,text,text,text,text) to service_role;
      grant select on public.clinic_followup_actions to service_role;
    `;
    await db.exec(amendmentSql);
    migrations.push({path:"isolated-only staging amendment RPC snapshot",sha256:createHash("sha256").update(amendmentSql).digest("hex")});
    await db.query("insert into public.clinic_locations values ($1,$2,$3,'clinic@example.test')",[locationId,accountId,timezone]);
    await db.query("insert into public.clinic_memberships values ($1,$2,'owner')",[accountId,owner]);
    async function as(role, fn) {
      await db.exec("set role " + role);
      try {
        if(role==="authenticated") await db.query("select set_config('request.jwt.claim.sub',$1,false)",[owner]);
        return await fn();
      } finally { await db.exec("reset role"); }
    }
    if (mode==="auto") {
      await db.query("insert into public.clinic_messenger_auto_booking_pilots values ($1)",[locationId]);
      await as("authenticated",async()=>{
        await db.query("select public.workspace_messenger_auto_booking($1,p_select_eden=>true)",[locationId]);
        await db.query("select public.workspace_messenger_auto_booking($1,$3,true,array[0,1,2,3,4,5,6]::smallint[],$4,$5,$2,0)",[locationId,durationMinutes,service,opens,closes]);
      });
    }
    // Test-only committed-row audit: same transaction as the underlying change.
    await db.exec(`
      create table public.ecn_eval_audit(seq bigint generated always as identity primary key,
        table_name text, operation text, observed_at timestamptz default clock_timestamp(), before_row jsonb, after_row jsonb);
      create function public.ecn_eval_audit_row() returns trigger language plpgsql security definer set search_path='' as $$
      begin
        insert into public.ecn_eval_audit(table_name,operation,before_row,after_row)
          values (TG_TABLE_NAME,TG_OP,case when TG_OP='INSERT' then null else to_jsonb(OLD) end,
            case when TG_OP='DELETE' then null else to_jsonb(NEW) end);
        return null;
      end $$;
    `);
    for(const table of ["clinic_native_calendar_entries","clinic_outcomes","clinic_followup_actions","clinic_messenger_deliveries"]) {
      await db.exec("create trigger ecn_eval_audit after insert or update or delete on public."+table+
        " for each row execute function public.ecn_eval_audit_row()");
    }
    const rows = async sql => (await db.query(sql)).rows;
    const snapshot = async () => ({
      databaseClock:(await rows("select clock_timestamp() as now"))[0].now,
      calendar:await rows("select * from public.clinic_native_calendar_entries order by id"),
      automaticBookingRules:await rows("select location_id,service,weekday_hours,opens_at,closes_at,duration_minutes,minimum_notice_minutes from public.clinic_messenger_auto_booking_rules order by location_id,service"),
      outcomes:await rows("select * from public.clinic_outcomes order by event_key"),
      staffActions:await rows("select * from public.clinic_followup_actions order by created_at,id"),
      effectiveStaffStates:await rows("select * from public.clinic_followup_states order by event_key"),
      deliveries:await rows("select * from public.clinic_messenger_deliveries order by event_key,revision,kind"),
      urgentTurns:await rows("select * from public.clinic_messenger_turns where draft ? 'urgentRecovery' order by event_key"),
      history:await rows("select seq::text as seq,table_name,operation,observed_at,before_row,after_row from public.ecn_eval_audit order by seq")
    });
    // Narrow PostgREST emulator: real ledger request payloads, real SQL storage,
    // no remote database credentials or network access.
    const ledgerFetch = async (url, options) => {
      const target = new URL(url), body = JSON.parse(options.body || "{}");
      if (target.origin !== "https://ecn-db.example.test") throw Error("Unexpected database endpoint");
      const method = options.method;
      if (target.pathname === "/rest/v1/clinic_messenger_auto_booking_rules" && (!method || method === "GET")) {
        const service = target.searchParams.get("service");
        if (target.searchParams.get("location_id") !== "eq."+locationId || !service?.startsWith("eq.") ||
            target.searchParams.get("select") !== "duration_minutes" || target.searchParams.get("limit") !== "1")
          throw Error("Unexpected duration lookup scope");
        return Response.json((await as("service_role",()=>db.query(
          "select duration_minutes from public.clinic_messenger_auto_booking_rules where location_id=$1 and service=$2 limit 1",
          [locationId,service.slice(3)]))).rows);
      }
      if (target.pathname === "/rest/v1/clinic_outcomes" && method === "POST" && target.searchParams.get("on_conflict")==="event_key") {
        const result=await as("service_role",()=>db.query(`insert into public.clinic_outcomes
          (event_key,account_id,location_id,clinic_id,kind,channel,status,summary,details,notify_to,notification_state)
          values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) on conflict(event_key) do nothing returning *`,
          [body.event_key,body.account_id,body.location_id,body.clinic_id,body.kind,body.channel,body.status,body.summary,body.details,body.notify_to,body.notification_state]));
        return Response.json(result.rows);
      }
      if (target.pathname === "/rest/v1/rpc/amend_untouched_messenger_request" && method === "POST")
        return Response.json((await as("service_role",()=>db.query(
          "select public.amend_untouched_messenger_request($1,$2,$3,$4,$5,$6,$7,$8,$9) as result",
          [body.target_account,body.target_location,body.target_page,body.target_sender,body.target_event,body.change_event,body.change_kind,body.new_service,body.new_time]))).rows[0].result);
      if(target.pathname==="/rest/v1/rpc/claim_urgent_ops_escalations" && method==="POST")
        return Response.json((await as("service_role",()=>db.query("select * from public.claim_urgent_ops_escalations($1)",[body.batch_size]))).rows);
      if(target.pathname==="/rest/v1/rpc/finish_urgent_ops_escalation" && method==="POST")
        return Response.json((await as("service_role",()=>db.query("select public.finish_urgent_ops_escalation($1,$2,$3) as result",[body.target_event,body.target_claim,body.accepted]))).rows[0].result);
      if(target.pathname==="/rest/v1/rpc/recover_urgent_messenger_handoffs" && method==="POST")
        return Response.json((await as("service_role",()=>db.query("select public.recover_urgent_messenger_handoffs($1) as result",[body.batch_size]))).rows[0].result);
      if (target.pathname === "/rest/v1/rpc/claim_clinic_notifications" && method === "POST")
        return Response.json((await as("service_role",()=>db.query("select * from public.claim_clinic_notifications($1)",[body.batch_size]))).rows);
      if (target.pathname === "/rest/v1/clinic_outcomes" && method === "PATCH" && target.searchParams.get("notification_state")==="eq.sending") {
        const key=target.searchParams.get("event_key");
        if (!key?.startsWith("eq.") || !["sent","retry"].includes(body.notification_state)) throw Error("Unexpected notification update");
        await as("service_role",()=>db.query("update public.clinic_outcomes set notification_state=$1, notified_at=$2, notification_error=$3 where event_key=$4 and notification_state='sending'",
          [body.notification_state,body.notified_at??null,body.notification_error??null,key.slice(3)]));
        return new Response(null,{status:204});
      }
      throw Error("Unsupported isolated PostgREST request");
    };
    const save = (key,action,prior,slot,duration)=>as("authenticated",()=>db.query(
      "select public.save_clinic_calendar_appointment($1,$2,$3,$4,$5,$6,$7)",
      [accountId,locationId,key,action,prior,slot,duration]));
    const blockSlot = (slot)=>db.query("insert into public.clinic_native_calendar_entries (location_id,id,kind,title,starts_at,ends_at) values ($1,gen_random_uuid(),'block','Competing fixture block',$2::timestamp at time zone $3,($2::timestamp at time zone $3)+interval '60 minutes')",[locationId,slot,timezone]);
    const reserve = (key,event,details,primary,backup)=>as("service_role",async()=>(await db.query(
      "select public.reserve_messenger_auto_booking($1,$2,$3,$4,$5,$6,$7) as result",
      [accountId,locationId,key,event,details,primary,backup])).rows[0].result);
    const available = service=>as("service_role",async()=>(await db.query(
      "select public.messenger_auto_booking_available($1,$2) as result",[locationId,service])).rows[0].result);
    const finish = (key,event,sent,rejected)=>as("service_role",()=>db.query(
      "select public.finish_messenger_auto_booking_confirmation($1,$2,$3,$4,$5,$6)",
      [accountId,locationId,key,event,sent,Boolean(rejected)]));
    // Persist the urgent turn at its normal preparation boundary. The non-urgent
    // conversation store is still simulated; recovery itself reads only SQL.
    const persistUrgentTurn=turn=>db.query("insert into public.clinic_messenger_turns(event_key,conversation_key,received_at,draft,case_key) values($1,$2,$3,$4,$5) on conflict(event_key) do nothing",
      [turn.event_key,turn.conversation_key,turn.received_at,turn.draft,turn.case_key]);
    const updateUrgentTurn=(key,state)=>db.query("update public.clinic_messenger_turns set state=$2,updated_at=now() where event_key=$1",[key,state]);
    const ageUrgentTurns=()=>db.query("update public.clinic_messenger_turns set updated_at=now()-interval '31 seconds' where draft ? 'urgentRecovery'");
    const ageNotificationClaims=()=>db.query("update public.clinic_outcomes set notification_claimed_at=now()-interval '61 seconds' where notification_state='retry'");
    const updateBookingRule=async change=>{
      const mutatesRule=change.duration!==undefined || change.closes!==undefined || change.disable;
      if(!mutatesRule) return (await snapshot()).automaticBookingRules;
      // This fixture seeds exactly one rule for its isolated location.
      // Use the persisted identifier rather than guessing service normalization.
      const before=(await snapshot()).automaticBookingRules.filter(row=>row.location_id===locationId);
      if(before.length!==1) throw Error("Expected exactly one existing fixture booking rule");
      const key=before[0].service;
      const mutate=async (statement,args)=>{
        const result=await db.query(statement+" returning service",args);
        if(result.rows.length!==1) throw Error("Fixture booking rule mutation did not affect exactly one row");
      };
      if(change.duration!==undefined) await mutate("update public.clinic_messenger_auto_booking_rules set duration_minutes=$1 where location_id=$2 and service=$3",[change.duration,locationId,key]);
      if(change.closes!==undefined) await mutate("update public.clinic_messenger_auto_booking_rules set closes_at=$1 where location_id=$2 and service=$3",[change.closes,locationId,key]);
      if(change.disable) await mutate("delete from public.clinic_messenger_auto_booking_rules where location_id=$1 and service=$2",[locationId,key]);
      const after=(await snapshot()).automaticBookingRules;
      const remaining=after.filter(row=>row.location_id===locationId);
      if(change.disable ? remaining.length!==0 : remaining.length!==1 ||
        (change.duration!==undefined && Number(remaining[0].duration_minutes)!==change.duration) ||
        (change.closes!==undefined && String(remaining[0].closes_at).slice(0,5)!==change.closes))
        throw Error("Fixture booking rule mutation failed postcondition");
      return after;
    };
    return {updateBookingRule,owner,migrations,snapshot,ledgerFetch,save,blockSlot,reserve,available,finish,persistUrgentTurn,updateUrgentTurn,ageUrgentTurns,ageNotificationClaims,close:()=>db.close()};
  } catch(error) { await db.close(); throw error; }
}
module.exports = {createEvaluationDatabase};
