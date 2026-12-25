-- Apply after call facts and recovery event receipts.
-- Trusted backend only: webhook signature and route validation precede this RPC.
create or replace function public.ingest_verified_twilio_call_fact(
 p_account uuid,p_location uuid,p_root text,p_twilio_account text,p_ingress text,p_ai text,
 p_leg text,p_path text,p_status text)
returns text language plpgsql security invoker set search_path='' as $$
declare v_id uuid; v_fact text; v_event text; v_digest text; v_result text;
begin
 if p_leg is null or p_leg !~ '^CA[0-9a-fA-F]{32}$' or p_leg=p_root
 or p_status is null or p_status not in ('busy','no-answer','failed') then return 'ignored'; end if;
 v_fact:=case p_path when '/voice/staff-result' then 'missed' when '/voice/ai-result' then 'aiUnavailable' else null end;
 if v_fact is null then return 'ignored'; end if;
 select id into v_id from public.clinic_missed_call_lifecycle
 where account_id=p_account and location_id=p_location and root_call_sid=p_root
 and twilio_account_sid=p_twilio_account and ingress_number=p_ingress and ai_number=p_ai;
 if not found then return 'unknown_call'; end if;
 v_event:=p_path||':'||p_leg||':'||p_status;
 v_digest:=encode(sha256(convert_to(v_event||':'||v_fact||':true','UTF8')),'hex');
 insert into public.clinic_missed_call_facts(lifecycle_id,fact,value,source,event_key)
 values(v_id,v_fact,true,'twilio_verified',v_event) on conflict do nothing;
 select public.ingest_clinic_recovery_event(p_account,p_location,p_root,'twilio',v_event,v_digest) into v_result;
 if v_result not in ('queued','duplicate') or v_result is null then raise exception 'Recovery event receipt rejected'; end if;
 return v_result;
end;
$$;
revoke all on function public.ingest_verified_twilio_call_fact(uuid,uuid,text,text,text,text,text,text,text) from public,anon,authenticated;
grant execute on function public.ingest_verified_twilio_call_fact(uuid,uuid,text,text,text,text,text,text,text) to service_role;
