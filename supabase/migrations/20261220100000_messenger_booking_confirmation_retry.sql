-- Keep explicit Meta rejections distinct from an uncertain delivery outcome.
alter table public.clinic_messenger_deliveries
  drop constraint clinic_messenger_deliveries_state_check,
  add constraint clinic_messenger_deliveries_state_check
    check (state in ('claimed', 'sent', 'skipped', 'needs_review', 'rejected'));

create function public.finish_messenger_auto_booking_confirmation(
  p_account uuid, p_location uuid, p_event text, p_turn text, p_sent boolean, p_rejected boolean
) returns void language sql security definer set search_path = '' as $$
  update public.clinic_messenger_deliveries d
  set state = 'rejected', resolved_at = clock_timestamp()
  from public.clinic_followup_actions f
  where p_rejected and not p_sent
    and f.account_id = p_account and f.location_id = p_location and f.event_key = p_event
    and f.patient_messenger_event_key = p_turn and f.action = 'booked'
    and d.event_key = f.event_key and d.revision = f.created_at and d.kind = 'confirmation'
    and d.state = 'skipped';
$$;

revoke all on function public.finish_messenger_auto_booking_confirmation(uuid,uuid,text,text,boolean,boolean)
  from public, anon, authenticated;
grant execute on function public.finish_messenger_auto_booking_confirmation(uuid,uuid,text,text,boolean,boolean)
  to service_role;
