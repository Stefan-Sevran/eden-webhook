-- SMS5E.7 draft integration, isolated tests only. Apply after lifecycle,
-- direct-identity, booking-links and ECI voice-evidence schemas.
begin;
alter table public.clinic_missed_call_lifecycle
 add column if not exists direct_identity_id uuid references public.clinic_missed_call_direct_identity(id);
create unique index if not exists clinic_missed_call_lifecycle_direct_id_idx
 on public.clinic_missed_call_lifecycle(direct_identity_id);

-- Replace only the legacy check that required every conversation to have a
-- child leg. Keep all other lifecycle constraints intact.
do $$
declare c record;
begin
 for c in select conname from pg_catalog.pg_constraint
 where conrelid='public.clinic_missed_call_lifecycle'::regclass and contype='c'
 and pg_catalog.pg_get_expr(conbin,conrelid)='((conversation_id IS NULL) OR (ai_call_sid IS NOT NULL))'
 loop
   execute format('alter table public.clinic_missed_call_lifecycle drop constraint %I', c.conname);
 end loop;
 if not exists(select 1 from pg_catalog.pg_constraint where conrelid='public.clinic_missed_call_lifecycle'::regclass
 and conname='missed_call_lifecycle_connection_shape') then
 alter table public.clinic_missed_call_lifecycle add constraint missed_call_lifecycle_connection_shape
 check ((direct_identity_id is null and (conversation_id is null or ai_call_sid is not null))
 or (direct_identity_id is not null and ai_call_sid is null and ai_number=ingress_number));
 end if;
end $$;
revoke all on public.clinic_missed_call_lifecycle from public,anon,authenticated,service_role;
grant select,insert on public.clinic_missed_call_lifecycle to service_role;
grant update(ai_call_sid,conversation_id,updated_at) on public.clinic_missed_call_lifecycle to service_role;

-- All direct roots reserve the canonical lifecycle row atomically at claim.
-- One short lock also coordinates PSTN child/root changes with direct roots.
-- Global root uniqueness and global conversation uniqueness are still enforced
-- by the original lifecycle constraints, including concurrent transactions.
create or replace function public.guard_missed_call_direct_lifecycle()
returns trigger language plpgsql security invoker set search_path='' as $$
declare d public.clinic_missed_call_direct_identity%rowtype;
begin
 perform pg_catalog.pg_advisory_xact_lock(56006,1);
 if tg_op='UPDATE' and new.direct_identity_id is distinct from old.direct_identity_id then
   raise exception 'Lifecycle connection mode is immutable' using errcode='23514';
 end if;
 if new.direct_identity_id is not null then
   select * into d from public.clinic_missed_call_direct_identity where id=new.direct_identity_id;
   if not found or (new.account_id,new.location_id,new.twilio_account_sid,new.root_call_sid,
        new.caller,new.ingress_number,new.agent_id) is distinct from
        (d.account_id,d.location_id,d.twilio_account_sid,d.root_call_sid,d.caller,d.ingress_number,d.agent_id)
      or new.ai_call_sid is not null or new.ai_number<>new.ingress_number
      or new.conversation_id is distinct from d.conversation_id then
     raise exception 'Direct lifecycle binding mismatch' using errcode='23514';
   end if;
   if exists(select 1 from public.clinic_missed_call_lifecycle
       where ai_call_sid=new.root_call_sid and id<>new.id) then
     raise exception 'Direct root already used as PSTN leg' using errcode='23505';
   end if;
 elsif new.ai_call_sid is not null and exists(select 1 from public.clinic_missed_call_lifecycle
       where root_call_sid=new.ai_call_sid and direct_identity_id is not null and id<>new.id) then
   raise exception 'PSTN leg already used as direct root' using errcode='23505';
 end if;
 return new;
end $$;
revoke all on function public.guard_missed_call_direct_lifecycle() from public,anon,authenticated,service_role;
grant execute on function public.guard_missed_call_direct_lifecycle() to service_role;
drop trigger if exists guard_missed_call_direct_lifecycle on public.clinic_missed_call_lifecycle;
create trigger guard_missed_call_direct_lifecycle before insert or update on public.clinic_missed_call_lifecycle
 for each row execute function public.guard_missed_call_direct_lifecycle();

create or replace function public.sync_missed_call_direct_lifecycle()
returns trigger language plpgsql security invoker set search_path='' as $$
begin
 if tg_op='INSERT' then
   insert into public.clinic_missed_call_lifecycle
     (account_id,location_id,twilio_account_sid,root_call_sid,caller,ingress_number,ai_number,agent_id,direct_identity_id,conversation_id)
   values(new.account_id,new.location_id,new.twilio_account_sid,new.root_call_sid,new.caller,new.ingress_number,
     new.ingress_number,new.agent_id,new.id,new.conversation_id);
 elsif new.conversation_id is distinct from old.conversation_id then
   update public.clinic_missed_call_lifecycle set conversation_id=new.conversation_id,updated_at=now()
     where direct_identity_id=new.id;
   if not found then raise exception 'Direct lifecycle reservation missing' using errcode='23514'; end if;
 end if;
 return new;
