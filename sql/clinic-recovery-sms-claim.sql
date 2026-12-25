-- Apply after recovery decisions, urgent reviews, SMS settings, permissions and SMS ledger.
-- Final database fence. External provider submission cannot be atomic with PostgreSQL.
create or replace function public.claim_revisioned_recovery_sms(
 p_account uuid,p_location uuid,p_root text,p_revision bigint,p_country text,p_to text,p_name text)
returns uuid language plpgsql security invoker set search_path='' as $$
declare v_id uuid; v_claim uuid;
begin
 select l.id into v_id from public.clinic_missed_call_lifecycle l
 join public.clinic_recovery_jobs j on j.lifecycle_id=l.id
 join public.clinic_recovery_decisions d on d.lifecycle_id=l.id and d.revision=j.revision
 join public.clinic_missed_call_sms_settings s on s.account_id=l.account_id and s.location_id=l.location_id
 join public.clinic_recovery_sms_permissions p on p.account_id=l.account_id and p.location_id=l.location_id and p.phone=l.caller
 where l.account_id=p_account and l.location_id=p_location and l.root_call_sid=p_root and l.caller=p_to
 and j.revision=p_revision and j.state='done'
 and d.decision->'sms'->>'decision'='send'
 and d.decision->'urgentStaffReview'='false'::jsonb and d.decision->'unverifiedUrgency'='false'::jsonb
 and s.enabled and s.country=p_country and s.approved_clinic_name=p_name
 and s.template_version=p_country||'-v1' and s.approved_until>clock_timestamp()
 and length(btrim(s.approval_reference))>0
 and p.permitted and p.valid_until>clock_timestamp() and p.recorded_at<=clock_timestamp()
 and not exists(select 1 from public.clinic_recovery_sms_suppressions x where x.account_id=l.account_id and x.phone=l.caller)
 and not exists(select 1 from public.clinic_recovery_urgent_reviews u where u.lifecycle_id=l.id and u.state='pending')
 for update of j,s,p;
 if not found then return null; end if;
 select public.claim_clinic_missed_call_sms(p_account,p_location,p_root,p_country) into v_claim;
 return v_claim;
end;
$$;
revoke all on function public.claim_revisioned_recovery_sms(uuid,uuid,text,bigint,text,text,text) from public,anon,authenticated;
grant execute on function public.claim_revisioned_recovery_sms(uuid,uuid,text,bigint,text,text,text) to service_role;
