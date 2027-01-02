-- REVIEW ONLY. Do not apply to production. No data is populated by WS-04B.
-- Confirm schema and role privileges in isolated staging before any application.
begin;
create table public.clinic_conversation_intelligence_preview (
  account_id uuid not null,
  location_id uuid not null,
  conversation_id uuid not null,
  source_revision integer not null check (source_revision > 0),
  channel text not null check (channel in ('voice','messenger')),
  engine_contract_digest text not null check (engine_contract_digest = '3f40b27c7fb38a06440a47281f46446cfe7bbaebc75fd913fe177ea5f006765a'),
  projection jsonb not null check (jsonb_typeof(projection) = 'object' and octet_length(projection::text) <= 65536),
  primary key (account_id, location_id, conversation_id)
);
alter table public.clinic_conversation_intelligence_preview enable row level security;
revoke all on public.clinic_conversation_intelligence_preview from public, anon, authenticated, service_role;
grant select on public.clinic_conversation_intelligence_preview to service_role;
-- No authenticated table access, no RLS policies granting staff direct access,
-- no write grants to app roles and no producer. Server read route checks membership.
commit;
