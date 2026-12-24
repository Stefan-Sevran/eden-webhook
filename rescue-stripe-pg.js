"use strict";
const {Pool}=require("pg");
const {openTestBillingPool}=require("./rescue-stripe-db-pool");

// Explicit invocation only. No network access on import.
async function openPersistentTestBillingDb({env=process.env,onIdleError}={}){
 return openTestBillingPool({env,Pool,onIdleError});
}
module.exports={openPersistentTestBillingDb};
