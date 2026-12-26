"use strict";
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {randomUUID}=require("node:crypto");
const {PGlite}=require("@electric-sql/pglite");
const {validateLabConfig,assertLabScope}=require("./direct-durable-events.cjs");
const {createDatabaseMissedCallEvidenceReader}=require("../../missed-call-permission-sources");
const {createMissedCallBookingSource}=require("../../missed-call-booking-source");
const {createEciVoiceEvidenceSource}=require("../../missed-call-eci-voice-source");
const {createUnifiedRecoveryEvaluator}=require("../../missed-call-recovery-evaluator");

const LAB_NAME=/^lab-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SCHEMAS=["clinic-missed-call-lifecycle","clinic-missed-call-direct-identity","clinic-missed-call-facts",
 "clinic-missed-call-booking-links","clinic-eci-voice-evidence","clinic-missed-call-sms-settings",
 "clinic-recovery-sms-permissions","clinic-missed-call-direct-lifecycle"];

function verifiedPrivateDirectory(dir) {
 const s=fs.lstatSync(dir);
 if (!s.isDirectory() || s.isSymbolicLink() || (s.mode&0o077) ||
     (typeof process.getuid==="function" && s.uid!==process.getuid()) || fs.existsSync(path.join(dir,".git")))
   throw Error("Lab storage is not private");
 return dir;
}
function privateRoot(home=os.homedir()) {
 const real=fs.realpathSync(home);
 for(let p=real;;p=path.dirname(p)){
   if(fs.existsSync(path.join(p,".git")))throw Error("Lab home is in a Git worktree");
   if(path.dirname(p)===p)break;
 }
 const dir=path.join(real,".eden-voice-lab");
 try{fs.mkdirSync(dir,{mode:0o700});}catch(e){if(e.code!=="EEXIST")throw e;}
 return verifiedPrivateDirectory(dir);
}
function privateFile(file) {
 const s=fs.lstatSync(file);
 if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1||(s.mode&0o077)||
    (typeof process.getuid==="function"&&s.uid!==process.getuid()))throw Error("Lab marker is not private");
 return file;
}

