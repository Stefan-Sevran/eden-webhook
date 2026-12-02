-- Apply after clinic-messenger-connect.sql. Only server code can see these rows.
begin;

create table public.clinic_messenger_self_service (
  connection_id uuid primary key references public.clinic_channel_connections(id) on delete cascade,
  setup_id uuid not null,
  webhook_verified boolean not null default false,
  test_passed boolean not null default false
);

create table public.clinic_messenger_page_choices (
  location_id uuid primary key references public.clinic_locations(id) on delete cascade,
  account_id uuid not null,
  owner_id uuid not null,
  choice_id uuid not null,
  expires_at timestamptz not null,
  ciphertext text not null
);

alter table public.clinic_messenger_self_service enable row level security;
alter table public.clinic_messenger_page_choices enable row level security;
revoke all on public.clinic_messenger_self_service, public.clinic_messenger_page_choices
  from public, anon, authenticated;
grant select, insert, update on public.clinic_messenger_self_service to service_role;
grant select, insert, update, delete on public.clinic_messenger_page_choices to service_role;

create function public.reserve_clinic_messenger_page(
  target_account uuid, target_location uuid, target_page text, encrypted_token text, target_setup uuid
) returns uuid language plpgsql security invoker set search_path = '' as $$
declare
  connection uuid;
begin
  if not exists (select 1 from public.clinic_locations
    where id = target_location and account_id = target_account) then
    return null;
  end if;
  insert into public.clinic_channel_connections as existing
    (account_id, location_id, channel, status, external_id)
  values (target_account, target_location, 'facebook_messenger', 'verifying', target_page)
  on conflict (location_id, channel) do update
    set external_id = excluded.external_id, status = 'verifying', updated_at = now()
  where existing.account_id = excluded.account_id
    and (
      (existing.external_id is null and existing.status in ('requested', 'action_required'))
      or (existing.status = 'verifying' and existing.external_id = excluded.external_id
          and exists (select 1 from public.clinic_messenger_self_service s where s.connection_id = existing.id))
    )
  returning id into connection;

  if connection is null then return null; end if;

  insert into public.clinic_messenger_credentials(connection_id, token_ciphertext)
  values (connection, encrypted_token)
  on conflict (connection_id) do update set token_ciphertext = excluded.token_ciphertext;

  insert into public.clinic_messenger_self_service(connection_id, setup_id)
  values (connection, target_setup)
  on conflict (connection_id) do update
    set setup_id = excluded.setup_id, webhook_verified = false, test_passed = false;

  return connection;
exception when unique_violation then
  return null;
end;
$$;

create function public.activate_clinic_messenger_page(target_account uuid, target_location uuid)
returns boolean language plpgsql security invoker set search_path = '' as $$
declare
  connection uuid;
begin
  select c.id into connection from public.clinic_channel_connections c
  where c.account_id = target_account and c.location_id = target_location
    and c.channel = 'facebook_messenger' and c.status in ('verifying','connected')
  for update;
  if not exists (select 1 from public.clinic_messenger_self_service s
    where s.connection_id = connection and s.webhook_verified and s.test_passed) then
    return false;
  end if;
  update public.clinic_channel_connections set status = 'connected', updated_at = now()
    where id = connection and status = 'verifying';
  return true;
end;
$$;

revoke execute on function public.reserve_clinic_messenger_page(uuid, uuid, text, text, uuid)
  from public, anon, authenticated;
revoke execute on function public.activate_clinic_messenger_page(uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.reserve_clinic_messenger_page(uuid, uuid, text, text, uuid) to service_role;
grant execute on function public.activate_clinic_messenger_page(uuid, uuid) to service_role;

commit;