end $$;
revoke all on function public.sync_missed_call_direct_lifecycle() from public,anon,authenticated,service_role;
grant execute on function public.sync_missed_call_direct_lifecycle() to service_role;
drop trigger if exists sync_missed_call_direct_lifecycle on public.clinic_missed_call_direct_identity;
create trigger sync_missed_call_direct_lifecycle after insert or update of conversation_id
 on public.clinic_missed_call_direct_identity for each row execute function public.sync_missed_call_direct_lifecycle();

-- Existing direct records (if any) are reserved under the same checks.
-- A collision aborts the migration rather than overwriting a PSTN record.
insert into public.clinic_missed_call_lifecycle
 (account_id,location_id,twilio_account_sid,root_call_sid,caller,ingress_number,ai_number,agent_id,direct_identity_id,conversation_id)
select d.account_id,d.location_id,d.twilio_account_sid,d.root_call_sid,d.caller,d.ingress_number,
 d.ingress_number,d.agent_id,d.id,d.conversation_id
from public.clinic_missed_call_direct_identity d
where not exists(select 1 from public.clinic_missed_call_lifecycle l where l.direct_identity_id=d.id);

-- A sticky contradiction immediately removes the binding from this view.
-- It is not a public API; both source tables retain RLS and server-only grants.
create or replace view public.clinic_missed_call_verified_direct_bindings with (security_invoker=true) as
 select l.id as lifecycle_id,l.account_id,l.location_id,l.twilio_account_sid,l.root_call_sid,l.caller,
 l.ingress_number,l.agent_id,l.direct_identity_id,l.conversation_id,d.stream_sid
 from public.clinic_missed_call_lifecycle l join public.clinic_missed_call_direct_identity d on d.id=l.direct_identity_id
 where l.ai_call_sid is null and l.ai_number=l.ingress_number
 and (l.account_id,l.location_id,l.twilio_account_sid,l.root_call_sid,l.caller,l.ingress_number,l.agent_id,l.conversation_id)
 = (d.account_id,d.location_id,d.twilio_account_sid,d.root_call_sid,d.caller,d.ingress_number,d.agent_id,d.conversation_id)
 and d.registration_state='registered' and d.conflicted=false
 and d.stream_sid is not null and d.conversation_id is not null;
revoke all on public.clinic_missed_call_verified_direct_bindings from public,anon,authenticated,service_role;
grant select on public.clinic_missed_call_verified_direct_bindings to service_role;

-- The same existing booking / semantic evidence APIs now accept exact
-- verified direct bindings; callers must authenticate and resolve tenant first.
create or replace function public.link_missed_call_booking(
 p_account uuid,p_location uuid,p_root text,p_conversation text,
 p_source text,p_booking text,p_evidence text
) returns boolean language sql security invoker set search_path='' as $$
 with inserted as (
 insert into public.clinic_missed_call_booking_links(lifecycle_id,booking_source,booking_reference,evidence_reference)
 select l.id,p_source,p_booking,p_evidence from public.clinic_missed_call_lifecycle l
 where l.account_id=p_account and l.location_id=p_location and l.root_call_sid=p_root and l.conversation_id=p_conversation
 and (l.ai_call_sid is not null or exists(select 1 from public.clinic_missed_call_verified_direct_bindings d where d.lifecycle_id=l.id))
 on conflict(lifecycle_id,booking_source,booking_reference) do nothing returning lifecycle_id
 ) select exists(select 1 from inserted);
$$;
create or replace function public.record_eci_voice_evidence(
 p_account uuid,p_location uuid,p_root text,p_conversation text,
 p_event text,p_version text,p_reference text,p_outcome jsonb
) returns uuid language sql security invoker set search_path='' as $$
 insert into public.clinic_eci_voice_evidence(lifecycle_id,source_event_key,interpreter_version,evidence_reference,outcome)
 select l.id,p_event,p_version,p_reference,p_outcome from public.clinic_missed_call_lifecycle l
 where l.account_id=p_account and l.location_id=p_location and l.root_call_sid=p_root and l.conversation_id=p_conversation
 and (l.ai_call_sid is not null or exists(select 1 from public.clinic_missed_call_verified_direct_bindings d where d.lifecycle_id=l.id))
 on conflict(lifecycle_id,source_event_key,interpreter_version) do nothing returning id;
$$;
revoke all on function public.link_missed_call_booking(uuid,uuid,text,text,text,text,text) from public,anon,authenticated,service_role;
grant execute on function public.link_missed_call_booking(uuid,uuid,text,text,text,text,text) to service_role;
revoke all on function public.record_eci_voice_evidence(uuid,uuid,text,text,text,text,text,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.record_eci_voice_evidence(uuid,uuid,text,text,text,text,text,jsonb) to service_role;
commit;
