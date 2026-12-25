-- Apply after clinic-recovery-decisions.sql.
-- Durable internal review task, not proof of staff notification or medical triage.
create table if not exists public.clinic_recovery_urgent_reviews (
 lifecycle_id uuid primary key references public.clinic_missed_call_lifecycle(id),
 first_revision bigint not null,
 latest_revision bigint not null check(latest_revision>=first_revision),
 state text not null default 'pending' check(state in ('pending','acknowledged')),
 created_at timestamptz not null default now(),
 updated_at timestamptz not null default now(),
 foreign key(lifecycle_id,first_revision) references public.clinic_recovery_decisions(lifecycle_id,revision),
 foreign key(lifecycle_id,latest_revision) references public.clinic_recovery_decisions(lifecycle_id,revision)
);
alter table public.clinic_recovery_urgent_reviews enable row level security;
revoke all on public.clinic_recovery_urgent_reviews from public,anon,authenticated;
grant select,insert,update on public.clinic_recovery_urgent_reviews to service_role;
-- Persist trusted urgency in the same transaction as its decision, independently
-- of SMS eligibility. Unverified urgency remains in the evaluation review state.
create or replace function public.capture_clinic_recovery_urgency()
returns trigger language plpgsql security invoker set search_path='' as $$
begin
 if new.decision->'urgentStaffReview'='true'::jsonb
 and new.decision->'unverifiedUrgency'='false'::jsonb then
 insert into public.clinic_recovery_urgent_reviews as u(lifecycle_id,first_revision,latest_revision)
 values(new.lifecycle_id,new.revision,new.revision)
 on conflict(lifecycle_id) do update set latest_revision=excluded.latest_revision,
 state='pending',updated_at=clock_timestamp()
 where excluded.latest_revision>u.latest_revision;
 end if;
 return new;
end;
$$;
revoke all on function public.capture_clinic_recovery_urgency() from public,anon,authenticated;
grant execute on function public.capture_clinic_recovery_urgency() to service_role;
drop trigger if exists capture_clinic_recovery_urgency on public.clinic_recovery_decisions;
create trigger capture_clinic_recovery_urgency after insert on public.clinic_recovery_decisions
for each row execute function public.capture_clinic_recovery_urgency();
