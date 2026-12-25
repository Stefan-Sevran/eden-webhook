-- Apply after clinic-recovery-jobs.sql. Decisions are previews, not action grants.
create table if not exists public.clinic_recovery_decisions (
 lifecycle_id uuid not null references public.clinic_missed_call_lifecycle(id),
 revision bigint not null check(revision>0),
 evaluator_version text not null check(length(btrim(evaluator_version)) between 1 and 100),
 decision jsonb not null check(jsonb_typeof(decision)='object'
 and coalesce(decision->'sms'->>'decision' in ('send','skip','hold'),false)
 and coalesce(length(btrim(decision->'sms'->>'reason')) between 1 and 200,false)
 and coalesce(jsonb_typeof(decision->'urgentStaffReview')='boolean',false)
 and coalesce(jsonb_typeof(decision->'unverifiedUrgency')='boolean',false)),
 recorded_at timestamptz not null default now(),
 primary key(lifecycle_id,revision)
);
alter table public.clinic_recovery_decisions enable row level security;
revoke all on public.clinic_recovery_decisions from public,anon,authenticated;
grant select,insert on public.clinic_recovery_decisions to service_role;
-- Lock current job, persist decision and complete evaluation in one transaction.
create or replace function public.record_clinic_recovery_decision(
 p_lifecycle uuid,p_revision bigint,p_token uuid,p_version text,p_decision jsonb)
returns boolean language plpgsql security invoker set search_path='' as $$
declare v_state text;
begin
 perform 1 from public.clinic_recovery_jobs j
 where j.lifecycle_id=p_lifecycle and j.revision=p_revision and j.lease_token=p_token
 and j.state='processing' and j.lease_until>clock_timestamp()
 for update;
 if not found then return false; end if;
 v_state:=case when p_decision->'sms'->>'decision'='hold'
 or p_decision->'urgentStaffReview'='true'::jsonb
 or p_decision->'unverifiedUrgency'='true'::jsonb then 'review' else 'done' end;
 insert into public.clinic_recovery_decisions(lifecycle_id,revision,evaluator_version,decision)
 values(p_lifecycle,p_revision,p_version,p_decision);
 update public.clinic_recovery_jobs set state=v_state,lease_token=null,lease_until=null,updated_at=clock_timestamp()
 where lifecycle_id=p_lifecycle and revision=p_revision;
 return true;
end;
$$;
revoke all on function public.record_clinic_recovery_decision(uuid,bigint,uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.record_clinic_recovery_decision(uuid,bigint,uuid,text,jsonb) to service_role;
