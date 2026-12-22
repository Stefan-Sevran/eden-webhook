-- Development migration: apply only after staged verification. The durable
-- Messenger turn is the outbox; no patient text or contact is copied to email.
create index if not exists clinic_messenger_urgent_recovery_idx
  on public.clinic_messenger_turns (updated_at)
  where draft ? 'urgentRecovery' and not (draft ? 'urgentRecoveryDone');

create or replace function public.recover_urgent_messenger_handoffs(batch_size integer default 20)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare t record; recipient text; recovered integer:=0; completed integer:=0; pending integer; exhausted integer;
begin
  for t in
    select turn.event_key,turn.case_key,turn.draft,loc.id as location_id,loc.account_id,loc.alert_email
    from public.clinic_messenger_turns turn
    join public.clinic_locations loc on loc.id::text=turn.draft->'urgentRecovery'->>'locationId'
      and loc.account_id::text=turn.draft->'urgentRecovery'->>'accountId'
    where turn.draft ? 'urgentRecovery' and not (turn.draft ? 'urgentRecoveryDone')
      and turn.draft->>'urgentSafetyAlert'='true'
      and turn.case_key ~ '^[a-f0-9]{64}$'
      and turn.draft->'urgentRecovery'->>'pageId' ~ '^[0-9]{5,30}$'
      and turn.draft->'urgentRecovery'->>'senderId' ~ '^[0-9]{5,30}$'
      and turn.updated_at <= now()-interval '30 seconds'
    order by turn.updated_at,turn.event_key
    limit least(greatest(batch_size,1),100)
    for update of turn skip locked
  loop
    recipient:=nullif(btrim(t.alert_email),'');
    insert into public.clinic_outcomes(event_key,clinic_id,account_id,location_id,channel,kind,status,summary,details,notify_to,notification_state)
    values(t.case_key,t.location_id::text,t.account_id,t.location_id,'facebook_messenger','inquiry.followup_needed','NEEDS_STAFF',
      'Urgent safety concern · review Messenger now',
      jsonb_build_object('pageId',t.draft->'urgentRecovery'->>'pageId','senderId',t.draft->'urgentRecovery'->>'senderId',
        'replyLanguage',t.draft->>'replyLanguage','urgentSafetyAlert',true,'messengerRequestAction','urgent_safety_review'),
      recipient,case when recipient is null then 'not_configured' else 'pending' end)
    on conflict(event_key) do nothing;
    if found then recovered:=recovered+1; end if;
    -- Never mark a mismatched existing case complete.
    if exists(select 1 from public.clinic_outcomes o where o.event_key=t.case_key and o.account_id=t.account_id
       and o.location_id=t.location_id and o.kind='inquiry.followup_needed' and o.details->>'urgentSafetyAlert'='true'
       and o.details->>'pageId'=t.draft->'urgentRecovery'->>'pageId'
       and o.details->>'senderId'=t.draft->'urgentRecovery'->>'senderId') then
      update public.clinic_messenger_turns set draft=draft||jsonb_build_object('urgentRecoveryDone',true)
        where event_key=t.event_key;
      completed:=completed+1;
    end if;
  end loop;
  select count(*) into pending from public.clinic_messenger_turns
    where draft ? 'urgentRecovery' and not (draft ? 'urgentRecoveryDone') and updated_at<=now()-interval '30 seconds';
  select count(*) into exhausted from public.clinic_outcomes
    where details->>'urgentSafetyAlert'='true' and notification_state<>'sent'
    and (notification_attempts>=10 or notification_state='not_configured');
  return jsonb_build_object('recovered',recovered,'completed',completed,'pending',pending,'unalerted',exhausted);
end; $$;
revoke all on function public.recover_urgent_messenger_handoffs(integer) from public,anon,authenticated;
grant execute on function public.recover_urgent_messenger_handoffs(integer) to service_role;

-- Keep retry attempts durable and spaced. A stale in-flight claim is recoverable.
create or replace function public.claim_clinic_notifications(batch_size integer default 10)
returns setof public.clinic_outcomes language sql security invoker set search_path='' as $$
  update public.clinic_outcomes as outcome
  set notification_state='sending',notification_claimed_at=now(),notification_attempts=outcome.notification_attempts+1
  where outcome.event_key in (
    select candidate.event_key from public.clinic_outcomes candidate
    where candidate.notify_to is not null and candidate.notification_attempts<10 and (
      candidate.notification_state='pending' or
      (candidate.notification_state='retry' and candidate.notification_claimed_at<=now()-interval '60 seconds') or
      (candidate.notification_state='sending' and candidate.notification_claimed_at<=now()-interval '5 minutes'))
    order by (candidate.details->>'urgentSafetyAlert'='true') desc nulls last,candidate.occurred_at
    limit least(greatest(batch_size,1),20) for update skip locked)
  returning outcome.*;
$$;
revoke all on function public.claim_clinic_notifications(integer) from public,anon,authenticated;
grant execute on function public.claim_clinic_notifications(integer) to service_role;