// This is an intentionally minimal LOCAL test tenant, never a real clinic.
// The only DB engine opened by the CLI is an embedded PGlite data directory.
// No Supabase URL, remote database connection, clinic/customer records or keys.
async function initializeLabDatabase(db, config) {
 validateLabConfig(config);
 const accountId=randomUUID(),locationId=randomUUID();
 await db.exec("create role anon; create role authenticated; create role service_role bypassrls; create table public.clinic_accounts(id uuid primary key); create table public.clinic_locations(id uuid not null,account_id uuid not null,unique(id,account_id));");
 await db.query("insert into public.clinic_accounts values($1)",[accountId]);
 await db.query("insert into public.clinic_locations values($1,$2)",[locationId,accountId]);
 for(const name of SCHEMAS)await db.exec(fs.readFileSync(path.join(__dirname,"../../sql",name+".sql"),"utf8"));
 // Lab-specific durable budget: one root for the lifetime of this database.
 // Not production schema. A second root cannot claim even across processes.
 await db.exec(`create unique index eden_direct_lab_exactly_one_root on public.clinic_missed_call_direct_identity ((true));
 create table public.eden_direct_lab_scope (
  singleton boolean primary key default true check(singleton),
  account_id uuid not null, location_id uuid not null,
  twilio_account_sid text not null, ingress_number text not null,
  agent_id text not null, caller_number text not null, public_url text not null,
  foreign key(location_id,account_id) references public.clinic_locations(id,account_id)
 );
 alter table public.eden_direct_lab_scope enable row level security;
 revoke all on public.eden_direct_lab_scope from public,anon,authenticated,service_role;
 grant select on public.eden_direct_lab_scope to service_role;`);
 await db.query("insert into public.eden_direct_lab_scope(account_id,location_id,twilio_account_sid,ingress_number,agent_id,caller_number,public_url) values($1,$2,$3,$4,$5,$6,$7)",
   [accountId,locationId,config.accountSid,config.ingressNumber,config.agentId,config.callerNumber,config.publicUrl]);
 // No permissions, SMS settings, call facts, ECI outcome or booking are seeded.
}
async function readLabScope(db,config){
 const {rows}=await db.query("select account_id as \"accountId\",location_id as \"locationId\",twilio_account_sid as \"twilioAccountSid\",ingress_number as \"ingressNumber\",agent_id as \"agentId\",caller_number as \"callerNumber\",public_url as \"publicUrl\" from public.eden_direct_lab_scope");
 if(rows.length!==1)throw Error("Lab database scope missing");
 const scope=Object.freeze(rows[0]);assertLabScope(config,scope);
 // Missing/non-unique/invalid lab budget is a startup blocker.
 const indexes=await db.query("select i.indisunique,i.indisvalid,pg_get_indexdef(i.indexrelid) as definition from pg_index i join pg_class c on c.oid=i.indexrelid where c.relname='eden_direct_lab_exactly_one_root' and i.indrelid='public.clinic_missed_call_direct_identity'::regclass");
 const i=indexes.rows[0];
 if(indexes.rows.length!==1||i.indisunique!==true||i.indisvalid!==true||
    !/USING btree \(\(true\)\)$/.test(i.definition))throw Error("Lab one-call budget missing");
 await db.query("select lifecycle_id from public.clinic_missed_call_verified_direct_bindings limit 0");
 return scope;
}
async function prepareLab(config,{home=os.homedir()}={}){
 validateLabConfig(config);
 const name="lab-"+randomUUID(),dir=path.join(privateRoot(home),name),database=path.join(dir,"db");
 fs.mkdirSync(dir,{mode:0o700});fs.mkdirSync(database,{mode:0o700});
 const db=new PGlite(database);
 try{await initializeLabDatabase(db,config);await db.exec("set role service_role");await readLabScope(db,config);}
 finally{await db.close();}
 // Publish the prepared marker only after successful DB close.
 fs.writeFileSync(path.join(dir,"prepared.json"),JSON.stringify({schemaVersion:1}),{mode:0o600,flag:"wx"});
 return {mode:"prepare",lab:name,localDatabaseOnly:true,oneCallBudget:true,liveTestAuthorized:false};
}
async function openLab(name,config,{home=os.homedir()}={}){
 if(typeof name!=="string"||!LAB_NAME.test(name))throw Error("Use a prepared lab name, not a path");
 validateLabConfig(config);
 const dir=verifiedPrivateDirectory(path.join(privateRoot(home),name));
 const database=verifiedPrivateDirectory(path.join(dir,"db"));
 const marker=privateFile(path.join(dir,"prepared.json"));
 if(fs.statSync(marker).size>100||JSON.parse(fs.readFileSync(marker,"utf8")).schemaVersion!==1||
    !fs.existsSync(path.join(database,"PG_VERSION")))throw Error("Prepared lab database missing");
 // An exclusive process lock prevents two independent PGlite engines from
 // writing one on-disk data directory. A crash leaves the lock in place;
 // never clear it automatically or create a fresh DB as an implicit retry.
 const lock=path.join(dir,"active.lock");
 fs.closeSync(fs.openSync(lock,"wx",0o600));
 let db,closed=false;
 async function close(){
   if(closed)return;
   if(db)await db.close();
   fs.unlinkSync(lock);closed=true;
 }
 try{
   db=new PGlite(database);
   await db.exec("set role service_role");
   const scope=await readLabScope(db,config);
   return {db,scope,close};
 }catch(e){await close();throw e;}
}
async function reportLab(db,scope){
 const {rows}=await db.query("select root_call_sid,registration_state,conflicted from public.clinic_missed_call_direct_identity where account_id=$1 and location_id=$2 and twilio_account_sid=$3 and ingress_number=$4 and agent_id=$5 and caller=$6",
   [scope.accountId,scope.locationId,scope.twilioAccountSid,scope.ingressNumber,scope.agentId,scope.callerNumber]);
 if(rows.length>1)throw Error("Lab budget violated");
 const row=rows[0];
 const base={mode:"report",localDatabaseOnly:true,attemptCount:rows.length,
   registrationState:row?.registration_state??null,identityConflict:row?.conflicted??false,
   correlationVerified:false,sharedLifecycleVerified:false,aiChildLegPresent:null,smsDecision:null};
 if(!row)return base;
 const i={accountId:scope.accountId,locationId:scope.locationId,callSid:row.root_call_sid};
 const read=createDatabaseMissedCallEvidenceReader({db,directIdentityEnabled:true,
   booking:createMissedCallBookingSource({db}),conversation:createEciVoiceEvidenceSource({db,interpreterVersion:"lab-v1"})});
 const evidence=await read(i);
 if(evidence.status!=="read"||evidence.identity.connectionMode!=="direct"||evidence.input.call.correlatedAndAuthenticated!==true)return base;
 const decision=await createUnifiedRecoveryEvaluator({db,directIdentityEnabled:true,interpreterVersion:"lab-v1"})(i);
 if(decision.status!=="preview"||decision.decision.sms?.decision==="send")return base;
 return {...base,correlationVerified:true,sharedLifecycleVerified:true,
   aiChildLegPresent:evidence.identity.aiCallSid!==null,smsDecision:decision.decision.sms.decision};
}
module.exports={initializeLabDatabase,readLabScope,prepareLab,openLab,reportLab};
