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


-- Claim one due job or recover an expired evaluation lease atomically.
-- Exhausted jobs are handled by the separate retry/review transition.
create or replace function public.claim_clinic_recovery_job(p_lease_seconds integer default 60,p_max_attempts integer default 5)
returns table(lifecycle_id uuid,revision bigint,lease_token uuid,lease_until timestamptz,attempts integer,account_id uuid,location_id uuid,root_call_sid text)
language sql security invoker set search_path='' as $$
 with candidate as (
 select j.lifecycle_id from public.clinic_recovery_jobs j
 where p_lease_seconds between 10 and 300 and p_max_attempts between 1 and 20
 and j.attempts<p_max_attempts
 and ((j.state='pending' and j.available_at<=now()) or
 (j.state='processing' and j.lease_until<=now()))
 order by case when j.state='processing' then j.lease_until else j.available_at end,j.lifecycle_id
 limit 1 for update skip locked
 ), claimed as (
 update public.clinic_recovery_jobs j set state='processing',
 lease_token=gen_random_uuid(),lease_until=now()+make_interval(secs=>p_lease_seconds),
 attempts=j.attempts+1,updated_at=now()
 from candidate c where j.lifecycle_id=c.lifecycle_id
 returning j.lifecycle_id,j.revision,j.lease_token,j.lease_until,j.attempts
 )
 select c.lifecycle_id,c.revision,c.lease_token,c.lease_until,c.attempts,l.account_id,l.location_id,l.root_call_sid
 from claimed c join public.clinic_missed_call_lifecycle l on l.id=c.lifecycle_id;
$$;
revoke all on function public.claim_clinic_recovery_job(integer,integer) from public,anon,authenticated;
grant execute on function public.claim_clinic_recovery_job(integer,integer) to service_role;


-- Only the current, unexpired evaluation owner can finish or defer a job.
create or replace function public.finish_clinic_recovery_job(
 p_lifecycle uuid,p_revision bigint,p_token uuid,p_result text,
 p_retry_seconds integer default 30,p_max_attempts integer default 5)
returns boolean language sql security invoker set search_path='' as $$
 with changed as (
 update public.clinic_recovery_jobs j set
 state=case when p_result='retry' then case when j.attempts>=p_max_attempts then 'review' else 'pending' end else p_result end,
 available_at=case when p_result='retry' then now()+make_interval(secs=>p_retry_seconds) else now() end,
 lease_token=null,lease_until=null,updated_at=now()
 where j.lifecycle_id=p_lifecycle and j.revision=p_revision and j.lease_token=p_token
 and j.state='processing' and j.lease_until>now()
 and p_result in ('done','review','retry')
 and p_retry_seconds between 1 and 3600 and p_max_attempts between 1 and 20
 returning j.lifecycle_id
 ) select exists(select 1 from changed);
$$;
-- Recover exhausted jobs even when the last worker crashed before finishing.
create or replace function public.review_exhausted_clinic_recovery_jobs(p_max_attempts integer default 5)
returns bigint language sql security invoker set search_path='' as $$
 with changed as (
 update public.clinic_recovery_jobs j set state='review',lease_token=null,lease_until=null,updated_at=now()
 where p_max_attempts between 1 and 20 and j.attempts>=p_max_attempts
 and ((j.state='processing' and j.lease_until<=now()) or (j.state='pending' and j.available_at<=now()))
 returning j.lifecycle_id
 ) select count(*) from changed;
$$;
revoke all on function public.finish_clinic_recovery_job(uuid,bigint,uuid,text,integer,integer) from public,anon,authenticated;
grant execute on function public.finish_clinic_recovery_job(uuid,bigint,uuid,text,integer,integer) to service_role;
revoke all on function public.review_exhausted_clinic_recovery_jobs(integer) from public,anon,authenticated;
grant execute on function public.review_exhausted_clinic_recovery_jobs(integer) to service_role;
