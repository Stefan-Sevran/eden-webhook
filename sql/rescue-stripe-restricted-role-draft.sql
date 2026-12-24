-- Local isolated PostgreSQL draft only. Apply after all three billing drafts.
-- Run transactionally as provisioning administrator. No passwords in source.
begin;
create role ecn_billing_test nologin noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
create role ecn_billing_executor nologin noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
create schema ecn_billing_private;
revoke all on schema ecn_billing_private from public;
grant usage on schema ecn_billing_private to ecn_billing_test,ecn_billing_executor;
grant usage on schema public to ecn_billing_executor;
grant select on public.clinic_rescue_invoices,public.clinic_billing_customers,public.clinic_rescue_payment_evidence to ecn_billing_executor;
grant select(id,account_id,location_id,kind,approved_at,snapshot) on public.clinic_rescue_reports to ecn_billing_executor;
grant update(status) on public.clinic_rescue_invoices to ecn_billing_executor;
grant insert on public.clinic_rescue_payment_evidence to ecn_billing_executor;
create policy billing_executor_invoice_read on public.clinic_rescue_invoices for select to ecn_billing_executor using(environment='test');
create policy billing_executor_invoice_update on public.clinic_rescue_invoices for update to ecn_billing_executor using(environment='test') with check(environment='test');
create policy billing_executor_customer_read on public.clinic_billing_customers for select to ecn_billing_executor using(environment='test');
create policy billing_executor_report_read on public.clinic_rescue_reports for select to ecn_billing_executor using(kind='settlement' and approved_at is not null);
create policy billing_executor_evidence_read on public.clinic_rescue_payment_evidence for select to ecn_billing_executor using(environment='test');
create policy billing_executor_evidence_insert on public.clinic_rescue_payment_evidence for insert to ecn_billing_executor with check(environment='test');
create function ecn_billing_private.record_test_rescue_payment(
 p_event text,p_report uuid,p_account uuid,p_location uuid,p_invoice text,p_customer text,
 p_amount bigint,p_currency text,p_paid_at timestamptz
) returns text language plpgsql security definer set search_path='' as $$
declare v_status text;
begin
 if session_user <> 'ecn_billing_test' then raise exception 'Restricted billing login required'; end if;
 if p_event is null or p_event !~ '^evt_[A-Za-z0-9]+$' or p_paid_at is null
 or p_paid_at > now()+interval '5 minutes' then raise exception 'Invalid payment evidence'; end if;
 select i.status into v_status from public.clinic_rescue_invoices i
 join public.clinic_billing_customers c on c.account_id=i.account_id and c.environment=i.environment
 join public.clinic_rescue_reports r on r.id=i.report_id and r.account_id=i.account_id
 where i.report_id=p_report and i.environment='test' and i.account_id=p_account
 and r.location_id=p_location and r.kind='settlement' and r.approved_at is not null
 and r.snapshot->>'currency'=i.currency and r.snapshot->>'share_minor'=i.amount_minor::text
 and i.stripe_invoice_id=p_invoice and c.stripe_customer_id=p_customer
 and i.amount_minor=p_amount and i.currency=p_currency
 for update of i;
 if not found then return 'mismatch'; end if;
 if exists(select 1 from public.clinic_rescue_payment_evidence where environment='test' and event_id=p_event and report_id<>p_report)
 then raise exception 'Payment event identity conflict'; end if;
 if v_status='paid' then
 if exists(select 1 from public.clinic_rescue_payment_evidence where environment='test' and report_id=p_report
 and stripe_invoice_id=p_invoice and stripe_customer_id=p_customer and amount_minor=p_amount and currency=p_currency and paid_at=p_paid_at)
 then return 'existing'; end if;
 return 'mismatch';
 end if;
 if v_status<>'open' then return 'mismatch'; end if;
 insert into public.clinic_rescue_payment_evidence(environment,event_id,report_id,stripe_invoice_id,stripe_customer_id,amount_minor,currency,paid_at)
 values ('test',p_event,p_report,p_invoice,p_customer,p_amount,p_currency,p_paid_at);
 update public.clinic_rescue_invoices set status='paid' where report_id=p_report and environment='test';
 return 'paid';
end $$;

revoke all on function ecn_billing_private.record_test_rescue_payment(text,uuid,uuid,uuid,text,text,bigint,text,timestamptz) from public;
grant create on schema ecn_billing_private to ecn_billing_executor;
alter function ecn_billing_private.record_test_rescue_payment(text,uuid,uuid,uuid,text,text,bigint,text,timestamptz) owner to ecn_billing_executor;
revoke create on schema ecn_billing_private from ecn_billing_executor;
grant execute on function ecn_billing_private.record_test_rescue_payment(text,uuid,uuid,uuid,text,text,bigint,text,timestamptz) to ecn_billing_test;
commit;
