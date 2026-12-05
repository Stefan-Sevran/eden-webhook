-- Workspaces provisioned with the original action check need the same
-- self-claim and booking transitions as the Daily Action interface.
do $migration$
begin
  if not exists (
    select 1 from pg_catalog.pg_constraint
    where conrelid = 'public.clinic_followup_actions'::regclass
      and conname = 'clinic_followup_actions_action_check'
      and pg_catalog.pg_get_constraintdef(oid) =
        'CHECK ((action = ANY (ARRAY[''handled''::text, ''reopened''::text])))'
  ) then
    return;
  end if;

  alter table public.clinic_followup_actions
    drop constraint clinic_followup_actions_action_check,
    add constraint clinic_followup_actions_action_check
      check (action in ('handled', 'reopened', 'claimed', 'booked'));

  -- The existing membership RLS checks actor, account, location and event.
  -- Serialize follow-up actions so two staff members can't claim one inquiry.
  create or replace function public.guard_clinic_followup_transition()
  returns trigger
  language plpgsql security invoker set search_path = ''
  as $guard$
  declare
    previous public.clinic_followup_actions%rowtype;
  begin
    if new.assigned_user_id is not null or new.prior_action_at is not null then
      raise exception using errcode = '42501', message = 'Delegated assignment is unavailable';
    end if;

    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(new.event_key, 0));
    select * into previous from public.clinic_followup_actions
    where event_key = new.event_key and account_id = new.account_id and location_id = new.location_id
    order by created_at desc, id desc limit 1;

    if new.action in ('claimed', 'booked') and previous.action = new.action
        and previous.actor_user_id = new.actor_user_id
        and previous.appointment_at is not distinct from new.appointment_at then
      return null;
    end if;

    if previous.action = 'booked'
        or (new.action = 'claimed' and previous.action in ('claimed', 'handled'))
        or (previous.action = 'claimed' and previous.actor_user_id <> new.actor_user_id)
        or (new.action = 'booked' and previous.action is distinct from 'claimed' and (
          (previous.action is not null and previous.action <> 'reopened')
          or new.appointment_at is null
          or not exists (
            select 1 from public.clinic_outcomes e
            where e.event_key = new.event_key and e.account_id = new.account_id
              and e.location_id = new.location_id and e.kind = 'booking.requested'
              and coalesce(e.details->>'demo', '') <> 'true'
          )
        )) then
      raise exception using errcode = '23505', message = 'Clinic follow-up state changed';
    end if;

    new.created_at := greatest(pg_catalog.clock_timestamp(), previous.created_at + interval '1 microsecond');
    return new;
  end;
  $guard$;
  revoke all on function public.guard_clinic_followup_transition() from public, anon, authenticated;

  drop trigger if exists clinic_followup_transition on public.clinic_followup_actions;
  create trigger clinic_followup_transition before insert on public.clinic_followup_actions
    for each row execute function public.guard_clinic_followup_transition();
end;
$migration$;
