"use strict";
// Evaluation only. The evaluator must not send messages or perform external actions.
function createRecoveryWorker({db,evaluate,evaluatorVersion,leaseSeconds=60,maxAttempts=5,retrySeconds=30}={}){
 if(!db||typeof db.query!=="function"||typeof evaluate!=="function")throw Error("Recovery worker dependencies required");
 for(const [v,min,max] of [[leaseSeconds,10,300],[maxAttempts,1,20],[retrySeconds,1,3600]])if(!Number.isInteger(v)||v<min||v>max)throw Error("Invalid recovery worker configuration");
 if(evaluatorVersion!==undefined&&(typeof evaluatorVersion!=="string"||!evaluatorVersion.trim()||evaluatorVersion.trim().length>100))throw Error("Invalid evaluator version");
 let active=false;
 async function tick(){
 if(active)return {status:"busy"};
 active=true;
 try{
 await db.query("select public.review_exhausted_clinic_recovery_jobs($1)",[maxAttempts]);
 const r=await db.query("select * from public.claim_clinic_recovery_job($1,$2)",[leaseSeconds,maxAttempts]);
 if(!r.rows.length)return {status:"idle"};
 const j=r.rows[0];
 let result="retry";
 try{
 const decision=await evaluate(Object.freeze({accountId:j.account_id,locationId:j.location_id,callSid:j.root_call_sid,revision:j.revision}));
 if(evaluatorVersion!==undefined){
 if(decision?.status==="preview"&&String(decision.revision)===String(j.revision)&&decision.identity?.accountId===j.account_id&&decision.identity?.locationId===j.location_id&&decision.identity?.callSid===j.root_call_sid&&decision.decision){
 const saved=await db.query("select public.record_clinic_recovery_decision($1,$2,$3,$4,$5::jsonb) as recorded",[j.lifecycle_id,j.revision,j.lease_token,evaluatorVersion,JSON.stringify(decision.decision)]);
 return {status:saved.rows[0]?.recorded===true?"finished":"stale",requestedResult:"persist_decision"};
 }
 }else if(decision?.status==="done"||decision?.status==="review")result=decision.status;
 }catch{}
 const f=await db.query("select public.finish_clinic_recovery_job($1,$2,$3,$4,$5,$6) as finished",[j.lifecycle_id,j.revision,j.lease_token,result,retrySeconds,maxAttempts]);
 return {status:f.rows[0]?.finished===true?"finished":"stale",requestedResult:result};
 }catch{return {status:"unavailable"};}
 finally{active=false;}
 }
 return {tick};
}
function startRecoveryWorker({worker,intervalMs=5000,onError=()=>{}}={}){
 if(!worker||typeof worker.tick!=="function"||!Number.isInteger(intervalMs)||intervalMs<1000)throw Error("Invalid recovery scheduler");
 let stopped=false,running=false;
 async function run(){
 if(stopped||running)return;
 running=true;
 try{const r=await worker.tick();if(r.status==="unavailable")onError("Recovery worker unavailable");}
 catch{try{onError("Recovery worker failed");}catch{}}
 finally{running=false;}
 }
 const timer=setInterval(()=>{void run();},intervalMs);
 timer.unref?.();
 return {stop(){stopped=true;clearInterval(timer);}};
}
module.exports={createRecoveryWorker,startRecoveryWorker};
