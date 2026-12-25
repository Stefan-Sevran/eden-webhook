-- Apply after clinic-missed-call-lifecycle.sql. Observation only.
-- Each fact is a verified assertion, not a default inferred from silence.
create table if not exists public.clinic_missed_call_facts (
 lifecycle_id uuid not null references public.clinic_missed_call_lifecycle(id),
 fact text not null check (fact in ('terminal','missed','fallbackPending','staffAnswered','aiUnavailable','abandonedBeforeAssistance')),
 value boolean not null,
 source text not null check (source in ('twilio_verified','forwarding_verified')),
 event_key text not null check (length(event_key) between 1 and 200),
 observed_at timestamptz not null default now(),
 primary key(lifecycle_id,fact,source,event_key,value)
);
alter table public.clinic_missed_call_facts enable row level security;
revoke all on public.clinic_missed_call_facts from public,anon,authenticated;
grant select,insert on public.clinic_missed_call_facts to service_role;
-- Conflicting assertions are retained, never silently overwritten.
