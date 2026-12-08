-- Keep each opt-in channel and due time independently deduplicated.
alter table public.clinic_messenger_deliveries
  drop constraint clinic_messenger_deliveries_kind_check,
  add constraint clinic_messenger_deliveries_kind_check
    check (kind in ('confirmation', 'reminder', 'reminder_2h', 'feedback', 'checkin',
      'email_reminder', 'email_reminder_2h', 'sms_reminder', 'sms_reminder_2h'));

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
    ('reminder_2h', c.starts_at - interval '2 hours', c.starts_at),
    ('email_reminder', c.starts_at - interval '48 hours', c.starts_at - interval '24 hours'),
    ('email_reminder_2h', c.starts_at - interval '2 hours', c.starts_at),
    ('sms_reminder', c.starts_at - interval '48 hours', c.starts_at - interval '24 hours'),
    ('sms_reminder_2h', c.starts_at - interval '2 hours', c.starts_at),
    ('feedback', v.completed_at + interval '2 hours', v.completed_at + interval '26 hours'),
    ('checkin', c.ends_at + interval '2 hours', c.ends_at + interval '26 hours')
  ) as job(kind, due_at, expires_at)
  where p_location = e.location_id and (p_event is null or e.event_key = p_event)
    and p_enabled_since is not null and f.created_at >= p_enabled_since
    and e.channel = 'facebook_messenger' and f.action = 'booked'
    and e.details->>'pageId' ~ '^[0-9]{5,30}$' and e.details->>'senderId' ~ '^[0-9]{5,30}$'
    and coalesce(e.details->>'demo', '') <> 'true'
    and (
      (job.kind in ('confirmation', 'reminder', 'reminder_2h') and c.starts_at > now())
      or (job.kind in ('email_reminder', 'email_reminder_2h', 'sms_reminder', 'sms_reminder_2h') and c.starts_at > now()
        and e.details->'appointmentReminder'->>'channel' = split_part(job.kind, '_', 1)
        and nullif(e.details->'appointmentReminder'->>'contact', '') is not null
        and nullif(e.details->'appointmentReminder'->>'consentedAt', '') is not null)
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
    and (job.kind in ('confirmation', 'feedback', 'checkin') or f.created_at < job.due_at)
    and (job.kind in ('email_reminder', 'email_reminder_2h', 'sms_reminder', 'sms_reminder_2h') or exists (
      select 1 from public.clinic_messenger_turns t
      where t.conversation_key = encode(sha256(convert_to(concat(
        '["clinic_messenger_thread","', e.account_id, '","', e.location_id, '","',
        e.details->>'pageId', '","', e.details->>'senderId', '"]'
      ), 'UTF8')), 'hex')
        and t.received_at > now() - interval '24 hours' + interval '1 minute'
        and t.received_at <= now()
    ));
$$;

create function public.claim_clinic_messenger_delivery(p_location uuid, p_enabled_since timestamptz, p_include_feedback boolean, p_include_checkin boolean, p_include_reminder_2h boolean, p_contact_channels text[])
returns setof jsonb language sql volatile security invoker set search_path = '' as $$
  with candidates as materialized (
    select d.* from public.clinic_messenger_due_deliveries(p_location, p_enabled_since) d
    where (d.kind <> 'feedback' or p_include_feedback) and (d.kind <> 'checkin' or p_include_checkin)
      and (d.kind <> 'reminder_2h' or p_include_reminder_2h)
      and (d.kind not in ('email_reminder', 'email_reminder_2h', 'sms_reminder', 'sms_reminder_2h')
        or split_part(d.kind, '_', 1) = any(p_contact_channels))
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

revoke all on function public.claim_clinic_messenger_delivery(uuid, timestamptz, boolean, boolean, boolean, text[])
from public, anon, authenticated;
grant execute on function public.claim_clinic_messenger_delivery(uuid, timestamptz, boolean, boolean, boolean, text[])
to service_role;

-- Previous worker revisions must never claim a type they cannot send.
create or replace function public.claim_clinic_messenger_delivery(
  p_location uuid, p_enabled_since timestamptz, p_include_feedback boolean, p_include_checkin boolean, p_include_reminder_2h boolean
) returns setof jsonb language sql volatile security invoker set search_path = '' as $$
  select * from public.claim_clinic_messenger_delivery(p_location, p_enabled_since, p_include_feedback, p_include_checkin, p_include_reminder_2h, array[]::text[]);
$$;

-- Only the backend can revoke alternate-channel consent for this scoped Messenger thread.
create function public.stop_clinic_appointment_reminders(p_account uuid, p_location uuid, p_page text, p_sender text)
returns void language sql volatile security invoker set search_path = '' as $$
  update public.clinic_outcomes
  set details = details - 'appointmentReminder'
  where account_id = p_account and location_id = p_location and channel = 'facebook_messenger'
    and details->>'pageId' = p_page and details->>'senderId' = p_sender
    and details ? 'appointmentReminder';
$$;
revoke all on function public.stop_clinic_appointment_reminders(uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.stop_clinic_appointment_reminders(uuid, uuid, text, text) to service_role;
