-- Draft migration after clinic-missed-call-lifecycle.sql and clinic tenancy.
-- Association is not confirmation. No association is not proof of no booking.
create table if not exists public.clinic_missed_call_booking_links (
 lifecycle_id uuid not null references public.clinic_missed_call_lifecycle(id),
 booking_source text not null check (booking_source in ('eden','external')),
 booking_reference text not null check (length(btrim(booking_reference)) between 1 and 200 and booking_reference=btrim(booking_reference)),
 evidence_reference text not null check (length(btrim(evidence_reference)) between 1 and 200),
 linked_at timestamptz not null default now(),
 primary key(lifecycle_id,booking_source,booking_reference)
);
alter table public.clinic_missed_call_booking_links enable row level security;
revoke all on public.clinic_missed_call_booking_links from public,anon,authenticated;
grant select,insert on public.clinic_missed_call_booking_links to service_role;
-- Only a trusted booking integration may invoke this after independently
-- verifying the appointment reference and its tenant and conversation provenance.
create or replace function public.link_missed_call_booking(
 p_account uuid,p_location uuid,p_root text,p_conversation text,
 p_source text,p_booking text,p_evidence text
) returns boolean language sql security invoker set search_path='' as $$
 with inserted as (
 insert into public.clinic_missed_call_booking_links(lifecycle_id,booking_source,booking_reference,evidence_reference)
 select l.id,p_source,p_booking,p_evidence
 from public.clinic_missed_call_lifecycle l
 where l.account_id=p_account and l.location_id=p_location
 and l.root_call_sid=p_root and l.conversation_id=p_conversation
 and l.ai_call_sid is not null
 on conflict(lifecycle_id,booking_source,booking_reference) do nothing
 returning lifecycle_id
 )
 select exists(select 1 from inserted);
$$;
revoke all on function public.link_missed_call_booking(uuid,uuid,text,text,text,text,text) from public,anon,authenticated;
grant execute on function public.link_missed_call_booking(uuid,uuid,text,text,text,text,text) to service_role;
