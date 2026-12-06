-- Preserve the existing view contract. A rescheduled booking exposes its prior slot.
create or replace view public.clinic_followup_states with (security_invoker = true) as
select latest.event_key, latest.account_id, latest.location_id,
  case latest.action when 'rescheduled' then 'booked' when 'restored' then 'booked'
    when 'cancelled' then 'handled' else latest.action end as action,
  coalesce(latest.assigned_user_id, latest.actor_user_id) as actor_user_id,
  latest.created_at, latest.appointment_at, latest.action as recorded_action,
  case when latest.action in ('cancelled', 'rescheduled') then (
    select prior.appointment_at from public.clinic_followup_actions prior
    where prior.event_key = latest.event_key and prior.account_id = latest.account_id
      and prior.location_id = latest.location_id and prior.created_at = latest.prior_action_at
    order by prior.id desc limit 1
  ) end as previous_appointment_at
from (
  select distinct on (event_key) * from public.clinic_followup_actions
  order by event_key, created_at desc, id desc
) latest;

-- Feedback is a private, revision-scoped delivery using the same claim and send window.
alter table public.clinic_messenger_deliveries
  drop constraint clinic_messenger_deliveries_kind_check,
  add constraint clinic_messenger_deliveries_kind_check check (kind in ('confirmation', 'reminder', 'feedback'));

create or replace function public.clinic_messenger_due_deliveries(
  p_location uuid, p_enabled_since timestamptz, p_event text default null
) returns table (
  event_key text, account_id uuid, location_id uuid, revision timestamptz, version bigint,
  appointment_at timestamptz, timezone text, service text, page_id text, sender_id text,
  kind text, due_at timestamptz
) language sql stable security invoker set search_path = '' as $$
  select e.event_key, e.account_id, e.location_id, f.created_at,
    floor(extract(epoch from f.created_at) * 1000)::bigint,
    c.starts_at, l.timezone, left(nullif(trim(e.details->>'service'), ''), 100),
    e.details->>'pageId', e.details->>'senderId', job.kind, job.due_at
  from public.clinic_outcomes e
  join public.clinic_locations l on l.id = e.location_id and l.account_id = e.account_id
  join public.clinic_followup_states f on f.event_key = e.event_key and f.location_id = e.location_id
    and f.account_id = e.account_id
  join public.clinic_native_calendar_entries c on c.location_id = e.location_id
    and c.source_event_key = e.event_key and c.starts_at = f.appointment_at and not c.cancelled
  left join public.clinic_visit_completions v on v.event_key = e.event_key
    and v.account_id = e.account_id and v.location_id = e.location_id and v.appointment_at = f.appointment_at
  cross join lateral (values
    ('confirmation', f.created_at, f.created_at + interval '24 hours'),
    ('reminder', c.starts_at - interval '48 hours', c.starts_at - interval '24 hours'),
    ('feedback', v.completed_at + interval '2 hours', v.completed_at + interval '26 hours')
  ) as job(kind, due_at, expires_at)
  where p_location = e.location_id and (p_event is null or e.event_key = p_event)
    and p_enabled_since is not null and f.created_at >= p_enabled_since
    and e.channel = 'facebook_messenger' and f.action = 'booked'
    and e.details->>'pageId' ~ '^[0-9]{5,30}$' and e.details->>'senderId' ~ '^[0-9]{5,30}$'
    and coalesce(e.details->>'demo', '') <> 'true'
    and (
      (job.kind <> 'feedback' and c.starts_at > now())
      or (job.kind = 'feedback' and c.ends_at <= now() and v.completed_at >= p_enabled_since
        and e.details->'privateVisitFeedback'->>'version' is distinct from
          floor(extract(epoch from f.created_at) * 1000)::bigint::text)
    )
    and job.due_at <= now() and job.expires_at > now()
    and (job.kind <> 'reminder' or f.created_at < job.due_at)
    and exists (
      select 1 from public.clinic_messenger_turns t
      where t.conversation_key = encode(sha256(convert_to(concat(
        '["clinic_messenger_thread","', e.account_id, '","', e.location_id, '","',
        e.details->>'pageId', '","', e.details->>'senderId', '"]'
      ), 'UTF8')), 'hex')
        and t.received_at > now() - interval '24 hours' + interval '1 minute'
        and t.received_at <= now()
    );
$$;

