-- Allow an explicit reminder opt-in after a visitor has submitted their booking.
create function public.set_clinic_appointment_reminder(
  p_account uuid, p_location uuid, p_page text, p_sender text, p_event text,
  p_channel text, p_contact text, p_received timestamptz
) returns boolean language sql volatile security invoker set search_path = '' as $$
  with saved as (
    update public.clinic_outcomes e
    set details = jsonb_set(e.details, '{appointmentReminder}', jsonb_build_object(
      'channel', p_channel, 'contact', p_contact, 'consentedAt', p_received
    ))
    where e.account_id = p_account and e.location_id = p_location and e.event_key = p_event
      and e.channel = 'facebook_messenger' and e.kind = 'booking.requested'
      and e.details->>'pageId' = p_page and e.details->>'senderId' = p_sender
      and coalesce(e.details->>'demo', '') <> 'true'
      and p_channel in ('email', 'sms') and length(p_contact) between 1 and 254
      and p_received between now() - interval '24 hours' and now() + interval '1 minute'
      and not exists (
        select 1 from public.clinic_followup_states f
        where f.event_key = p_event and f.account_id = p_account and f.location_id = p_location
          and (f.action in ('handled', 'cancelled') or f.appointment_at <= now())
      )
    returning 1
  )
  select exists (select 1 from saved);
$$;

revoke all on function public.set_clinic_appointment_reminder(uuid, uuid, text, text, text, text, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.set_clinic_appointment_reminder(uuid, uuid, text, text, text, text, text, timestamptz)
  to service_role;
