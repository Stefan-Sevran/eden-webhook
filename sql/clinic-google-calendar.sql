begin;

create table public.clinic_google_calendars (
  location_id uuid primary key references public.clinic_locations(id) on delete cascade,
  calendar_id text not null,
  calendar_name text not null,
  time_zone text,
  credential text not null
);

alter table public.clinic_google_calendars enable row level security;
revoke all on public.clinic_google_calendars from public, anon, authenticated;
grant select, insert, update on public.clinic_google_calendars to service_role;

commit;
