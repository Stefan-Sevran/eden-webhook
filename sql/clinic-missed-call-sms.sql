-- SMS 4A: apply after clinic-tenancy.sql, only after staging review.
-- No automatic reclaim: a crash after provider acceptance is ambiguous.
create table if not exists public.clinic_missed_call_sms (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null,
  location_id uuid not null,
  call_sid text not null unique check (call_sid ~ '^CA[0-9a-fA-F]{32}$'),
  country text not null check (country in ('TH','PH')),
  state text not null default 'claimed' check (state in
    ('claimed','accepted','queued','sending','sent','delivered','undelivered','failed','rejected','unknown')),
  message_sid text unique check (message_sid ~ '^SM[0-9a-fA-F]{32}$'),
  claimed_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (location_id, account_id)
    references public.clinic_locations(id, account_id),
  check (state not in ('accepted','queued','sending','sent','delivered','undelivered','failed') or message_sid is not null)
);
alter table public.clinic_missed_call_sms enable row level security;
revoke all on public.clinic_missed_call_sms from public, anon, authenticated;
grant select, insert, update on public.clinic_missed_call_sms to service_role;

-- Only a newly inserted row authorizes one submission attempt.
-- The canonical root Twilio CallSid must be supplied by trusted ingress.
create or replace function public.claim_clinic_missed_call_sms(
  p_account_id uuid, p_location_id uuid, p_call_sid text, p_country text
) returns uuid
language sql security invoker set search_path = ''
as $$
  insert into public.clinic_missed_call_sms(account_id,location_id,call_sid,country)
  values (p_account_id,p_location_id,p_call_sid,p_country)
  on conflict (call_sid) do nothing
  returning id;
$$;
revoke all on function public.claim_clinic_missed_call_sms(uuid,uuid,text,text) from public, anon, authenticated;
grant execute on function public.claim_clinic_missed_call_sms(uuid,uuid,text,text) to service_role;
