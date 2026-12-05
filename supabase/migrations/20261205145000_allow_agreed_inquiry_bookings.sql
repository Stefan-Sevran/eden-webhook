-- An authorized team member may explicitly confirm an appointment from an ordinary inquiry.
drop function public.save_clinic_calendar_appointment(uuid, uuid, text, text, timestamptz, timestamp, integer);

create function public.save_clinic_calendar_appointment(
  p_account_id uuid, p_location_id uuid, p_event_key text, p_action text,
  p_prior_action_at timestamptz, p_local_time timestamp, p_minutes integer, p_accept_inquiry boolean default false
) returns void language plpgsql security definer set search_path = '' as $$
declare
  staff_id uuid := auth.uid();
  site_zone text;
  outcome public.clinic_outcomes%rowtype;
  previous public.clinic_followup_actions%rowtype;
  appointment public.clinic_native_calendar_entries%rowtype;
  starts timestamptz;
  ends timestamptz;
  service_label text;
  patient_label text;
begin
  select l.timezone into site_zone from public.clinic_locations l
    join public.clinic_memberships m on m.account_id = l.account_id
    where l.id = p_location_id and l.account_id = p_account_id and m.user_id = staff_id;
  if site_zone is null then
    raise exception using errcode = '42501', message = 'Clinic location unavailable';
  end if;
  if p_action is null or p_action not in ('booked', 'rescheduled', 'cancelled', 'restored') then
    raise exception using errcode = '22023', message = 'Choose an appointment action';
  end if;
  if p_action <> 'cancelled' then
    starts := p_local_time at time zone site_zone;
    if starts is null or not pg_catalog.isfinite(starts) or starts <= pg_catalog.clock_timestamp()
      or starts at time zone site_zone <> p_local_time or p_minutes is null or p_minutes not between 5 and 480 then
      raise exception using errcode = '22023', message = 'Choose a future clinic time and a duration from 5 to 480 minutes';
    end if;
    ends := starts + pg_catalog.make_interval(mins => p_minutes);
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('clinic-schedule:' || p_location_id::text, 0));
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_event_key, 0));
  select * into outcome from public.clinic_outcomes e where e.event_key = p_event_key
    and e.account_id = p_account_id and e.location_id = p_location_id
    and (e.kind = 'booking.requested' or
      (e.kind = 'inquiry.followup_needed' and (p_action <> 'booked' or p_accept_inquiry is true)))
    and coalesce(e.details->>'demo', '') <> 'true'
    and not (e.details ? 'messengerRequestAction');
  if not found then
    raise exception using errcode = '22023', message = 'Confirm that the patient agreed to book from this inquiry';
  end if;
  if exists (select 1 from public.clinic_google_calendars where location_id = p_location_id)
      and not exists (select 1 from public.clinic_eden_schedule where location_id = p_location_id) then
    raise exception using errcode = '22023', message = 'Use the connected calendar to confirm this appointment';
  end if;
  select * into previous from public.clinic_followup_actions
    where event_key = p_event_key and account_id = p_account_id and location_id = p_location_id
    order by created_at desc, id desc limit 1;
  select * into appointment from public.clinic_native_calendar_entries
    where location_id = p_location_id and source_event_key = p_event_key;
  if appointment.id is not null and previous.action = p_action
      and previous.actor_user_id = staff_id
      and previous.prior_action_at is not distinct from p_prior_action_at
      and (p_action = 'cancelled' and appointment.cancelled
        or not appointment.cancelled and appointment.starts_at = starts and appointment.ends_at = ends) then
    return;
  end if;
  if p_action = 'booked' and (appointment.id is not null or p_prior_action_at is not null)
      or p_action <> 'booked' and (appointment.id is null or p_prior_action_at is distinct from previous.created_at) then
    raise exception using errcode = '23505', message = 'Clinic booking changed';
  end if;

  if p_action = 'booked' then
    service_label := left(coalesce(nullif(btrim(outcome.details->>'service'), ''), 'Appointment'), 100);
    patient_label := left(coalesce(nullif(btrim(outcome.details->>'patientName'), ''), service_label), 120);
    insert into public.clinic_native_calendar_entries
      (location_id, id, kind, title, service, starts_at, ends_at, source_event_key)
    values (p_location_id, pg_catalog.gen_random_uuid(), 'appointment', patient_label, service_label, starts, ends, p_event_key);
  else
    update public.clinic_native_calendar_entries set
      starts_at = coalesce(starts, starts_at), ends_at = coalesce(ends, ends_at),
      cancelled = p_action = 'cancelled', revision = revision + 1
    where location_id = p_location_id and id = appointment.id;
  end if;
  if p_action <> 'cancelled' then
    update public.clinic_outcomes set details = details || pg_catalog.jsonb_build_object('appointmentDurationMinutes', p_minutes)
    where event_key = p_event_key and location_id = p_location_id and account_id = p_account_id;
  end if;
  insert into public.clinic_followup_actions
    (account_id, location_id, event_key, actor_user_id, action, appointment_at, prior_action_at)
  values (p_account_id, p_location_id, p_event_key, staff_id, p_action, starts, p_prior_action_at);
exception
  when exclusion_violation then
    raise exception using errcode = '23505', message = 'This time overlaps an appointment or blocked time';
end;
$$;

revoke all on function public.save_clinic_calendar_appointment(uuid, uuid, text, text, timestamptz, timestamp, integer, boolean) from public, anon, authenticated;
grant execute on function public.save_clinic_calendar_appointment(uuid, uuid, text, text, timestamptz, timestamp, integer, boolean) to authenticated;
