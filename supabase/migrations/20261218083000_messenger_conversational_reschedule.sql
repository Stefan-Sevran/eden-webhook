CREATE OR REPLACE FUNCTION public.messenger_patient_reschedule(p_account uuid, p_location uuid, p_page text, p_sender text, p_reference text, p_version bigint, p_service text, p_event text, p_slot timestamp with time zone, p_other_days boolean, p_later_on integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  site_zone text;
  matching_keys text[];
  booking_key text;
  appointment public.clinic_native_calendar_entries%rowtype;
  previous public.clinic_followup_actions%rowtype;
  policy public.clinic_patient_reschedule_rules%rowtype;
  automatic_rule public.clinic_messenger_auto_booking_rules%rowtype;
  use_automatic_hours boolean;
  cutoff_minutes integer;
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

  select self_reschedule into use_automatic_hours
    from public.clinic_messenger_auto_booking_pilots where location_id = p_location for share;

  -- Match the sender's appointment rather than taking the thread's last booking.
  select array_agg(candidate.event_key) into matching_keys from (
    select e.event_key
    from public.clinic_outcomes e
    join public.clinic_native_calendar_entries n on n.location_id = e.location_id and n.source_event_key = e.event_key
    where e.account_id = p_account and e.location_id = p_location and e.channel = 'facebook_messenger'
      and e.details->>'pageId' = p_page and e.details->>'senderId' = p_sender
      and coalesce(e.details->>'demo', '') <> 'true'
      and not n.cancelled and n.starts_at > clock_timestamp()
      and (not coalesce(use_automatic_hours, false) or exists (
        select 1 from public.clinic_messenger_auto_booking_rules r
        where r.location_id = p_location and r.service = lower(btrim(n.service))
      ))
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

  if use_automatic_hours then
    select * into automatic_rule from public.clinic_messenger_auto_booking_rules
      where location_id = p_location and service = lower(btrim(service_label)) for share;
    if not found then return jsonb_build_object('status', 'unavailable'); end if;
    cutoff_minutes := 1440;
  else
    select * into policy from public.clinic_patient_reschedule_rules
      where location_id = p_location and service = lower(btrim(service_label)) for share;
    if not found then return jsonb_build_object('status', 'unavailable'); end if;
    cutoff_minutes := policy.cutoff_minutes;
  end if;
  current_time_at_check := clock_timestamp();
  cutoff := make_interval(mins => cutoff_minutes);
  if appointment.starts_at <= current_time_at_check + cutoff then
    return jsonb_build_object('status', 'cutoff', 'cutoff_minutes', cutoff_minutes);
  end if;
  if p_later_on between 0 and 6
    and extract(dow from appointment.starts_at at time zone site_zone)::integer <> p_later_on then
    return jsonb_build_object('status', 'different_day');
  end if;
  duration := appointment.ends_at - appointment.starts_at;
  original_day := (appointment.starts_at at time zone site_zone)::date;

  -- Use the existing reservation duration and a 15-minute grid within approved hours.
  with days as (
    select (current_time_at_check at time zone site_zone)::date + i as local_day
    from generate_series(0, 13) i
  ), windows as (
    select local_day + policy.opens_at as opens, local_day + coalesce(policy.break_starts_at, policy.closes_at) as closes
    from days where not coalesce(use_automatic_hours, false)
      and extract(dow from local_day)::integer = any(policy.weekdays)
    union all
    select local_day + policy.break_ends_at, local_day + policy.closes_at
    from days where not coalesce(use_automatic_hours, false)
      and policy.break_ends_at is not null and extract(dow from local_day)::integer = any(policy.weekdays)
    union all
    select local_day + (schedule.value->>'opens')::time, local_day + (schedule.value->>'closes')::time
    from days cross join lateral jsonb_array_elements(coalesce(automatic_rule.booking_windows, '[]'::jsonb)) schedule(value)
    where use_automatic_hours and schedule.value->'days' @> to_jsonb(array[extract(dow from local_day)::integer])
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
      and (p_later_on is null or (c.local_day = original_day and c.starts > appointment.starts_at))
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
    return jsonb_build_object('status', case when cardinality(slots) > 0 then 'options'
        when p_later_on is not null then 'no_later_slots' else 'no_slots' end,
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
$function$;

revoke all on function public.messenger_patient_reschedule(uuid, uuid, text, text, text, bigint, text, text, timestamptz, boolean, integer)
  from public, anon, authenticated;
grant execute on function public.messenger_patient_reschedule(uuid, uuid, text, text, text, bigint, text, text, timestamptz, boolean, integer) to service_role;

-- Keep callers using the existing listing and confirmation API on the same implementation.
create or replace function public.messenger_patient_reschedule(
  p_account uuid, p_location uuid, p_page text, p_sender text, p_reference text,
  p_version bigint, p_service text, p_event text, p_slot timestamptz, p_other_days boolean
) returns jsonb language sql security definer set search_path = '' as $$
  select public.messenger_patient_reschedule(
    p_account, p_location, p_page, p_sender, p_reference,
    p_version, p_service, p_event, p_slot, p_other_days, null::integer
  );
$$;

-- A patient move supersedes earlier time-change requests for that booking.
-- Project that state from the committed move, including for requests already on file.
create or replace view public.clinic_followup_states with (security_invoker = true) as
with patient_moves as (
  select distinct on (event_key) event_key, account_id, location_id, created_at
  from public.clinic_followup_actions
  where action = 'rescheduled' and patient_messenger_event_key is not null
  order by event_key, created_at desc, id desc
), latest as (
  select distinct on (event_key) * from public.clinic_followup_actions
  order by event_key, created_at desc, id desc
), superseded as (
  select task.event_key, task.account_id, task.location_id, move.created_at
  from public.clinic_outcomes task
  join patient_moves move on move.event_key = task.details->>'relatedRequestKey'
    and move.account_id = task.account_id and move.location_id = task.location_id
  left join latest state on state.event_key = task.event_key
    and state.account_id = task.account_id and state.location_id = task.location_id
  where task.channel = 'facebook_messenger' and task.kind = 'inquiry.followup_needed'
    and task.details->>'messengerRequestAction' = 'change_time'
    and task.occurred_at <= move.created_at
    and (state.event_key is null or
      (state.action in ('claimed', 'reopened') and state.created_at < move.created_at))
)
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
from latest
where not exists (select 1 from superseded where superseded.event_key = latest.event_key)
union all
select event_key, account_id, location_id, 'handled', null::uuid, created_at,
  null::timestamptz, 'handled', null::timestamptz
from superseded;
