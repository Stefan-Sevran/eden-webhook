"use strict";
const {createTestBillingDbConfig}=require("./rescue-stripe-db-config");

// Pool is injected by the server entrypoint; no automatic connection on import.
async function openTestBillingPool({env,Pool,onIdleError=()=>{}}){
 const config=createTestBillingDbConfig(env);
 if(typeof Pool!=="function"||typeof onIdleError!=="function") throw Error("Billing pool configuration required");
 const pool=new Pool(config);
 let closing;
 const close=()=>closing||(closing=Promise.resolve().then(()=>pool.end()));
 pool.on("error",()=>{try{onIdleError("Billing database idle connection failed");}catch{}});
 try{
  const result=await pool.query("select current_user as role, current_database() as database, (select ssl from pg_catalog.pg_stat_ssl where pid=pg_backend_pid()) as tls");
  const expectedRole=decodeURIComponent(new URL(config.connectionString).username).split(".")[0];
  const expectedDb=decodeURIComponent(new URL(config.connectionString).pathname.slice(1));
  const row=result.rows.length===1?result.rows[0]:null;
  if(!row||row.role!==expectedRole||row.database!==expectedDb||row.tls!==true)
   throw Error("Billing database identity not confirmed");
 }catch{
  try{await close();}catch{}
  throw Error("Test billing database connection not verified");
 }
 return {
  async query(sql,args){
   if(closing) throw Error("Billing database pool closed");
   return pool.query(sql,args);
  },
  close
 };
}
module.exports={openTestBillingPool};
