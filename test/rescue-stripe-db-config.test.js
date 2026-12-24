"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const {createTestBillingDbConfig}=require("../rescue-stripe-db-config");
const base={
 ECN_BILLING_ENV:"test",ECN_BILLING_DB_ENABLED:"true",
 ECN_BILLING_TEST_DATABASE_URL:"postgresql://ecn_billing_test:fictional@billing.example.test:5432/fixture",
 ECN_BILLING_TEST_DB_HOST:"billing.example.test",
 ECN_BILLING_TEST_DB_CA:"-----BEGIN CERTIFICATE-----\nfixture only\n-----END CERTIFICATE-----"
};
test("explicit test configuration requires verified TLS and bounded pool",()=>{
 const c=createTestBillingDbConfig(base);
 assert.equal(c.ssl.rejectUnauthorized,true);
 assert.equal(c.ssl.ca,base.ECN_BILLING_TEST_DB_CA);
 assert.equal(c.max,3);assert.equal(c.connectionTimeoutMillis,5000);
 assert.equal(c.statement_timeout,10000);assert.equal(c.idleTimeoutMillis,30000);
 assert.equal(c.application_name,"ecn-rescue-billing-test");
});
for(const [name,patch] of [
 ["disabled",{ECN_BILLING_DB_ENABLED:"false"}],
 ["missing activation",{ECN_BILLING_DB_ENABLED:undefined}],
 ["live mode",{ECN_BILLING_ENV:"live"}],
 ["missing environment",{ECN_BILLING_ENV:undefined}],
 ["missing URL",{ECN_BILLING_TEST_DATABASE_URL:undefined}],
 ["malformed URL",{ECN_BILLING_TEST_DATABASE_URL:"not-a-url"}],
 ["wrong protocol",{ECN_BILLING_TEST_DATABASE_URL:base.ECN_BILLING_TEST_DATABASE_URL.replace("postgresql:","http:")}],
 ["wrong host",{ECN_BILLING_TEST_DB_HOST:"other.example.test"}],
 ["missing host",{ECN_BILLING_TEST_DB_HOST:undefined}],
 ["missing password",{ECN_BILLING_TEST_DATABASE_URL:base.ECN_BILLING_TEST_DATABASE_URL.replace(":fictional","")}],
 ["missing database",{ECN_BILLING_TEST_DATABASE_URL:base.ECN_BILLING_TEST_DATABASE_URL.replace("/fixture","/")}],
 ["privileged login",{ECN_BILLING_TEST_DATABASE_URL:base.ECN_BILLING_TEST_DATABASE_URL.replace("ecn_billing_test","postgres")}],
 ["malformed login encoding",{ECN_BILLING_TEST_DATABASE_URL:base.ECN_BILLING_TEST_DATABASE_URL.replace("ecn_billing_test","%ZZ")}],
 ["TLS downgrade",{ECN_BILLING_TEST_DATABASE_URL:base.ECN_BILLING_TEST_DATABASE_URL+"?sslmode=disable"}],
 ["TLS override",{ECN_BILLING_TEST_DATABASE_URL:base.ECN_BILLING_TEST_DATABASE_URL+"?sslmode=require"}],
 ["URL fragment",{ECN_BILLING_TEST_DATABASE_URL:base.ECN_BILLING_TEST_DATABASE_URL+"#fragment"}],
 ["missing CA",{ECN_BILLING_TEST_DB_CA:undefined}],
 ["invalid CA marker",{ECN_BILLING_TEST_DB_CA:"not a certificate"}]
]){
 test("reject "+name,()=>assert.throws(()=>createTestBillingDbConfig({...base,...patch}),e=>e instanceof Error&&!e.message.includes("fictional")));
}
test("dedicated pooler-style username accepted",()=>{
 const c=createTestBillingDbConfig({...base,ECN_BILLING_TEST_DATABASE_URL:base.ECN_BILLING_TEST_DATABASE_URL.replace("ecn_billing_test","ecn_billing_test.project123")});
 assert.equal(c.ssl.rejectUnauthorized,true);
});
