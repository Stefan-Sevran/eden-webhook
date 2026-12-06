-- Ask about attendance only when the matching visit has no completion record.
alter table public.clinic_messenger_deliveries
  drop constraint clinic_messenger_deliveries_kind_check,
  add constraint clinic_messenger_deliveries_kind_check
    check (kind in ('confirmation', 'reminder', 'feedback', 'checkin'));

-- Claim at most one post-visit message per appointment revision, including concurrent claims.
create unique index clinic_messenger_one_post_visit_delivery
  on public.clinic_messenger_deliveries (event_key, revision)
  where kind in ('feedback', 'checkin') and state <> 'skipped';

create or replace function public.clinic_messenger_due_deliveries(
  p_location uuid, p_enabled_since timestamptz, p_event text default null
) returns table (
  event_key text, account_id uuid, location_id uuid, revision timestamptz, version bigint,
  appointment_at timestamptz, timezone text, service text, page_id text, sender_id text,
  kind text, due_at timestamptz
) language sql stable security invoker set search_path = '' as $$
  select e.event_key, e.account_id, e.location_id, f.created_at,
    floor(extract(epoch from f.created_at) * 1000)::bigint,
    c.starts_at, l.timezone, left(nullif(trim(e.details->>'service'), ''), 100),
    e.details->>'pageId', e.details->>'senderId', job.kind, job.due_at
  from public.clinic_outcomes e
  join public.clinic_locations l on l.id = e.location_id and l.account_id = e.account_id
  join public.clinic_followup_states f on f.event_key = e.event_key and f.location_id = e.location_id
    and f.account_id = e.account_id
  join public.clinic_native_calendar_entries c on c.location_id = e.location_id
    and c.source_event_key = e.event_key and c.starts_at = f.appointment_at and not c.cancelled
  left join public.clinic_visit_completions v on v.event_key = e.event_key
    and v.account_id = e.account_id and v.location_id = e.location_id and v.appointment_at = f.appointment_at
  cross join lateral (values
    ('confirmation', f.created_at, f.created_at + interval '24 hours'),
    ('reminder', c.starts_at - interval '48 hours', c.starts_at - interval '24 hours'),
    ('feedback', v.completed_at + interval '2 hours', v.completed_at + interval '26 hours'),
    ('checkin', c.ends_at + interval '2 hours', c.ends_at + interval '26 hours')
  ) as job(kind, due_at, expires_at)
  where p_location = e.location_id and (p_event is null or e.event_key = p_event)
    and p_enabled_since is not null and f.created_at >= p_enabled_since
    and e.channel = 'facebook_messenger' and f.action = 'booked'
    and e.details->>'pageId' ~ '^[0-9]{5,30}$' and e.details->>'senderId' ~ '^[0-9]{5,30}$'
    and coalesce(e.details->>'demo', '') <> 'true'
    and (
      (job.kind in ('confirmation', 'reminder') and c.starts_at > now())
      or (job.kind = 'feedback' and c.ends_at <= now() and v.completed_at >= p_enabled_since
        and e.details->'privateVisitFeedback'->>'version' is distinct from
          floor(extract(epoch from f.created_at) * 1000)::bigint::text)
      or (job.kind = 'checkin' and c.ends_at >= p_enabled_since and v.event_key is null)
    )
    and (
      job.kind not in ('feedback', 'checkin') or not exists (
        select 1 from public.clinic_messenger_deliveries j
        where j.event_key = e.event_key and j.revision = f.created_at
          and j.kind in ('feedback', 'checkin') and j.kind <> job.kind and j.state <> 'skipped'
      )
    )
    and job.due_at <= now() and job.expires_at > now()
    and (job.kind <> 'reminder' or f.created_at < job.due_at)
    and exists (
      select 1 from public.clinic_messenger_turns t
      where t.conversation_key = encode(sha256(convert_to(concat(
        '["clinic_messenger_thread","', e.account_id, '","', e.location_id, '","',
        e.details->>'pageId', '","', e.details->>'senderId', '"]'
      ), 'UTF8')), 'hex')
        and t.received_at > now() - interval '24 hours' + interval '1 minute'
        and t.received_at <= now()
    );
$$;

