-- Explicit opt-in operator alert, separate from email delivery and patient
-- acknowledgment. Only an opaque incident key leaves the clinic database.
alter table public.clinic_outcomes
  add column if not exists urgent_ops_state text,
  add column if not exists urgent_ops_claimed_at timestamptz,
  add column if not exists urgent_ops_claim_token uuid,
  add column if not exists urgent_ops_attempts integer not null default 0,
  add column if not exists urgent_ops_accepted_at timestamptz;
create index if not exists clinic_outcomes_urgent_ops_idx on public.clinic_outcomes(occurred_at)
  where details->>'urgentSafetyAlert'='true' and urgent_ops_accepted_at is null;
create or replace function public.claim_urgent_ops_escalations(batch_size integer default 10)
returns table(incident_key text, claim_token uuid) language sql security invoker set search_path='' as $$
  update public.clinic_outcomes as o set urgent_ops_state='sending',urgent_ops_claimed_at=now(),
      urgent_ops_claim_token=gen_random_uuid(),urgent_ops_attempts=o.urgent_ops_attempts+1
  where o.event_key in (
    select c.event_key from public.clinic_outcomes c
    where c.details->>'urgentSafetyAlert'='true' and c.notification_state<>'sent'
      and (c.notification_attempts>0 and c.notification_state='retry' or c.notification_state='not_configured'
         or c.occurred_at<=now()-interval '2 minutes')
      and c.urgent_ops_accepted_at is null and
      (c.urgent_ops_state is null or (c.urgent_ops_state='retry' and c.urgent_ops_claimed_at<=now()-interval '60 seconds')
       or (c.urgent_ops_state='sending' and c.urgent_ops_claimed_at<=now()-interval '5 minutes'))
    order by c.occurred_at limit least(greatest(batch_size,1),20) for update skip locked
  ) returning o.event_key,o.urgent_ops_claim_token;
$$;
create or replace function public.finish_urgent_ops_escalation(target_event text,target_claim uuid,accepted boolean)
returns boolean language plpgsql security invoker set search_path='' as $$
begin
  update public.clinic_outcomes set urgent_ops_state=case when accepted then 'accepted' else 'retry' end,
    urgent_ops_accepted_at=case when accepted then now() else null end
    where event_key=target_event and urgent_ops_claim_token=target_claim and urgent_ops_state='sending';
  return found;
end; $$;
revoke all on function public.claim_urgent_ops_escalations(integer) from public,anon,authenticated;
revoke all on function public.finish_urgent_ops_escalation(text,uuid,boolean) from public,anon,authenticated;
grant execute on function public.claim_urgent_ops_escalations(integer) to service_role;
grant execute on function public.finish_urgent_ops_escalation(text,uuid,boolean) to service_role;
