begin;

create table public.clinic_eden_schedule (
  location_id uuid primary key references public.clinic_locations(id) on delete cascade
);
alter table public.clinic_eden_schedule enable row level security;
revoke all on public.clinic_eden_schedule from public, anon, authenticated;
grant select, insert on public.clinic_eden_schedule to service_role;

create function public.activate_clinic_eden_schedule(p_location uuid)
returns void language plpgsql security invoker set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('clinic-schedule:' || p_location::text, 0));
  if exists (select 1 from public.clinic_eden_schedule where location_id = p_location) then return; end if;
  if exists (
    select 1 from public.pearlsmile_calendar_claims c
    where c.location_id = p_location
      and (c.attempt_until > now() or c.ends_at > now())
      and not exists (
        select 1 from public.clinic_outcomes o where o.location_id = p_location
          and o.details ? 'calendarEventId' and o.details->>'appointmentAt' = to_char(c.slot_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      )
  ) then
    raise exception using errcode = '40001', message = 'Finish pending Google reservations before changing schedules';
  end if;
  insert into public.clinic_eden_schedule values (p_location);
end;
$$;

create function public.guard_google_calendar_claim()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('clinic-schedule:' || new.location_id::text, 0));
  if exists (select 1 from public.clinic_eden_schedule where location_id = new.location_id) then
    raise exception using errcode = '40001', message = 'Eden Calendar is the active schedule';
  end if;
  return new;
end;
$$;
create trigger guard_google_calendar_claim before insert or update on public.pearlsmile_calendar_claims
for each row execute function public.guard_google_calendar_claim();

create function public.book_clinic_eden_schedule(
  p_location uuid, p_id uuid, p_channel text, p_title text, p_service text, p_start timestamptz, p_minutes integer
) returns public.clinic_native_calendar_entries
language plpgsql security invoker set search_path = '' as $$
declare
  entry public.clinic_native_calendar_entries;
  zone text;
  already_exists boolean;
begin
  if p_channel is null or p_channel not in ('website_chat', 'facebook_messenger', 'staff_booking')
    or not exists (select 1 from public.clinic_eden_schedule where location_id = p_location) then
    raise exception using errcode = '40001', message = 'Calendar booking destination changed';
  end if;
  select timezone into strict zone from public.clinic_locations where id = p_location;
  perform pg_advisory_xact_lock(hashtextextended('clinic-appointment:' || p_location::text || ':' || p_id::text, 0));
  already_exists := exists (select 1 from public.clinic_native_calendar_entries where location_id = p_location and id = p_id);
  entry := public.save_clinic_native_calendar(p_location, p_id, 'add', null, 'appointment',
    p_title, p_service, p_start at time zone zone, p_minutes);
  if not already_exists then
    update public.clinic_outcomes set channel = p_channel
      where event_key = 'eden-calendar:' || p_location::text || ':' || p_id::text;
  end if;
  return entry;
end;
$$;

revoke all on function public.activate_clinic_eden_schedule(uuid),
  public.guard_google_calendar_claim(), public.book_clinic_eden_schedule(uuid, uuid, text, text, text, timestamptz, integer)
  from public, anon, authenticated;
grant execute on function public.activate_clinic_eden_schedule(uuid),
  public.guard_google_calendar_claim(), public.book_clinic_eden_schedule(uuid, uuid, text, text, text, timestamptz, integer)
  to service_role;

commit;
