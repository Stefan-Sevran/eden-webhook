-- R6.2 local PostgreSQL draft; apply after both billing drafts.
-- No live payment support. Trusted backend must verify Stripe signature and payload.
create table public.clinic_rescue_payment_evidence (
 environment text not null check(environment='test'),
 event_id text not null check(event_id ~ '^evt_[A-Za-z0-9]+$'),
 report_id uuid not null,
 stripe_invoice_id text not null check(stripe_invoice_id ~ '^in_[A-Za-z0-9]+$'),
 stripe_customer_id text not null check(stripe_customer_id ~ '^cus_[A-Za-z0-9]+$'),
 amount_minor bigint not null check(amount_minor>0),
 currency text not null check(currency in ('PHP','THB','USD')),
 paid_at timestamptz not null,
 reconciled_at timestamptz not null default now(),
 primary key(environment,event_id),
 unique(report_id,environment),
 foreign key(report_id,environment) references public.clinic_rescue_invoices(report_id,environment)
);
alter table public.clinic_rescue_payment_evidence enable row level security;
revoke all on public.clinic_rescue_payment_evidence from public,anon,authenticated,service_role;
grant select,insert on public.clinic_rescue_payment_evidence to service_role;

create function public.require_rescue_payment_evidence() returns trigger
language plpgsql security invoker set search_path='' as $$
begin
 if new.status='paid' and old.status is distinct from 'paid' and not exists (
 select 1 from public.clinic_rescue_payment_evidence e
 join public.clinic_billing_customers c on c.account_id=new.account_id and c.environment=new.environment
 where e.report_id=new.report_id and e.environment=new.environment
 and e.stripe_invoice_id=new.stripe_invoice_id and e.stripe_customer_id=c.stripe_customer_id
 and e.amount_minor=new.amount_minor and e.currency=new.currency
 ) then raise exception 'Matching payment evidence required'; end if;
 return new;
end $$;
revoke all on function public.require_rescue_payment_evidence() from public,anon,authenticated;
create trigger require_rescue_payment_evidence before update on public.clinic_rescue_invoices
for each row execute function public.require_rescue_payment_evidence();

-- One statement/transaction, serialized by invoice row lock.
-- Caller must supply only authenticated, validated Stripe payment data.
create function public.record_test_rescue_payment(
 p_event text,p_report uuid,p_account uuid,p_location uuid,p_invoice text,p_customer text,
 p_amount bigint,p_currency text,p_paid_at timestamptz
) returns text language plpgsql security invoker set search_path='' as $$
declare v_status text;
begin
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
revoke all on function public.record_test_rescue_payment(text,uuid,uuid,uuid,text,text,bigint,text,timestamptz) from public,anon,authenticated;
grant execute on function public.record_test_rescue_payment(text,uuid,uuid,uuid,text,text,bigint,text,timestamptz) to service_role;
