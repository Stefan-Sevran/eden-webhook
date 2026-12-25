-- ECI v1 voice evidence store. Apply after clinic-missed-call-lifecycle.sql.
-- Evidence is a semantic assertion, not authorization to perform an action.
create table if not exists public.clinic_eci_voice_evidence (
 id uuid primary key default gen_random_uuid(),
 lifecycle_id uuid not null references public.clinic_missed_call_lifecycle(id),
 source_event_key text not null check(length(btrim(source_event_key)) between 1 and 200),
 interpreter_version text not null check(length(btrim(interpreter_version)) between 1 and 100),
 evidence_reference text not null check(length(btrim(evidence_reference)) between 1 and 200),
 outcome jsonb not null check(jsonb_typeof(outcome)='object' and outcome ?& array['reviewed','resolved','urgent','outstandingIntent','declined','callbackRequested'] and (outcome - array['reviewed','resolved','urgent','outstandingIntent','declined','callbackRequested'])='{}'::jsonb
 and jsonb_typeof(outcome->'reviewed') in ('boolean','null')
 and jsonb_typeof(outcome->'resolved') in ('boolean','null')
 and jsonb_typeof(outcome->'urgent') in ('boolean','null')
 and jsonb_typeof(outcome->'outstandingIntent') in ('boolean','null')
 and jsonb_typeof(outcome->'declined') in ('boolean','null')
 and jsonb_typeof(outcome->'callbackRequested') in ('boolean','null')),
 recorded_at timestamptz not null default now(),
 unique(lifecycle_id,source_event_key,interpreter_version)
);
alter table public.clinic_eci_voice_evidence enable row level security;
revoke all on public.clinic_eci_voice_evidence from public,anon,authenticated;
grant select,insert on public.clinic_eci_voice_evidence to service_role;
create or replace function public.record_eci_voice_evidence(
 p_account uuid,p_location uuid,p_root text,p_conversation text,
 p_event text,p_version text,p_reference text,p_outcome jsonb
) returns uuid language sql security invoker set search_path='' as $$
 insert into public.clinic_eci_voice_evidence(lifecycle_id,source_event_key,interpreter_version,evidence_reference,outcome)
 select l.id,p_event,p_version,p_reference,p_outcome
 from public.clinic_missed_call_lifecycle l
 where l.account_id=p_account and l.location_id=p_location
 and l.root_call_sid=p_root and l.conversation_id=p_conversation
 and l.ai_call_sid is not null
 on conflict(lifecycle_id,source_event_key,interpreter_version) do nothing
 returning id;
$$;
revoke all on function public.record_eci_voice_evidence(uuid,uuid,text,text,text,text,text,jsonb) from public,anon,authenticated;
grant execute on function public.record_eci_voice_evidence(uuid,uuid,text,text,text,text,text,jsonb) to service_role;
