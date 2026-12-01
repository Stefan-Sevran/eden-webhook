begin;

create extension if not exists btree_gist with schema extensions;
set local search_path = public, extensions;

create table public.clinic_native_calendar_entries (
  location_id uuid not null references public.clinic_locations(id) on delete cascade,
  id uuid not null,
  kind text not null check (kind in ('appointment', 'block')),
  title text not null check (length(title) between 1 and 120),
  service text,
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  revision integer not null default 1,
  cancelled boolean not null default false,
  primary key (location_id, id),
  check (ends_at > starts_at),
  check ((kind = 'block' and service is null) or (kind = 'appointment' and length(service) between 1 and 100 and service is not null)),
  exclude using gist (location_id with =, tstzrange(starts_at, ends_at, '[)') with &&) where (not cancelled)
);

alter table public.clinic_native_calendar_entries enable row level security;
revoke all on public.clinic_native_calendar_entries from public, anon, authenticated;
grant select, insert, update on public.clinic_native_calendar_entries to service_role;

create function public.read_clinic_native_calendar(p_location uuid, p_week date)
returns setof public.clinic_native_calendar_entries
language sql stable security invoker set search_path = '' as $$
  select e.*
  from public.clinic_native_calendar_entries e
  join public.clinic_locations l on l.id = e.location_id
  where e.location_id = p_location and not e.cancelled
    and e.starts_at < ((p_week + 7)::timestamp at time zone l.timezone)
    and e.ends_at > (p_week::timestamp at time zone l.timezone)
  order by e.starts_at, e.id;
$$;

create function public.save_clinic_native_calendar(
  p_location uuid, p_id uuid, p_action text, p_revision integer,
  p_kind text, p_title text, p_service text, p_local_start timestamp, p_minutes integer
) returns public.clinic_native_calendar_entries
language plpgsql security invoker set search_path = '' as $$
declare
  site public.clinic_locations;
  entry public.clinic_native_calendar_entries;
  proposed_start timestamptz;
  activity_key text;
begin
  select * into strict site from public.clinic_locations where id = p_location;
  if p_action is null or p_action not in ('add', 'move', 'cancel') then
    raise exception using errcode = '22023', message = 'Invalid calendar action';
  end if;
  if p_action in ('add', 'move') then
    proposed_start := p_local_start at time zone site.timezone;
    if proposed_start is null or p_minutes is null or p_minutes not between 5 and 1440
      or proposed_start at time zone site.timezone <> p_local_start then
      raise exception using errcode = '22023', message = 'Invalid date or duration';
    end if;
  end if;

  if p_action = 'add' then
    insert into public.clinic_native_calendar_entries
      (location_id, id, kind, title, service, starts_at, ends_at)
    values (p_location, p_id, p_kind, btrim(p_title),
      case when p_kind = 'appointment' then btrim(p_service) else null end,
      proposed_start, proposed_start + make_interval(mins => p_minutes))
    on conflict (location_id, id) do nothing returning * into entry;
    if not found then
      select * into strict entry from public.clinic_native_calendar_entries
        where location_id = p_location and id = p_id;
      if entry.cancelled or entry.revision <> 1 or entry.kind <> p_kind
        or entry.title <> btrim(p_title) or entry.starts_at <> proposed_start
        or entry.ends_at <> proposed_start + make_interval(mins => p_minutes)
        or (entry.kind = 'appointment' and entry.service is distinct from btrim(p_service)) then
        raise exception using errcode = '40001', message = 'Calendar entry changed';
      end if;
    end if;
  else
    update public.clinic_native_calendar_entries
      set starts_at = case when p_action = 'move' then proposed_start else starts_at end,
          ends_at = case when p_action = 'move' then proposed_start + make_interval(mins => p_minutes) else ends_at end,
          cancelled = p_action = 'cancel', revision = revision + 1
      where location_id = p_location and id = p_id and not cancelled and revision = p_revision
      returning * into entry;
    if not found then
      select * into entry from public.clinic_native_calendar_entries
        where location_id = p_location and id = p_id;
      if not found or entry.revision is distinct from p_revision + 1 or
        (p_action = 'cancel' and not entry.cancelled) or
        (p_action = 'move' and (entry.cancelled or entry.starts_at <> proposed_start or
          entry.ends_at <> proposed_start + make_interval(mins => p_minutes))) then
        raise exception using errcode = '40001', message = 'Calendar entry changed';
      end if;
    end if;
  end if;

  if entry.kind = 'appointment' then
    activity_key := 'eden-calendar:' || p_location::text || ':' || p_id::text;
    insert into public.clinic_outcomes
      (event_key, clinic_id, account_id, location_id, channel, kind, status, summary, details)
    values (activity_key, p_location::text, site.account_id, p_location, 'staff_booking',
      case when entry.cancelled then 'booking.cancelled' else 'booking.updated' end,
      case when entry.cancelled then 'CANCELLED' else 'CONFIRMED' end, entry.service,
      jsonb_build_object('bookingId', activity_key, 'demo', true, 'nativeCalendar', true,
        'patientName', entry.title, 'service', entry.service,
        'appointmentAt', entry.starts_at, 'appointmentEndsAt', entry.ends_at))
    on conflict (event_key) do update set
      kind = excluded.kind, status = excluded.status, details = excluded.details;
  end if;
  return entry;
end;
$$;

revoke all on function public.read_clinic_native_calendar(uuid, date) from public, anon, authenticated;
revoke all on function public.save_clinic_native_calendar(uuid, uuid, text, integer, text, text, text, timestamp, integer)
  from public, anon, authenticated;
grant execute on function public.read_clinic_native_calendar(uuid, date) to service_role;
grant execute on function public.save_clinic_native_calendar(uuid, uuid, text, integer, text, text, text, timestamp, integer)
  to service_role;

commit;
