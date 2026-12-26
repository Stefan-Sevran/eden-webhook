-- SMS5E.6: additive, isolated direct-stream evidence. Do not deploy yet.
-- Existing PSTN lifecycle records and routing are deliberately untouched.
create table if not exists public.clinic_missed_call_direct_identity (
 id uuid primary key default gen_random_uuid(),
 account_id uuid not null,
 location_id uuid not null,
 twilio_account_sid text not null check (twilio_account_sid ~ '^AC[0-9a-f]{32}$'),
 root_call_sid text not null unique check (root_call_sid ~ '^CA[0-9a-f]{32}$'),
 caller text not null check (caller ~ '^\+[1-9][0-9]{7,14}$'),
 ingress_number text not null check (ingress_number ~ '^\+[1-9][0-9]{7,14}$'),
 agent_id text not null check (agent_id ~ '^agent_[a-zA-Z0-9_-]{8,100}$'),
 registration_state text not null default 'claimed'
   check (registration_state in ('claimed','registered','rejected','unknown')),
 stream_sid text unique check (stream_sid ~ '^MZ[0-9a-f]{32}$'),
 conversation_id text unique check (conversation_id ~ '^conv_[a-zA-Z0-9_-]{8,115}$'),
 conflicted boolean not null default false,
 created_at timestamptz not null default now(),
 updated_at timestamptz not null default now(),
 foreign key(location_id,account_id) references public.clinic_locations(id,account_id),
 check (caller <> ingress_number),
 check ((stream_sid is null) = (conversation_id is null)),
 check (stream_sid is null or registration_state = 'registered'),
 check (not conflicted or registration_state = 'registered')
);
alter table public.clinic_missed_call_direct_identity enable row level security;
revoke all on public.clinic_missed_call_direct_identity from public,anon,authenticated,service_role;
grant select,insert on public.clinic_missed_call_direct_identity to service_role;
grant update(registration_state,stream_sid,conversation_id,conflicted,updated_at)
 on public.clinic_missed_call_direct_identity to service_role;

-- Trusted backend calls only, after independent signature and route validation.
-- Serialize the short identity-binding operation; no network inside the lock.
-- The global uniqueness constraints provide a second line of defense.
create or replace function public.observe_missed_call_direct_identity(
 p_account uuid,p_location uuid,p_twilio text,p_root text,p_caller text,
 p_ingress text,p_agent text,p_stream text,p_conversation text
) returns text language plpgsql security invoker set search_path='' as $$
declare r public.clinic_missed_call_direct_identity%rowtype;
begin
 if p_stream is null or p_stream !~ '^MZ[0-9a-f]{32}$'
 or p_conversation is null or p_conversation !~ '^conv_[a-zA-Z0-9_-]{8,115}$'
 then return 'hold'; end if;
 perform pg_catalog.pg_advisory_xact_lock(56006,1);
 select * into r from public.clinic_missed_call_direct_identity
 where account_id=p_account and location_id=p_location and twilio_account_sid=p_twilio
 and root_call_sid=p_root and caller=p_caller and ingress_number=p_ingress and agent_id=p_agent
 for update;
 if not found or r.registration_state <> 'registered' then return 'hold'; end if;
 if r.conflicted then return 'conflict'; end if;
 if (r.stream_sid is not null and (r.stream_sid<>p_stream or r.conversation_id<>p_conversation))
 or exists(select 1 from public.clinic_missed_call_direct_identity
           where id<>r.id and (stream_sid=p_stream or conversation_id=p_conversation))
 then
   -- Never mutate or disclose another tenant/location/provider account.
   -- Within the exact trusted scope, invalidate both conflicting bindings.
   update public.clinic_missed_call_direct_identity set conflicted=true,updated_at=now()
   where account_id=p_account and location_id=p_location and twilio_account_sid=p_twilio
   and registration_state='registered'
   and (id=r.id or stream_sid=p_stream or conversation_id=p_conversation);
   return 'conflict';
 end if;
 if r.stream_sid is not null then return 'replay'; end if;
 begin
   update public.clinic_missed_call_direct_identity
   set stream_sid=p_stream,conversation_id=p_conversation,updated_at=now() where id=r.id;
 exception when unique_violation then
   -- Also fail closed if an out-of-band writer races the trusted function.
   update public.clinic_missed_call_direct_identity set conflicted=true,updated_at=now() where id=r.id;
   return 'conflict';
 end;
 return 'matched';
end;
$$;
revoke all on function public.observe_missed_call_direct_identity(uuid,uuid,text,text,text,text,text,text,text)
 from public,anon,authenticated,service_role;
grant execute on function public.observe_missed_call_direct_identity(uuid,uuid,text,text,text,text,text,text,text)
 to service_role;
