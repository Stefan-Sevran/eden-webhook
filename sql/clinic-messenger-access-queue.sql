create table public.clinic_messenger_access_requests (
  location_id uuid primary key,
  account_id uuid not null,
  page_url text not null check (
    length(page_url) <= 350 and page_url ~ '^https://www\.facebook\.com/([A-Za-z0-9_.-]+/?|people/[A-Za-z0-9_.%-]+/[0-9]+/?|profile\.php\?id=[0-9]+)$'
  ),
  submitted_at timestamptz not null default now(),
  foreign key (location_id, account_id) references public.clinic_locations(id, account_id) on delete cascade
);

alter table public.clinic_messenger_access_requests enable row level security;
revoke all on public.clinic_messenger_access_requests from public, anon, authenticated;
grant select on public.clinic_messenger_access_requests to service_role;
grant select, insert(account_id, location_id, page_url), update(page_url)
  on public.clinic_messenger_access_requests to authenticated;

create policy messenger_access_owner_read on public.clinic_messenger_access_requests
  for select to authenticated using (exists (
    select 1 from public.clinic_memberships m
    where m.account_id = clinic_messenger_access_requests.account_id
      and m.user_id = (select auth.uid()) and m.role in ('owner', 'admin')
  ));

create policy messenger_access_owner_add on public.clinic_messenger_access_requests
  for insert to authenticated with check (exists (
    select 1 from public.clinic_memberships m
    join public.clinic_channel_connections c on c.account_id = m.account_id
    where m.account_id = clinic_messenger_access_requests.account_id
      and m.user_id = (select auth.uid()) and m.role in ('owner', 'admin')
      and c.location_id = clinic_messenger_access_requests.location_id
      and c.channel = 'facebook_messenger' and c.status = 'requested'
  ));

create policy messenger_access_owner_update on public.clinic_messenger_access_requests
  for update to authenticated using (exists (
    select 1 from public.clinic_memberships m
    join public.clinic_channel_connections c on c.account_id = m.account_id
    where m.account_id = clinic_messenger_access_requests.account_id
      and m.user_id = (select auth.uid()) and m.role in ('owner', 'admin')
      and c.location_id = clinic_messenger_access_requests.location_id
      and c.channel = 'facebook_messenger' and c.status = 'requested'
  ));

create view public.eden_messenger_access_queue with (security_invoker = true) as
  select r.account_id, a.name as clinic_name, r.location_id, l.name as location_name,
    r.page_url, r.submitted_at
  from public.clinic_messenger_access_requests r
  join public.clinic_locations l on l.id = r.location_id and l.account_id = r.account_id
  join public.clinic_accounts a on a.id = r.account_id
  join public.clinic_channel_connections c on c.location_id = r.location_id and c.account_id = r.account_id
  where c.channel = 'facebook_messenger' and c.status = 'requested';
revoke all on public.eden_messenger_access_queue from public, anon, authenticated;
grant select on public.eden_messenger_access_queue to service_role;
