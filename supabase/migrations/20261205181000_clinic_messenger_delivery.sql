create table public.clinic_messenger_deliveries (
  event_key text not null references public.clinic_outcomes(event_key),
  revision timestamptz not null,
  kind text not null check (kind in ('confirmation', 'reminder')),
  state text not null default 'claimed' check (state in ('claimed', 'sent', 'skipped', 'needs_review')),
  claimed_at timestamptz not null default now(),
  resolved_at timestamptz,
  primary key (event_key, revision, kind)
);
alter table public.clinic_messenger_deliveries enable row level security;
revoke all on public.clinic_messenger_deliveries from public, anon, authenticated;
grant select, insert, update on public.clinic_messenger_deliveries to service_role;

-- A reminder is useful only when the clinic confirmed the appointment more than
-- 48 hours ahead. Both sends require an open standard Messenger reply window.
create function public.clinic_messenger_due_deliveries(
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
  cross join lateral (values
    ('confirmation', f.created_at, f.created_at + interval '24 hours'),
    ('reminder', c.starts_at - interval '48 hours', c.starts_at - interval '24 hours')
  ) as job(kind, due_at, expires_at)
  where p_location = e.location_id and (p_event is null or e.event_key = p_event)
    and p_enabled_since is not null and f.created_at >= p_enabled_since
    and e.channel = 'facebook_messenger' and f.action = 'booked'
    and e.details->>'pageId' ~ '^[0-9]{5,30}$' and e.details->>'senderId' ~ '^[0-9]{5,30}$'
    and coalesce(e.details->>'demo', '') <> 'true' and c.starts_at > now()
    and job.due_at <= now() and job.expires_at > now()
    and (job.kind = 'confirmation' or f.created_at < job.due_at)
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

create function public.claim_clinic_messenger_delivery(p_location uuid, p_enabled_since timestamptz)
returns setof jsonb language sql volatile security invoker set search_path = '' as $$
  with candidates as materialized (
    select d.* from public.clinic_messenger_due_deliveries(p_location, p_enabled_since) d
    where not exists (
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

revoke all on function public.clinic_messenger_due_deliveries(uuid, timestamptz, text),
  public.claim_clinic_messenger_delivery(uuid, timestamptz) from public, anon, authenticated;
grant execute on function public.clinic_messenger_due_deliveries(uuid, timestamptz, text),
  public.claim_clinic_messenger_delivery(uuid, timestamptz) to service_role;
