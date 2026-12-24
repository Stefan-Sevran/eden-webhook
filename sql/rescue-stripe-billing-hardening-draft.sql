-- R6.1 additive draft. Apply after rescue-stripe-billing-draft.sql in isolated tests only.
-- No production migration or live payment authorization.
create function public.guard_rescue_invoice_update() returns trigger
language plpgsql security invoker set search_path='' as $$
begin
 if (new.report_id,new.environment,new.account_id,new.amount_minor,new.currency,new.created_at)
 is distinct from (old.report_id,old.environment,old.account_id,old.amount_minor,old.currency,old.created_at)
 then raise exception 'Immutable settlement identity'; end if;
 if old.stripe_invoice_id is not null and new.stripe_invoice_id is distinct from old.stripe_invoice_id
 then raise exception 'Immutable Stripe invoice identity'; end if;
 if new.status is distinct from old.status and not (
 (old.status='reserved' and new.status in ('draft','reconcile')) or
 (old.status='draft' and new.status in ('open','void','reconcile')) or
 (old.status='open' and new.status in ('paid','void','uncollectible','reconcile'))
 ) then raise exception 'Invalid invoice status transition'; end if;
 if new.stripe_invoice_id is distinct from old.stripe_invoice_id
 and not (old.status='reserved' and new.status in ('draft','reconcile'))
 then raise exception 'Invoice identity assignment requires reservation'; end if;
 return new;
end $$;
revoke all on function public.guard_rescue_invoice_update() from public,anon,authenticated;
create trigger guard_rescue_invoice_update before update on public.clinic_rescue_invoices
for each row execute function public.guard_rescue_invoice_update();

create function public.guard_billing_customer_update() returns trigger
language plpgsql security invoker set search_path='' as $$
begin
 if (new.account_id,new.environment) is distinct from (old.account_id,old.environment)
 then raise exception 'Immutable billing account identity'; end if;
 if old.stripe_customer_id is not null and new.stripe_customer_id is distinct from old.stripe_customer_id
 then raise exception 'Immutable Stripe customer identity'; end if;
 return new;
end $$;
revoke all on function public.guard_billing_customer_update() from public,anon,authenticated;
create trigger guard_billing_customer_update before update on public.clinic_billing_customers
for each row execute function public.guard_billing_customer_update();
