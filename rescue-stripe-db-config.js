"use strict";

// Pure configuration; no connection or deployment. Pool constructor is injected later.
// Dedicated staging login must be provisioned separately with least privilege.
function createTestBillingDbConfig(env){
 if(env.ECN_BILLING_ENV!=="test"||env.ECN_BILLING_DB_ENABLED!=="true")
  throw Error("Test billing database not explicitly enabled");
 let url;
 try{url=new URL(env.ECN_BILLING_TEST_DATABASE_URL||"");}catch{throw Error("Invalid test billing database configuration");}
 if(!["postgres:","postgresql:"].includes(url.protocol)||!url.hostname||!url.username||!url.password||
 !url.pathname||url.pathname==="/"||url.search||url.hash)
  throw Error("Invalid test billing database configuration");
 // Do not accept URL parameters that can override verified TLS or pool settings.
 const host=env.ECN_BILLING_TEST_DB_HOST;
 if(typeof host!=="string"||!host||url.hostname!==host)
  throw Error("Test billing database host mismatch");
 let user;
 try{user=decodeURIComponent(url.username);}catch{throw Error("Invalid billing database login");}
 if(!/^ecn_billing_test(?:\.[a-z0-9]+)?$/.test(user))
  throw Error("Dedicated test billing login required");
 const ca=env.ECN_BILLING_TEST_DB_CA;
 if(typeof ca!=="string"||!ca.includes("-----BEGIN CERTIFICATE-----"))
  throw Error("Trusted database CA required");
 return {connectionString:url.toString(),ssl:{rejectUnauthorized:true,ca},
 max:3,connectionTimeoutMillis:5000,idleTimeoutMillis:30000,
 statement_timeout:10000,application_name:"ecn-rescue-billing-test"};
}
module.exports={createTestBillingDbConfig};
