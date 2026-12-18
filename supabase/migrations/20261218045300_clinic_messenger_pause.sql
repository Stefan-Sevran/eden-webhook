alter table public.clinic_accounts
  add column if not exists messenger_paused boolean not null default false;

grant update (messenger_paused) on public.clinic_accounts to authenticated;

create policy clinic_accounts_owner_messenger_pause on public.clinic_accounts
  for update to authenticated
  using (exists (
    select 1 from public.clinic_memberships m
    where m.account_id = clinic_accounts.id
      and m.user_id = (select auth.uid()) and m.role = 'owner'
  ))
  with check (exists (
    select 1 from public.clinic_memberships m
    where m.account_id = clinic_accounts.id
      and m.user_id = (select auth.uid()) and m.role = 'owner'
  ));
