begin;

create extension if not exists btree_gist with schema extensions;
set local search_path = public, extensions;

create table public.clinic_calendar_booking_rules (
  location_id uuid primary key references public.clinic_locations(id) on delete cascade,
  rules jsonb not null check (jsonb_typeof(rules) = 'object')
);

alter table public.clinic_calendar_booking_rules enable row level security;
revoke all on public.clinic_calendar_booking_rules from public, anon, authenticated;
grant select, insert, update on public.clinic_calendar_booking_rules to service_role;

alter table public.pearlsmile_calendar_claims
  add column ends_at timestamptz,
  add column service text not null default 'Initial consultation';

update public.pearlsmile_calendar_claims set ends_at = slot_at + interval '30 minutes' where ends_at is null;

create function public.fill_legacy_calendar_claim_end()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.ends_at is null then new.ends_at := new.slot_at + interval '30 minutes'; end if;
  return new;
end;
$$;

create trigger fill_legacy_calendar_claim_end
before insert on public.pearlsmile_calendar_claims
for each row execute function public.fill_legacy_calendar_claim_end();

alter table public.pearlsmile_calendar_claims
  alter column ends_at set not null,
  add constraint calendar_claim_end_after_start check (ends_at > slot_at),
  add constraint calendar_claims_do_not_overlap
    exclude using gist (location_id with =, tstzrange(slot_at, ends_at, '[)') with &&);
grant delete on public.pearlsmile_calendar_claims to service_role;

create function public.claim_clinic_calendar_slot(
  target_location uuid, starts_at timestamptz, ends_at timestamptz, booking_request uuid, booking_service text
) returns timestamptz language sql security invoker set search_path = '' as $$
  with claimed as (
    insert into public.pearlsmile_calendar_claims (location_id, slot_at, ends_at, request_id, service)
    values (target_location, starts_at, ends_at, booking_request, booking_service)
    on conflict do nothing returning attempt_until
  )
  select attempt_until from claimed;
$$;

revoke execute on function public.claim_clinic_calendar_slot(uuid, timestamptz, timestamptz, uuid, text)
  from public, anon, authenticated;
grant execute on function public.claim_clinic_calendar_slot(uuid, timestamptz, timestamptz, uuid, text)
  to service_role;

commit;