create function public.claim_clinic_messenger_delivery(p_location uuid, p_enabled_since timestamptz, p_include_feedback boolean, p_include_checkin boolean)
returns setof jsonb language sql volatile security invoker set search_path = '' as $$
  with candidates as materialized (
    select d.* from public.clinic_messenger_due_deliveries(p_location, p_enabled_since) d
    where (d.kind <> 'feedback' or p_include_feedback) and (d.kind <> 'checkin' or p_include_checkin)
      and not exists (
      select 1 from public.clinic_messenger_deliveries j
      where j.event_key = d.event_key and j.revision = d.revision and j.kind = d.kind
    )
    order by d.due_at, d.event_key, d.kind limit 1
  ), claimed as (
    insert into public.clinic_messenger_deliveries (event_key, revision, kind)
    select d.event_key, d.revision, d.kind from candidates d
    on conflict do nothing returning event_key, revision, kind
  )
  select to_jsonb(d) from candidates d join claimed j using (event_key, revision, kind);
$$;

revoke all on function public.claim_clinic_messenger_delivery(uuid, timestamptz, boolean, boolean)
from public, anon, authenticated;
grant execute on function public.claim_clinic_messenger_delivery(uuid, timestamptz, boolean, boolean)
to service_role;

-- Previous worker revisions must never claim a type they cannot send.
create or replace function public.claim_clinic_messenger_delivery(
  p_location uuid, p_enabled_since timestamptz, p_include_feedback boolean
) returns setof jsonb language sql volatile security invoker set search_path = '' as $$
  select * from public.claim_clinic_messenger_delivery(p_location, p_enabled_since, p_include_feedback, false);
$$;

-- Patient-reported attendance lives in the outcome metadata only.
create or replace function public.record_messenger_visit_response(
  p_account uuid, p_location uuid, p_page text, p_sender text,
  p_reference text, p_version bigint, p_response text, p_score integer default null
) returns boolean language plpgsql security invoker set search_path = '' as $$
declare
  booking_key text;
  latest public.clinic_followup_actions%rowtype;
  response_key text;
  response_value jsonb;
  checkin jsonb;
begin
  if p_reference is null or p_reference !~ '^[0-9a-f]{12}$'
    or p_page is null or p_page !~ '^[0-9]{5,30}$'
    or p_sender is null or p_sender !~ '^[0-9]{5,30}$'
    or p_response is null or p_response not in ('attend', 'rate', 'visited', 'missed')
    or (p_response = 'rate' and (p_score is null or p_score not between 1 and 5))
    or (p_response <> 'rate' and p_score is not null) then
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
  select details->'patientVisitCheckIn' into checkin from public.clinic_outcomes where event_key = booking_key;
  if p_response in ('visited', 'missed') then
    if not exists (
      select 1 from public.clinic_messenger_deliveries j
      join public.clinic_native_calendar_entries c on c.source_event_key = j.event_key
        and c.location_id = p_location and c.starts_at = latest.appointment_at and not c.cancelled
      where j.event_key = booking_key and j.revision = latest.created_at and j.kind = 'checkin'
        and j.state in ('claimed', 'sent', 'needs_review')
        and j.claimed_at between now() - interval '7 days' and now()
        and c.ends_at <= now() - interval '2 hours'
    ) then return false; end if;
    if checkin->>'version' = p_version::text then
      return checkin->>'status' = p_response;
    end if;
    response_key := 'patientVisitCheckIn';
    response_value := jsonb_build_object('version', p_version, 'recordedAt', now(), 'status', p_response);
  elsif p_response = 'attend' then
    if latest.appointment_at <= now() then return false; end if;
    response_key := 'attendanceAcknowledgment';
    response_value := jsonb_build_object('version', p_version, 'recordedAt', now());
  else
    if not exists (
      select 1 from public.clinic_visit_completions v
      where v.event_key = booking_key and v.account_id = p_account and v.location_id = p_location
        and v.appointment_at = latest.appointment_at
        and v.completed_at between now() - interval '7 days' and now() - interval '1 hour'
    ) and not coalesce(checkin->>'version' = p_version::text and checkin->>'status' = 'visited'
      and (checkin->>'recordedAt')::timestamptz between now() - interval '7 days' and now(), false)
    then return false; end if;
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
