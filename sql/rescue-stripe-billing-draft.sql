-- Draft schema for local validation; not a deployed migration.
create table public.clinic_billing_customers (
 account_id uuid not null references public.clinic_accounts(id),
 environment text not null check(environment in ('test','live')),
 billing_email text not null check(length(trim(billing_email)) between 3 and 254),
 stripe_customer_id text check(stripe_customer_id ~ '^cus_[A-Za-z0-9]+$'),
 primary key(account_id,environment),
 unique(environment,stripe_customer_id)
);
create table public.clinic_rescue_invoices (
 report_id uuid not null references public.clinic_rescue_reports(id),
 environment text not null check(environment in ('test','live')),
 account_id uuid not null,
 amount_minor bigint not null check(amount_minor>0 and amount_minor<=9007199254740991),
 currency text not null check(currency in ('PHP','THB','USD')),
 stripe_invoice_id text check(stripe_invoice_id ~ '^in_[A-Za-z0-9]+$'),
 status text not null default 'reserved' check(status in ('reserved','draft','open','paid','void','uncollectible','reconcile')),
 created_at timestamptz not null default now(),
 primary key(report_id,environment),
 unique(environment,stripe_invoice_id),
 foreign key(account_id,environment) references public.clinic_billing_customers(account_id,environment),
 check(status in ('reserved','reconcile') or stripe_invoice_id is not null)
);
alter table public.clinic_billing_customers enable row level security;
alter table public.clinic_rescue_invoices enable row level security;
revoke all on public.clinic_billing_customers,public.clinic_rescue_invoices from public,anon,authenticated,service_role;
grant select,insert on public.clinic_billing_customers,public.clinic_rescue_invoices to service_role;
grant update(stripe_customer_id,billing_email) on public.clinic_billing_customers to service_role;
grant update(stripe_invoice_id,status) on public.clinic_rescue_invoices to service_role;

create function public.validate_rescue_invoice_reservation() returns trigger
language plpgsql security invoker set search_path='' as $$
declare r public.clinic_rescue_reports;
begin
 select * into r from public.clinic_rescue_reports where id=new.report_id;
 if not found or r.kind <> 'settlement' or r.approved_at is null
 or r.account_id is distinct from new.account_id
 or r.snapshot->>'currency' is distinct from new.currency
 or (r.snapshot->>'share_minor')::bigint is distinct from new.amount_minor
 or r.checkout_url is not null then
  raise exception 'Invoice must match an approved settlement without checkout';
 end if;
 if new.status <> 'reserved' or new.stripe_invoice_id is not null then
  raise exception 'New invoices must start reserved';
 end if;
 return new;
end $$;
revoke all on function public.validate_rescue_invoice_reservation() from public,anon,authenticated;
create trigger validate_rescue_invoice_reservation before insert on public.clinic_rescue_invoices
for each row execute function public.validate_rescue_invoice_reservation();
