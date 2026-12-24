"use strict";
const fs = require("node:fs");
const path = require("node:path");
const STAGING_PROJECT = "cjnwvkzqdejozlfswoxp";
const DRAFTS = ["rescue-stripe-billing-draft.sql","rescue-stripe-billing-hardening-draft.sql","rescue-stripe-payment-evidence-draft.sql","rescue-stripe-restricted-role-draft.sql"];
// Offline plan only. The caller must independently verify the actual remote target.
function buildStagingProvisioningPlan(projectId) {
 if (projectId !== STAGING_PROJECT) throw Error("Only the Eden staging project is allowed");
 const parts = DRAFTS.map(name => fs.readFileSync(path.join(__dirname,"sql",name),"utf8"));
 const last = parts.pop();
 if (!/^\s*begin;/im.test(last) || !/commit;\s*$/i.test(last)) throw Error("Unexpected role draft transaction");
 parts.push(last.replace(/^\s*begin;/im,"").replace(/commit;\s*$/i,""));
 // Grant execution while the provisioning administrator still owns the function.
 const executeGrant = "grant execute on function ecn_billing_private.record_test_rescue_payment(text,uuid,uuid,uuid,text,text,bigint,text,timestamptz) to ecn_billing_test;";
 const createGrant = "grant create on schema ecn_billing_private to ecn_billing_executor;";
 if (parts[3].split(executeGrant).length !== 2 || parts[3].split(createGrant).length !== 2) throw Error("Unexpected private function grant sequence");
 parts[3]=parts[3].replace(executeGrant,"").replace(createGrant,()=>executeGrant+"\n"+createGrant);
 // PostgreSQL 16+ managed administrators need SET membership to transfer ownership.
 const ownership = "alter function ecn_billing_private.record_test_rescue_payment(text,uuid,uuid,uuid,text,text,bigint,text,timestamptz) owner to ecn_billing_executor;";
 if (!parts[3].includes(ownership)) throw Error("Unexpected ownership transfer");
 parts[3]=parts[3].replace(ownership,[
 "do $membership$ begin",
 " execute format('grant ecn_billing_executor to %I with set true, inherit false',current_user);",
 "end $membership$;",
 ownership,
 "do $membership$ begin",
 " execute format('revoke ecn_billing_executor from %I',current_user);",
 " if exists(select 1 from pg_auth_members m join pg_roles r on r.oid=m.roleid join pg_roles u on u.oid=m.member join pg_roles g on g.oid=m.grantor where r.rolname='ecn_billing_executor' and not (u.rolname=current_user and g.rolname='supabase_admin' and m.admin_option and not m.set_option and not m.inherit_option)) then raise exception 'Unexpected executor membership remains'; end if;",
 "end $membership$;"
 ].join("\n"));
 const preflight = [
 "do $preflight$ begin",
 " if to_regclass('public.clinic_accounts') is null or to_regclass('public.clinic_rescue_reports') is null then raise exception 'Missing prerequisite tables'; end if;",
 " if to_regclass('public.clinic_billing_customers') is not null or to_regclass('public.clinic_rescue_invoices') is not null or to_regclass('public.clinic_rescue_payment_evidence') is not null or to_regnamespace('ecn_billing_private') is not null or exists(select 1 from pg_roles where rolname in ('ecn_billing_test','ecn_billing_executor')) then raise exception 'Billing objects already exist'; end if;",
 "end $preflight$;"
 ].join("\n");
 const testOnly = [
 "alter table public.clinic_billing_customers add constraint staging_customer_test_only check(environment='test');",
 "alter table public.clinic_rescue_invoices add constraint staging_invoice_test_only check(environment='test');"
 ].join("\n");
 const restrictLegacy = [
 "revoke execute on function public.record_test_rescue_payment(text,uuid,uuid,uuid,text,text,bigint,text,timestamptz) from public,anon,authenticated,service_role;",
 "revoke insert on public.clinic_rescue_payment_evidence from service_role;"
 ].join("\n");
 const assertions = [

 "do $security$ declare t text; begin",
 " if exists(select 1 from unnest(array['anon','authenticated','service_role','ecn_billing_test']) as u(role_name) where has_function_privilege(u.role_name,'public.record_test_rescue_payment(text,uuid,uuid,uuid,text,text,bigint,text,timestamptz)','EXECUTE')) then raise exception 'Legacy reconciliation access remains'; end if;",
 " if has_table_privilege('service_role','public.clinic_rescue_payment_evidence','INSERT') or has_any_column_privilege('service_role','public.clinic_rescue_payment_evidence','INSERT') then raise exception 'Direct payment evidence insertion remains'; end if;",
 " foreach t in array array['clinic_billing_customers','clinic_rescue_invoices','clinic_rescue_payment_evidence'] loop",
 " if not exists(select 1 from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relname=t and c.relrowsecurity) then raise exception 'Billing RLS missing'; end if;",
 " if exists(select 1 from unnest(array['anon','authenticated','ecn_billing_test']) as u(role_name) where has_table_privilege(u.role_name,'public.'||t,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') or has_any_column_privilege(u.role_name,'public.'||t,'SELECT,INSERT,UPDATE,REFERENCES')) then raise exception 'Unexpected billing table access'; end if;",
 " end loop;",
 " if (select count(*) from pg_roles where rolname in ('ecn_billing_test','ecn_billing_executor') and not (rolcanlogin or rolsuper or rolbypassrls or rolcreaterole or rolcreatedb or rolreplication or rolinherit)) <> 2 then raise exception 'Unsafe billing roles'; end if;",
 " if pg_has_role('ecn_billing_test','ecn_billing_executor','MEMBER') then raise exception 'Unexpected executor membership'; end if;",
 " if not exists(select 1 from pg_proc p join pg_namespace n on n.oid=p.pronamespace join pg_roles r on r.oid=p.proowner where n.nspname='ecn_billing_private' and p.proname='record_test_rescue_payment' and p.prosecdef and r.rolname='ecn_billing_executor') then raise exception 'Unsafe private function ownership'; end if;",
 " if exists(select 1 from pg_proc p join pg_namespace n on n.oid=p.pronamespace cross join unnest(array['anon','authenticated','service_role']) as u(role_name) where n.nspname='ecn_billing_private' and (has_function_privilege(u.role_name,p.oid,'EXECUTE') or has_schema_privilege(u.role_name,n.oid,'USAGE'))) then raise exception 'Unexpected private function access'; end if;",
 " if not has_function_privilege('ecn_billing_test','ecn_billing_private.record_test_rescue_payment(text,uuid,uuid,uuid,text,text,bigint,text,timestamptz)','EXECUTE') then raise exception 'Missing billing function access'; end if;",
 "end $security$;"
 ].join("\n");
 return {projectId, sql:["begin;",preflight,...parts,testOnly,restrictLegacy,assertions,"commit;"].join("\n")};
}
module.exports={buildStagingProvisioningPlan,STAGING_PROJECT};
