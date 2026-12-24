import {PGlite} from '@electric-sql/pglite';
import assert from 'node:assert/strict';
import plan from '../rescue-stripe-staging-plan.js';
const {sql}=plan.buildStagingProvisioningPlan(plan.STAGING_PROJECT);
const grant='grant execute on function ecn_billing_private.record_test_rescue_payment(text,uuid,uuid,uuid,text,text,bigint,text,timestamptz) to ecn_billing_test;';
const transfer='alter function ecn_billing_private.record_test_rescue_payment(text,uuid,uuid,uuid,text,text,bigint,text,timestamptz) owner to ecn_billing_executor;';
assert.ok(sql.indexOf(grant)>=0 && sql.indexOf(grant)<sql.indexOf(transfer));
const db=new PGlite();
try {
 await db.exec("create role managed_admin nosuperuser createrole noinherit; create role billing_executor nologin noinherit; create role billing_login nologin; create schema billing_private authorization managed_admin; grant billing_executor to managed_admin with admin true, set false, inherit false; set role managed_admin;");
 await db.exec("create function billing_private.reconcile() returns text language sql security definer set search_path='' as 'select ''ok''::text'; revoke all on function billing_private.reconcile() from public; grant usage on schema billing_private to billing_login,billing_executor; grant execute on function billing_private.reconcile() to billing_login; grant create on schema billing_private to billing_executor; grant billing_executor to managed_admin with set true, inherit false; alter function billing_private.reconcile() owner to billing_executor; revoke set option for billing_executor from managed_admin; revoke create on schema billing_private from billing_executor;");
 const result=await db.query("select has_function_privilege('billing_login','billing_private.reconcile()','EXECUTE') as allowed,pg_has_role('managed_admin','billing_executor','SET') as can_set,has_schema_privilege('billing_executor','billing_private','CREATE') as can_create");
 assert.deepEqual(result.rows,[{allowed:true,can_set:false,can_create:false}]);
 await assert.rejects(db.exec("grant execute on function billing_private.reconcile() to managed_admin;"),/permission denied/);
 console.log('PASS managed non-superuser ownership transfer, preserved execution grant and removed temporary privileges');
} finally {await db.close();}
