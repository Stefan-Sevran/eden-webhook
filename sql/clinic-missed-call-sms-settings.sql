-- Apply after clinic-tenancy.sql. No automatic activation or seed records.
create table if not exists public.clinic_missed_call_sms_settings (
 account_id uuid not null,
 location_id uuid not null,
 enabled boolean not null default false,
 country text not null check (country in ('TH','PH')),
 approved_clinic_name text not null check (approved_clinic_name ~ '^[A-Za-z0-9 .&''()-]{1,60}$' and approved_clinic_name = btrim(approved_clinic_name) and length(approved_clinic_name)>0),
 template_version text not null check (template_version in ('TH-v1','PH-v1')),
 approval_reference text,
 approved_until timestamptz,
 updated_at timestamptz not null default now(),
 primary key(account_id,location_id),
 foreign key(location_id,account_id) references public.clinic_locations(id,account_id),
 check ((country='TH' and template_version='TH-v1') or (country='PH' and template_version='PH-v1')),
 check (not enabled or (approval_reference is not null and length(btrim(approval_reference))>0 and approved_until is not null))
);
alter table public.clinic_missed_call_sms_settings enable row level security;
revoke all on public.clinic_missed_call_sms_settings from public,anon,authenticated;
grant select,insert,update on public.clinic_missed_call_sms_settings to service_role;
-- Runtime must check approval expiry, market enablement and current permissions
-- immediately before submission. Approval references require operator verification.
