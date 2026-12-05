-- Patient intent and private feedback belong to the exact booking revision.
-- Neither updates the visit or Revenue Rescue ledgers.
create function public.record_messenger_visit_response(
  p_account uuid, p_location uuid, p_page text, p_sender text,
  p_reference text, p_version bigint, p_response text, p_score integer default null
) returns boolean language plpgsql security invoker set search_path = '' as $$
declare
  booking_key text;
  latest public.clinic_followup_actions%rowtype;
  response_key text;
  response_value jsonb;
begin
  if p_reference is null or p_reference !~ '^[0-9a-f]{12}$'
    or p_page is null or p_page !~ '^[0-9]{5,30}$'
    or p_sender is null or p_sender !~ '^[0-9]{5,30}$'
    or p_response is null or p_response not in ('attend', 'rate')
    or (p_response = 'rate' and (p_score is null or p_score not between 1 and 5))
    or (p_response = 'attend' and p_score is not null) then
    return false;
  end if;
  select e.event_key into booking_key
  from public.clinic_outcomes e
  join public.clinic_native_calendar_entries c on c.location_id = e.location_id and c.source_event_key = e.event_key
  where e.account_id = p_account and e.location_id = p_location
    and e.channel = 'facebook_messenger' and left(e.event_key, 12) = p_reference
    and e.details->>'pageId' = p_page and e.details->>'senderId' = p_sender
    and coalesce(e.details->>'demo', '') <> 'true' and not c.cancelled;
  if not found then return false; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(booking_key, 0));
  select * into latest from public.clinic_followup_actions
  where event_key = booking_key and account_id = p_account and location_id = p_location
  order by created_at desc, id desc limit 1;
  if coalesce(latest.action, '') not in ('booked', 'rescheduled', 'restored')
    or latest.appointment_at is null
    or floor(extract(epoch from latest.created_at) * 1000)::bigint is distinct from p_version then
    return false;
  end if;
  if p_response = 'attend' then
    if latest.appointment_at <= now() then return false; end if;
    response_key := 'attendanceAcknowledgment';
    response_value := jsonb_build_object('version', p_version, 'recordedAt', now());
  else
    if not exists (
      select 1 from public.clinic_visit_completions v
      where v.event_key = booking_key and v.account_id = p_account and v.location_id = p_location
        and v.appointment_at = latest.appointment_at
        and v.completed_at between now() - interval '7 days' and now() - interval '1 hour'
    ) then return false; end if;
    response_key := 'privateVisitFeedback';
    response_value := jsonb_build_object('version', p_version, 'recordedAt', now(), 'score', p_score);
  end if;
  update public.clinic_outcomes
    set details = details || jsonb_build_object(response_key, response_value)
  where event_key = booking_key and account_id = p_account and location_id = p_location
    and details->response_key->>'version' is distinct from p_version::text;
  return true;
end;
$$;
revoke all on function public.record_messenger_visit_response(uuid, uuid, text, text, text, bigint, text, integer)
from public, anon, authenticated;
grant execute on function public.record_messenger_visit_response(uuid, uuid, text, text, text, bigint, text, integer)
to service_role;

create function public.read_clinic_calendar_attendance(p_account uuid, p_location uuid, p_week date)
returns table (id uuid, plans_to_attend boolean)
language plpgsql stable security definer set search_path = '' as $$
begin
  return query
    select c.id,
      coalesce(e.details->'attendanceAcknowledgment'->>'version' =
        floor(extract(epoch from f.created_at) * 1000)::bigint::text, false)
    from public.read_clinic_workspace_calendar(p_account, p_location, p_week) c
    join public.clinic_native_calendar_entries n on n.id = c.id and n.location_id = p_location
    join public.clinic_outcomes e on e.event_key = n.source_event_key and e.account_id = p_account
      and e.location_id = p_location
    join public.clinic_followup_states f on f.event_key = e.event_key and f.account_id = p_account
      and f.location_id = p_location
    where f.action = 'booked';
end;
$$;
revoke all on function public.read_clinic_calendar_attendance(uuid, uuid, date) from public, anon, authenticated;
grant execute on function public.read_clinic_calendar_attendance(uuid, uuid, date) to authenticated;
