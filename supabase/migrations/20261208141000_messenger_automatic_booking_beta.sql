-- Enable the beta per location. Each service still requires an explicit owner/admin opt-in.
create table public.clinic_messenger_auto_booking_pilots (
  location_id uuid primary key references public.clinic_locations(id) on delete cascade
);

create table public.clinic_messenger_auto_booking_rules (
  location_id uuid not null references public.clinic_messenger_auto_booking_pilots(location_id) on delete cascade,
  service text not null check (length(service) between 1 and 100 and service = lower(btrim(service))),
  weekday_hours smallint[] not null check (cardinality(weekday_hours) between 1 and 7
    and weekday_hours <@ array[0,1,2,3,4,5,6]::smallint[]),
  opens_at time not null,
  closes_at time not null,
  duration_minutes integer not null check (duration_minutes between 5 and 180),
  minimum_notice_minutes integer not null check (minimum_notice_minutes between 0 and 1440),
  primary key (location_id, service),
  check (closes_at - opens_at >= make_interval(mins => duration_minutes))
);

alter table public.clinic_messenger_auto_booking_pilots enable row level security;
alter table public.clinic_messenger_auto_booking_rules enable row level security;
revoke all on public.clinic_messenger_auto_booking_pilots, public.clinic_messenger_auto_booking_rules
  from public, anon, authenticated;
grant select, insert, delete on public.clinic_messenger_auto_booking_pilots to service_role;
grant select on public.clinic_messenger_auto_booking_rules to service_role;

create function public.messenger_auto_booking_service(p_service text) returns text
language sql immutable strict set search_path = '' as $$
  select case regexp_replace(lower(btrim(p_service)), '[[:space:]]+', ' ', 'g')
    when 'teeth cleaning' then 'cleaning' when 'dental cleaning' then 'cleaning'
    when 'standard cleaning' then 'cleaning'
    else regexp_replace(lower(btrim(p_service)), '[[:space:]]+', ' ', 'g') end
$$;