create function public.messenger_patient_reschedule(
  p_account uuid, p_location uuid, p_page text, p_sender text,
  p_reference text, p_version bigint, p_service text, p_event text, p_slot timestamptz, p_other_days boolean
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  site_zone text;
  matching_keys text[];
  booking_key text;
  appointment public.clinic_native_calendar_entries%rowtype;
  previous public.clinic_followup_actions%rowtype;
  policy public.clinic_patient_reschedule_rules%rowtype;
  slots timestamptz[];
  same_day_slots timestamptz[];
  other_day_slots timestamptz[];
  original_day date;
  duration interval;
  current_time_at_check timestamptz;
  cutoff interval;
  service_label text;
  new_revision timestamptz;
begin
  if not coalesce(p_page ~ '^[0-9]{5,30}$' and p_sender ~ '^[0-9]{5,30}$', false)
    or (p_reference is not null and (p_reference !~ '^[0-9a-f]{12}$' or p_version is null))
    or (p_slot is not null and (p_reference is null or not isfinite(p_slot)
      or not coalesce(p_event ~ '^[a-f0-9]{64}$', false))) then
    return jsonb_build_object('status', 'unavailable');
  end if;
  select timezone into site_zone from public.clinic_locations
  where id = p_location and account_id = p_account;
  if site_zone is null or exists (select 1 from public.clinic_google_calendars where location_id = p_location) then
    return jsonb_build_object('status', 'unavailable');
  end if;

  -- Match the sender's appointment rather than taking the thread's last booking.
  select array_agg(candidate.event_key) into matching_keys from (
    select e.event_key
    from public.clinic_outcomes e
    join public.clinic_native_calendar_entries n on n.location_id = e.location_id and n.source_event_key = e.event_key
    where e.account_id = p_account and e.location_id = p_location and e.channel = 'facebook_messenger'
      and e.details->>'pageId' = p_page and e.details->>'senderId' = p_sender
      and coalesce(e.details->>'demo', '') <> 'true'
      and not n.cancelled and n.starts_at > clock_timestamp()
      and (p_reference is null or left(e.event_key, 12) = p_reference)
      and (p_service is null or lower(btrim(n.service)) = lower(btrim(p_service)))
    order by n.starts_at limit 2
  ) candidate;
  if matching_keys is null then return jsonb_build_object('status', 'unavailable'); end if;
  if cardinality(matching_keys) > 1 then return jsonb_build_object('status', 'choose_appointment'); end if;
  booking_key := matching_keys[1];

  if p_slot is not null then
    perform pg_advisory_xact_lock(hashtextextended('clinic-schedule:' || p_location::text, 0));
    perform pg_advisory_xact_lock(hashtextextended(booking_key, 0));
  end if;
  select * into appointment from public.clinic_native_calendar_entries
    where location_id = p_location and source_event_key = booking_key;
  select * into previous from public.clinic_followup_actions
    where event_key = booking_key and account_id = p_account and location_id = p_location
    order by created_at desc, id desc limit 1;

  if appointment.cancelled or previous.action is null or previous.action not in ('booked', 'rescheduled', 'restored')
     or previous.appointment_at is distinct from appointment.starts_at then
    return jsonb_build_object('status', 'unavailable');
  end if;
  service_label := appointment.service;
  if p_slot is not null and previous.patient_messenger_event_key = p_event and appointment.starts_at = p_slot then
    return jsonb_build_object('status', 'moved', 'starts_at', p_slot, 'timezone', site_zone, 'service', service_label,
      'reference', left(booking_key, 12), 'version', floor(extract(epoch from previous.created_at) * 1000)::bigint);
  end if;
  if p_reference is not null and floor(extract(epoch from previous.created_at) * 1000)::bigint <> p_version then
    return jsonb_build_object('status', 'changed');
  end if;

  select * into policy from public.clinic_patient_reschedule_rules
    where location_id = p_location and service = lower(btrim(service_label)) for share;
  if not found then return jsonb_build_object('status', 'unavailable'); end if;
  current_time_at_check := clock_timestamp();
  cutoff := make_interval(mins => policy.cutoff_minutes);
  if appointment.starts_at <= current_time_at_check + cutoff then
    return jsonb_build_object('status', 'cutoff', 'cutoff_minutes', policy.cutoff_minutes);
  end if;
  duration := appointment.ends_at - appointment.starts_at;
  original_day := (appointment.starts_at at time zone site_zone)::date;

  -- Use the existing reservation duration and a 15-minute grid within approved hours.
  with days as (
    select (current_time_at_check at time zone site_zone)::date + i as local_day
    from generate_series(0, 13) i
  ), windows as (
    select local_day + policy.opens_at as opens, local_day + coalesce(policy.break_starts_at, policy.closes_at) as closes
    from days where extract(dow from local_day)::integer = any(policy.weekdays)
    union all
    select local_day + policy.break_ends_at, local_day + policy.closes_at
    from days where policy.break_ends_at is not null and extract(dow from local_day)::integer = any(policy.weekdays)
  ), candidates as (
    select local_slot at time zone site_zone as starts, local_slot::date as local_day,
      floor(extract(hour from local_slot) / 3) as time_block
    from windows w cross join lateral generate_series(w.opens, w.closes - duration, interval '15 minutes') local_slot
    where (local_slot at time zone site_zone) at time zone site_zone = local_slot
      and ((local_slot at time zone site_zone) + duration) at time zone site_zone = local_slot + duration
  ), free as (
    select c.starts, c.local_day,
      row_number() over (partition by c.local_day order by c.starts) as within_day,
      row_number() over (partition by c.local_day, c.time_block order by c.starts) as within_block
    from candidates c
    where c.starts > current_time_at_check + cutoff and c.starts <> appointment.starts_at
      and (p_slot is null or c.starts = p_slot)
      and not exists (
        select 1 from public.clinic_native_calendar_entries n
        where n.location_id = p_location and n.id <> appointment.id and not n.cancelled
          and n.starts_at < c.starts + duration and n.ends_at > c.starts
      )
  )
  select
    array(select starts from (
      select starts from free where local_day = original_day order by within_block, starts limit 4
    ) spread order by starts),
    array(select starts from free where local_day <> original_day order by within_day, starts limit 4)
  into same_day_slots, other_day_slots;
  slots := case
    when p_slot is not null then same_day_slots || other_day_slots
    when p_other_days or cardinality(same_day_slots) = 0 then other_day_slots
    else same_day_slots
  end;

  if p_slot is null then
    return jsonb_build_object('status', case when cardinality(slots) = 0 then 'no_slots' else 'options' end,
      'slots', slots, 'more_days', not coalesce(p_other_days, false)
        and cardinality(same_day_slots) > 0 and cardinality(other_day_slots) > 0,
      'service', service_label, 'timezone', site_zone,
      'reference', left(booking_key, 12), 'version', floor(extract(epoch from previous.created_at) * 1000)::bigint);
  end if;
  if not coalesce(p_slot = any(slots), false) then return jsonb_build_object('status', 'taken'); end if;

  -- The exclusion constraint and action write are in the same transaction.
  update public.clinic_native_calendar_entries
    set starts_at = p_slot, ends_at = p_slot + duration, revision = revision + 1
    where location_id = p_location and id = appointment.id;
  insert into public.clinic_followup_actions (account_id, location_id, event_key, action,
    appointment_at, prior_action_at, patient_messenger_event_key)
  values (p_account, p_location, booking_key, 'rescheduled', p_slot, previous.created_at, p_event)
  returning created_at into new_revision;
  -- The same Messenger interaction replies with the new confirmation and attendance button.
  insert into public.clinic_messenger_deliveries (event_key, revision, kind, state, resolved_at)
  values (booking_key, new_revision, 'confirmation', 'skipped', clock_timestamp());
  return jsonb_build_object('status', 'moved', 'starts_at', p_slot, 'timezone', site_zone, 'service', service_label,
    'reference', left(booking_key, 12), 'version', floor(extract(epoch from new_revision) * 1000)::bigint);
exception when exclusion_violation or unique_violation then
  return jsonb_build_object('status', 'taken');
end;
$$;

revoke all on function public.messenger_patient_reschedule(uuid, uuid, text, text, text, bigint, text, text, timestamptz, boolean)
from public, anon, authenticated;
grant execute on function public.messenger_patient_reschedule(uuid, uuid, text, text, text, bigint, text, text, timestamptz, boolean)
to service_role;

-- A previous backend revision can only claim deliveries it knows how to send.
create function public.claim_clinic_messenger_delivery(p_location uuid, p_enabled_since timestamptz, p_include_feedback boolean)
returns setof jsonb language sql volatile security invoker set search_path = '' as $$
  with candidates as materialized (
    select d.* from public.clinic_messenger_due_deliveries(p_location, p_enabled_since) d
    where (d.kind <> 'feedback' or p_include_feedback) and not exists (
      select 1 from public.clinic_messenger_deliveries j
      where j.event_key = d.event_key and j.revision = d.revision and j.kind = d.kind
    )
    order by d.due_at, d.event_key, d.kind limit 1
  ), claimed as (
    insert into public.clinic_messenger_deliveries (event_key, revision, kind)
    select d.event_key, d.revision, d.kind from candidates d
    on conflict do nothing returning event_key, revision, kind
  )
  select to_jsonb(d) from candidates d join claimed j using (event_key, revision, kind);
$$;

revoke all on function public.claim_clinic_messenger_delivery(uuid, timestamptz, boolean)
from public, anon, authenticated;
grant execute on function public.claim_clinic_messenger_delivery(uuid, timestamptz, boolean)
to service_role;

create or replace function public.claim_clinic_messenger_delivery(p_location uuid, p_enabled_since timestamptz)
returns setof jsonb language sql volatile security invoker set search_path = '' as $$
  select * from public.claim_clinic_messenger_delivery(p_location, p_enabled_since, false);
$$;
