"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const {EventEmitter}=require("node:events");
const {openTestBillingPool}=require("../rescue-stripe-db-pool");
const env={ECN_BILLING_ENV:"test",ECN_BILLING_DB_ENABLED:"true",ECN_BILLING_TEST_DATABASE_URL:"postgresql://ecn_billing_test:fixture@billing.example.test/fixture",ECN_BILLING_TEST_DB_HOST:"billing.example.test",ECN_BILLING_TEST_DB_CA:"-----BEGIN CERTIFICATE-----"};
const valid={role:"ecn_billing_test",database:"fixture",tls:true};
function fixture(rows=[valid],failure=false){
 const calls=[];let instance;
 class Pool extends EventEmitter{
  constructor(config){super();instance=this;this.config=config;this.ends=0;}
  async query(sql,args){calls.push({sql,args});if(failure)throw Error("private connection detail");return {rows};}
  async end(){this.ends++;}
 }
 return {Pool,calls,get instance(){return instance;}};
}
test("disabled configuration never constructs pool",async()=>{
 const f=fixture();await assert.rejects(openTestBillingPool({env:{...env,ECN_BILLING_DB_ENABLED:"false"},Pool:f.Pool}));assert.equal(f.instance,undefined);
});
test("verified pool forwards parameters and closes once",async()=>{
 const f=fixture();const p=await openTestBillingPool({env,Pool:f.Pool});
 assert.equal(f.instance.config.ssl.rejectUnauthorized,true);
 assert.match(f.calls[0].sql,/pg_stat_ssl/);
 await p.query("select $1",[42]);assert.deepEqual(f.calls[1],{sql:"select $1",args:[42]});
 await Promise.all([p.close(),p.close()]);assert.equal(f.instance.ends,1);
 await assert.rejects(p.query("select 1"),/closed/);assert.equal(f.calls.length,2);
});
for(const [name,rows] of [["wrong role",[{...valid,role:"postgres"}]],["wrong database",[{...valid,database:"other"}]],["no TLS",[{...valid,tls:false}]],["unknown TLS",[{...valid,tls:null}]],["no rows",[]],["multiple rows",[valid,valid]]]){
 test("reject "+name+" and close pool",async()=>{const f=fixture(rows);await assert.rejects(openTestBillingPool({env,Pool:f.Pool}),/not verified/);assert.equal(f.instance.ends,1);});
}
test("startup failure closes pool and redacts details",async()=>{
 const f=fixture([],true);await assert.rejects(openTestBillingPool({env,Pool:f.Pool}),{message:"Test billing database connection not verified"});assert.equal(f.instance.ends,1);
});
test("idle errors report sanitized message",async()=>{
 const f=fixture();const errors=[];const p=await openTestBillingPool({env,Pool:f.Pool,onIdleError:m=>errors.push(m)});
 f.instance.emit("error",Error("private connection detail"));assert.deepEqual(errors,["Billing database idle connection failed"]);await p.close();
});
test("throwing idle reporter does not crash pool",async()=>{
 const f=fixture();const p=await openTestBillingPool({env,Pool:f.Pool,onIdleError:()=>{throw Error("reporter failed");}});assert.doesNotThrow(()=>f.instance.emit("error",Error("idle")));await p.close();
});
