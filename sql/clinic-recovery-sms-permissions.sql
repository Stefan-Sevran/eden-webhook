-- Draft migration after clinic-tenancy.sql. No permission is inferred or seeded.
-- Permission is location-specific and purpose-specific; suppression is account-wide.
create table if not exists public.clinic_recovery_sms_permissions (
 account_id uuid not null,
 location_id uuid not null,
 phone text not null check (phone ~ '^\+[1-9][0-9]{7,14}$'),
 permitted boolean not null default false,
 evidence_reference text not null check (length(btrim(evidence_reference)) between 1 and 200),
 recorded_at timestamptz not null default now(),
 valid_until timestamptz,
 primary key(account_id,location_id,phone),
 foreign key(location_id,account_id) references public.clinic_locations(id,account_id),
 check (not permitted or (valid_until is not null and valid_until > recorded_at))
);
create table if not exists public.clinic_recovery_sms_suppressions (
 account_id uuid not null references public.clinic_accounts(id),
 phone text not null check (phone ~ '^\+[1-9][0-9]{7,14}$'),
 evidence_reference text not null check (length(btrim(evidence_reference)) between 1 and 200),
 recorded_at timestamptz not null default now(),
 primary key(account_id,phone)
);
alter table public.clinic_recovery_sms_permissions enable row level security;
alter table public.clinic_recovery_sms_suppressions enable row level security;
revoke all on public.clinic_recovery_sms_permissions,public.clinic_recovery_sms_suppressions from public,anon,authenticated;
grant select,insert,update on public.clinic_recovery_sms_permissions to service_role;
grant select,insert on public.clinic_recovery_sms_suppressions to service_role;
-- Suppression takes precedence over permission. No automatic removal.
-- Only trusted administrative ingestion may establish permission; a call,
-- transcript, or model output is not permission evidence.
-- Read both records successfully and recheck immediately before submission.
