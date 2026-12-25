-- Apply after clinic-missed-call-lifecycle.sql.
-- Queue claims authorize evidence evaluation only, never SMS transmission.
create table if not exists public.clinic_recovery_jobs (
 lifecycle_id uuid primary key references public.clinic_missed_call_lifecycle(id),
 revision bigint not null default 1 check(revision>0),
 state text not null default 'pending' check(state in ('pending','processing','done','review')),
 available_at timestamptz not null default now(),
 lease_token uuid,
 lease_until timestamptz,
 attempts integer not null default 0 check(attempts>=0),
 updated_at timestamptz not null default now(),
 check ((state='processing' and lease_token is not null and lease_until is not null) or
 (state<>'processing' and lease_token is null and lease_until is null))
);
create index if not exists clinic_recovery_jobs_due_idx on public.clinic_recovery_jobs(state,available_at,lease_until);
alter table public.clinic_recovery_jobs enable row level security;
revoke all on public.clinic_recovery_jobs from public,anon,authenticated;
grant select,insert,update on public.clinic_recovery_jobs to service_role;
-- Trusted event ingestion must deduplicate source events before enqueueing.
-- New evidence invalidates any outstanding evaluation lease.
create or replace function public.enqueue_clinic_recovery_job(p_account uuid,p_location uuid,p_root text)
returns bigint language sql security invoker set search_path='' as $$
 insert into public.clinic_recovery_jobs as j(lifecycle_id)
 select id from public.clinic_missed_call_lifecycle
 where account_id=p_account and location_id=p_location and root_call_sid=p_root
 on conflict(lifecycle_id) do update set revision=j.revision+1,state='pending',
 available_at=now(),lease_token=null,lease_until=null,attempts=0,updated_at=now()
 returning revision;
$$;
revoke all on function public.enqueue_clinic_recovery_job(uuid,uuid,text) from public,anon,authenticated;
grant execute on function public.enqueue_clinic_recovery_job(uuid,uuid,text) to service_role;
