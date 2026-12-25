-- Apply after clinic-recovery-jobs.sql.
-- Trusted adapters must authenticate and correlate provider events before calling.
create table if not exists public.clinic_recovery_event_receipts (
 lifecycle_id uuid not null references public.clinic_missed_call_lifecycle(id),
 source text not null check(source in ('twilio','elevenlabs','eci','booking','permission')),
 event_key text not null check(length(btrim(event_key)) between 1 and 200),
 evidence_digest text not null check(evidence_digest ~ '^[0-9a-f]{64}$'),
 received_at timestamptz not null default now(),
 primary key(lifecycle_id,source,event_key)
);
alter table public.clinic_recovery_event_receipts enable row level security;
revoke all on public.clinic_recovery_event_receipts from public,anon,authenticated;
grant select,insert on public.clinic_recovery_event_receipts to service_role;
-- Receipt and queue revision are committed together. Evidence must already be
-- durable, or written in the same transaction by the trusted adapter.
create or replace function public.ingest_clinic_recovery_event(
 p_account uuid,p_location uuid,p_root text,p_source text,p_event text,p_digest text)
returns text language plpgsql security invoker set search_path='' as $$
declare v_id uuid; v_inserted uuid; v_digest text;
begin
 select l.id into v_id from public.clinic_missed_call_lifecycle l
 where l.account_id=p_account and l.location_id=p_location and l.root_call_sid=p_root;
 if v_id is null then return 'unknown_call'; end if;
 insert into public.clinic_recovery_event_receipts(lifecycle_id,source,event_key,evidence_digest)
 values(v_id,p_source,p_event,p_digest)
 on conflict(lifecycle_id,source,event_key) do nothing returning lifecycle_id into v_inserted;
 if v_inserted is null then
 select r.evidence_digest into v_digest from public.clinic_recovery_event_receipts r
 where r.lifecycle_id=v_id and r.source=p_source and r.event_key=p_event;
 if v_digest=p_digest then return 'duplicate'; end if;
 return 'conflict';
 end if;
 perform public.enqueue_clinic_recovery_job(p_account,p_location,p_root);
 return 'queued';
end;
$$;
revoke all on function public.ingest_clinic_recovery_event(uuid,uuid,text,text,text,text) from public,anon,authenticated;
grant execute on function public.ingest_clinic_recovery_event(uuid,uuid,text,text,text,text) to service_role;
