-- Private review links are stored separately from patient-facing facts.
create table public.clinic_fact_sources (
  location_id uuid primary key references public.clinic_locations(id) on delete cascade,
  website_url text not null default '',
  maps_url text not null default '',
  revision integer not null default 1 check (revision > 0),
  check (length(website_url) <= 2048 and (website_url = '' or
    website_url ~* '^https?://[a-z0-9][a-z0-9.-]*(?::[0-9]{1,5})?(?:[/?#][^[:space:][:cntrl:]]*)?$')),
  check (length(maps_url) <= 2048 and (maps_url = '' or
    maps_url ~* '^https://(?:maps\.app\.goo\.gl/[a-z0-9_-]+|goo\.gl/maps/[a-z0-9_-]+|(?:www\.)?google\.com/maps(?:/[^[:space:][:cntrl:]]*)?|maps\.google\.com/[^[:space:][:cntrl:]]*)(?:[?#][^[:space:][:cntrl:]]*)?$'))
);
alter table public.clinic_fact_sources enable row level security;
revoke all on public.clinic_fact_sources from public, anon, authenticated;
grant select, insert, update on public.clinic_fact_sources to authenticated;

create policy clinic_fact_sources_manage on public.clinic_fact_sources for all to authenticated
  using (exists (
    select 1 from public.clinic_locations l join public.clinic_memberships m on m.account_id = l.account_id
    where l.id = clinic_fact_sources.location_id and m.user_id = (select auth.uid()) and m.role in ('owner', 'admin')
  ))
  with check (exists (
    select 1 from public.clinic_locations l join public.clinic_memberships m on m.account_id = l.account_id
    where l.id = clinic_fact_sources.location_id and m.user_id = (select auth.uid()) and m.role in ('owner', 'admin')
  ));

create function public.workspace_clinic_fact_sources(
  p_location uuid, p_website_url text default null, p_maps_url text default null, p_revision integer default null
) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare
  source public.clinic_fact_sources%rowtype;
begin
  if not exists (
    select 1 from public.clinic_locations l join public.clinic_memberships m on m.account_id = l.account_id
    where l.id = p_location and m.user_id = (select auth.uid()) and m.role in ('owner', 'admin')
  ) then
    raise exception 'Clinic profile is unavailable.' using errcode = '42501';
  end if;

  if p_revision is null and p_website_url is null and p_maps_url is null then
    select * into source from public.clinic_fact_sources where location_id = p_location;
    return jsonb_build_object('websiteUrl', coalesce(source.website_url, ''),
      'mapsUrl', coalesce(source.maps_url, ''), 'revision', coalesce(source.revision, 0));
  end if;
  if p_revision is null or p_revision < 0 or p_website_url is null or p_maps_url is null then
    raise exception 'Enter valid clinic source links.' using errcode = '22023';
  end if;

  if p_revision = 0 then
    insert into public.clinic_fact_sources (location_id, website_url, maps_url)
    values (p_location, btrim(p_website_url), btrim(p_maps_url))
    on conflict (location_id) do nothing
    returning * into source;
  else
    update public.clinic_fact_sources set website_url = btrim(p_website_url), maps_url = btrim(p_maps_url),
      revision = revision + 1
    where location_id = p_location and revision = p_revision
    returning * into source;
  end if;
  if not found then
    raise exception 'Clinic source links changed. Reload before saving.' using errcode = '40001';
  end if;
  return jsonb_build_object('websiteUrl', source.website_url, 'mapsUrl', source.maps_url, 'revision', source.revision);
end;
$$;
revoke all on function public.workspace_clinic_fact_sources(uuid, text, text, integer) from public, anon;
grant execute on function public.workspace_clinic_fact_sources(uuid, text, text, integer) to authenticated;