-- Managers may read and change rules only for their own enrolled location.
-- Omit the service to read settings. Set enabled=false to remove a service's opt-in.
create function public.workspace_messenger_auto_booking(
  p_location uuid, p_service text default null, p_enabled boolean default null,
  p_weekdays smallint[] default null, p_opens time default null, p_closes time default null,
  p_duration integer default null, p_notice integer default null, p_select_eden boolean default false
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  normalized text := public.messenger_auto_booking_service(p_service);
  enrolled boolean;
begin
  if auth.uid() is null or not exists (
    select 1 from public.clinic_locations l join public.clinic_memberships m on m.account_id = l.account_id
      where l.id = p_location and m.user_id = auth.uid() and m.role in ('owner', 'admin')
  ) then
    raise exception using errcode = '42501', message = 'Owner or admin access required';
  end if;
  enrolled := exists(select 1 from public.clinic_messenger_auto_booking_pilots where location_id = p_location);
  if p_select_eden then
    if not enrolled or p_service is not null
      or exists (select 1 from public.clinic_google_calendars where location_id = p_location) then
      raise exception using errcode = '22023', message = 'Eden Calendar selection is unavailable for this location';
    end if;
    perform public.activate_clinic_eden_schedule(p_location);
  end if;
  if p_service is not null then
    if not enrolled or p_enabled is null then
      raise exception using errcode = '22023', message = 'Automatic booking is unavailable for this location';
    end if;
    if p_enabled then
      if not exists (select 1 from public.clinic_eden_schedule where location_id = p_location) then
        raise exception using errcode = '22023', message = 'Select Eden Calendar first';
      end if;
      insert into public.clinic_messenger_auto_booking_rules
        (location_id,service,weekday_hours,opens_at,closes_at,duration_minutes,minimum_notice_minutes)
        values (p_location,normalized,p_weekdays,p_opens,p_closes,p_duration,p_notice)
      on conflict (location_id,service) do update set weekday_hours = excluded.weekday_hours,
        opens_at = excluded.opens_at, closes_at = excluded.closes_at,
        duration_minutes = excluded.duration_minutes, minimum_notice_minutes = excluded.minimum_notice_minutes;
    else
      delete from public.clinic_messenger_auto_booking_rules where location_id = p_location and service = normalized;
    end if;
  end if;
  return jsonb_build_object('enrolled', enrolled,
    'canSelectEden', enrolled and not exists(select 1 from public.clinic_google_calendars where location_id = p_location),
    'edenCalendar', exists(select 1 from public.clinic_eden_schedule where location_id = p_location),
    'rules', coalesce((select jsonb_agg(to_jsonb(r) - 'location_id' order by r.service)
      from public.clinic_messenger_auto_booking_rules r where r.location_id = p_location), '[]'::jsonb));
end;
$$;

create function public.messenger_auto_booking_available(p_location uuid, p_service text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.clinic_messenger_auto_booking_rules r
    join public.clinic_eden_schedule e on e.location_id = r.location_id
    where r.location_id = p_location and r.service = public.messenger_auto_booking_service(p_service)
  )
$$;

alter table public.clinic_followup_actions drop constraint clinic_followup_actor_check,
  add constraint clinic_followup_actor_check check (
    (actor_user_id is not null and patient_messenger_event_key is null) or
    (actor_user_id is null and action in ('booked', 'rescheduled') and patient_messenger_event_key is not null
      and patient_messenger_event_key ~ '^[a-f0-9]{64}$')
  );

-- Record the reservation and its Daily Action item together, including on webhook retry.
create function public.reserve_messenger_auto_booking(
  p_account uuid, p_location uuid, p_event text, p_turn text, p_details jsonb,
  p_primary timestamp, p_backup timestamp default null
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  site_zone text;
  rule public.clinic_messenger_auto_booking_rules%rowtype;
  existing public.clinic_native_calendar_entries%rowtype;
  proposed timestamp;
  starts timestamptz;
  ends timestamptz;
  duration interval;
  booked_at timestamptz;
  reference text := left(p_event, 12);
  local_end timestamp;
begin
  select timezone into site_zone from public.clinic_locations where id = p_location and account_id = p_account;
  if site_zone is null or coalesce(p_event, '') !~ '^[a-f0-9]{64}$' or coalesce(p_turn, '') !~ '^[a-f0-9]{64}$'
    or coalesce(p_details->>'pageId', '') !~ '^[0-9]{5,30}$' or coalesce(p_details->>'senderId', '') !~ '^[0-9]{5,30}$'
    or coalesce(length(btrim(p_details->>'patientName')), 0) not between 1 and 80
    or coalesce(length(btrim(p_details->>'service')), 0) not between 1 and 100
    or p_primary is null or not isfinite(p_primary) or (p_backup is not null and not isfinite(p_backup)) then
    raise exception using errcode = '22023', message = 'Invalid Messenger appointment request';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('clinic-schedule:' || p_location::text, 0));
  perform pg_advisory_xact_lock(hashtextextended(p_event, 0));
  select c.* into existing from public.clinic_native_calendar_entries c
    join public.clinic_outcomes o on o.event_key = c.source_event_key and o.location_id = c.location_id
      and o.account_id = p_account and o.details->>'automaticBookingTurn' = p_turn
    where c.location_id = p_location and c.source_event_key = p_event;
  if found then
    select created_at into booked_at from public.clinic_followup_states where event_key = p_event
      and location_id = p_location and account_id = p_account and action = 'booked';
    if existing.cancelled or booked_at is null then return jsonb_build_object('status', 'changed'); end if;
    return jsonb_build_object('status', 'booked', 'starts_at', existing.starts_at, 'timezone', site_zone,
      'reference', reference, 'version', floor(extract(epoch from booked_at) * 1000)::bigint);
  end if;
  if exists (select 1 from public.clinic_outcomes where event_key = p_event) then
    return jsonb_build_object('status', 'unavailable');
  end if;
  if not exists (select 1 from public.clinic_eden_schedule where location_id = p_location) then
    return jsonb_build_object('status', 'disabled');
  end if;
  select * into rule from public.clinic_messenger_auto_booking_rules where location_id = p_location
    and service = public.messenger_auto_booking_service(p_details->>'service') for share;
  if not found then return jsonb_build_object('status', 'disabled'); end if;
  duration := make_interval(mins => rule.duration_minutes);

  foreach proposed in array array[p_primary, p_backup] loop
    if proposed is null then continue; end if;
    starts := proposed at time zone site_zone;
    ends := starts + duration;
    local_end := ends at time zone site_zone;
    if starts <= clock_timestamp() + make_interval(mins => rule.minimum_notice_minutes)
      or starts at time zone site_zone <> proposed or local_end <> proposed + duration
      or local_end::date <> proposed::date
      or not (extract(dow from proposed)::smallint = any(rule.weekday_hours))
      or proposed::time < rule.opens_at or local_end::time > rule.closes_at then
      continue;
    end if;
    begin
      insert into public.clinic_native_calendar_entries
        (location_id,id,kind,title,service,starts_at,ends_at,source_event_key)
        values (p_location,gen_random_uuid(),'appointment',p_details->>'patientName',
          p_details->>'service',starts,ends,p_event);
    exception when exclusion_violation then
      continue;
    end;
    insert into public.clinic_outcomes
      (event_key,clinic_id,account_id,location_id,channel,kind,status,summary,details,notification_state)
      values (p_event,p_location,p_account,p_location,'facebook_messenger','booking.requested','AWAITING_CLINIC',
        'Messenger booking',p_details || jsonb_build_object('bookingId',p_event,
          'appointmentDurationMinutes',rule.duration_minutes,'automaticBookingTurn',p_turn),'not_configured');
    insert into public.clinic_followup_actions
      (account_id,location_id,event_key,action,appointment_at,patient_messenger_event_key)
      values (p_account,p_location,p_event,'booked',starts,p_turn) returning created_at into booked_at;
    -- The Messenger turn sends the confirmation directly, as in self-rescheduling.
    insert into public.clinic_messenger_deliveries (event_key,revision,kind,state,resolved_at)
      values (p_event,booked_at,'confirmation','skipped',clock_timestamp());
    return jsonb_build_object('status', 'booked', 'starts_at', starts, 'timezone', site_zone,
      'reference', reference, 'version', floor(extract(epoch from booked_at) * 1000)::bigint);
  end loop;
  return jsonb_build_object('status', 'unavailable');
end;
$$;

revoke all on function public.messenger_auto_booking_service(text) from public, anon, authenticated;
revoke all on function public.workspace_messenger_auto_booking(uuid,text,boolean,smallint[],time,time,integer,integer,boolean) from public, anon, authenticated;
grant execute on function public.workspace_messenger_auto_booking(uuid,text,boolean,smallint[],time,time,integer,integer,boolean) to authenticated;
revoke all on function public.messenger_auto_booking_available(uuid,text),
  public.reserve_messenger_auto_booking(uuid,uuid,text,text,jsonb,timestamp,timestamp) from public, anon, authenticated;
grant execute on function public.messenger_auto_booking_available(uuid,text),
  public.reserve_messenger_auto_booking(uuid,uuid,text,text,jsonb,timestamp,timestamp) to service_role;

-- The direct Messenger send owns this confirmation. Record its delivery result
-- without giving the scheduled sender a second opportunity to send it.
create function public.finish_messenger_auto_booking_confirmation(
  p_account uuid, p_location uuid, p_event text, p_turn text, p_sent boolean
) returns void language sql security definer set search_path = '' as $$
  update public.clinic_messenger_deliveries d
  set state = case when p_sent then 'sent' else 'needs_review' end, resolved_at = clock_timestamp()
  from public.clinic_followup_actions f
  where f.account_id = p_account and f.location_id = p_location and f.event_key = p_event
    and f.patient_messenger_event_key = p_turn and f.action = 'booked'
    and d.event_key = f.event_key and d.revision = f.created_at and d.kind = 'confirmation'
    and (d.state = 'skipped' or (p_sent and d.state = 'needs_review'))
$$;
revoke all on function public.finish_messenger_auto_booking_confirmation(uuid,uuid,text,text,boolean) from public, anon, authenticated;
grant execute on function public.finish_messenger_auto_booking_confirmation(uuid,uuid,text,text,boolean) to service_role;
