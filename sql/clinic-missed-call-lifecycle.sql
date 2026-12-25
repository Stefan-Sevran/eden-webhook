-- Draft lifecycle schema; apply only in isolated tests/staging after review.
create table if not exists public.clinic_missed_call_lifecycle (
 id uuid primary key default gen_random_uuid(),
 account_id uuid not null,
 location_id uuid not null,
 twilio_account_sid text not null check (twilio_account_sid ~ '^AC[0-9a-fA-F]{32}$'),
 root_call_sid text not null unique check (root_call_sid ~ '^CA[0-9a-fA-F]{32}$'),
 ai_call_sid text unique check (ai_call_sid ~ '^CA[0-9a-fA-F]{32}$'),
 caller text not null check (caller ~ '^\+[1-9][0-9]{7,14}$'),
 ingress_number text not null check (ingress_number ~ '^\+[1-9][0-9]{7,14}$'),
 ai_number text not null check (ai_number ~ '^\+[1-9][0-9]{7,14}$'),
 agent_id text not null check (agent_id ~ '^agent_[a-zA-Z0-9_-]{8,100}$'),
 conversation_id text unique check (conversation_id ~ '^[a-zA-Z0-9_-]{4,120}$'),
 created_at timestamptz not null default now(),
 updated_at timestamptz not null default now(),
 foreign key (location_id,account_id) references public.clinic_locations(id,account_id),
 check (ai_call_sid is null or ai_call_sid <> root_call_sid),
 check (conversation_id is null or ai_call_sid is not null)
);
alter table public.clinic_missed_call_lifecycle enable row level security;
revoke all on public.clinic_missed_call_lifecycle from public,anon,authenticated;
grant select,insert on public.clinic_missed_call_lifecycle to service_role;
grant update(ai_call_sid,conversation_id,updated_at) on public.clinic_missed_call_lifecycle to service_role;
-- Backend must authenticate events before invoking these compare-and-set operations.
create or replace function public.bind_missed_call_ai_leg(p_account uuid,p_location uuid,p_root text,p_leg text)
returns uuid language sql security invoker set search_path='' as $$
 update public.clinic_missed_call_lifecycle set ai_call_sid=p_leg,updated_at=now()
 where account_id=p_account and location_id=p_location and root_call_sid=p_root
 and p_leg is not null and (ai_call_sid is null or ai_call_sid=p_leg)
 returning id;
$$;
create or replace function public.bind_missed_call_conversation(p_account uuid,p_location uuid,p_root text,p_leg text,p_conversation text)
returns uuid language sql security invoker set search_path='' as $$
 update public.clinic_missed_call_lifecycle set conversation_id=p_conversation,updated_at=now()
 where account_id=p_account and location_id=p_location and root_call_sid=p_root
 and ai_call_sid=p_leg and p_conversation is not null
 and (conversation_id is null or conversation_id=p_conversation)
 returning id;
$$;
revoke all on function public.bind_missed_call_ai_leg(uuid,uuid,text,text) from public,anon,authenticated;
revoke all on function public.bind_missed_call_conversation(uuid,uuid,text,text,text) from public,anon,authenticated;
grant execute on function public.bind_missed_call_ai_leg(uuid,uuid,text,text) to service_role;
grant execute on function public.bind_missed_call_conversation(uuid,uuid,text,text,text) to service_role;
