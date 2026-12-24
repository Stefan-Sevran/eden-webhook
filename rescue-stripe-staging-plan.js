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
 const preflight = [
 "do $preflight$ begin",
 " if to_regclass('public.clinic_accounts') is null or to_regclass('public.clinic_rescue_reports') is null then raise exception 'Missing prerequisite tables'; end if;",
 " if to_regclass('public.clinic_billing_customers') is not null or to_regclass('public.clinic_rescue_invoices') is not null or to_regclass('public.clinic_rescue_payment_evidence') is not null or to_regnamespace('ecn_billing_private') is not null or exists(select 1 from pg_roles where rolname in ('ecn_billing_test','ecn_billing_executor')) then raise exception 'Billing objects already exist'; end if;",
 "end $preflight$;"
 ].join("\n");
 return {projectId, sql:["begin;",preflight,...parts,"commit;"].join("\n")};
}
module.exports={buildStagingProvisioningPlan,STAGING_PROJECT};
