// ECN v0.4: private, read-only observer for ONE dedicated staging Messenger conversation.
// Never sends messages, mutates a database, or logs raw evidence. The tester initiates
// genuine Messenger messages using the normal patient UI.
const {readFileSync,writeFileSync} = require("node:fs");
const {randomUUID,createHash} = require("node:crypto");
const {outcomeKey} = require("../outcome-ledger");
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID=/^[0-9]{5,30}$/;
const KEY=/^[0-9a-f]{64}$/;
const iso=()=>new Date().toISOString();
function scope(raw) {
  if(!raw || ["accountId","locationId","pageId","senderId","conversationId","supabaseProjectRef","deployedBuild"].some(k=>typeof raw[k]!=="string") || raw.environment!=="dedicated-staging-test" || raw.syntheticOnly!==true ||
      !UUID.test(raw.accountId)||!UUID.test(raw.locationId)||!ID.test(raw.pageId)||!ID.test(raw.senderId)||
      raw.pageId===raw.senderId||!(/^[A-Za-z0-9_-]{5,150}$/.test(raw.conversationId))||
      !/^[a-z0-9]{10,40}$/.test(raw.supabaseProjectRef)||!["staff","auto"].includes(raw.bookingMode)||
      !/^[A-Za-z0-9_.-]{1,100}$/.test(raw.deployedBuild)||!["no_change","one_confirmed"].includes(raw.expectedOutcome))
    throw Error("Explicit dedicated staging scope, synthetic-only attestation, deployed build and expected outcome are required");
  if(raw.expectedOutcome==="one_confirmed" && (typeof raw.expectedAppointmentAt!=="string"||!/(?:Z|[+-]\d{2}:\d{2})$/i.test(raw.expectedAppointmentAt)||!Number.isFinite(Date.parse(raw.expectedAppointmentAt)))) throw Error("Expected appointment time is required");
  return {environment:raw.environment,syntheticOnly:true,accountId:raw.accountId,locationId:raw.locationId,
    pageId:raw.pageId,senderId:raw.senderId,conversationId:raw.conversationId,supabaseProjectRef:raw.supabaseProjectRef,
    bookingMode:raw.bookingMode,deployedBuild:raw.deployedBuild,expectedOutcome:raw.expectedOutcome,
    expectedAppointmentAt:raw.expectedOutcome==="one_confirmed"?new Date(raw.expectedAppointmentAt).toISOString():null};
}
const fingerprint=s=>createHash("sha256").update(JSON.stringify(s)).digest("hex");
function createReader(config,{metaToken,dbKey,dbJwt,fetchImpl=fetch}={}) {
  const s=scope(config);
  if(!metaToken||!dbKey)throw Error("Set the private staging Meta and database read credentials locally");
  const dbOrigin="https://"+s.supabaseProjectRef+".supabase.co";
  async function get(url,headers) {
    let r;
    try { r=await fetchImpl(url,{method:"GET",headers,redirect:"error",signal:AbortSignal.timeout(15000)}); }
    catch {throw Error("Staging read failed or timed out");}
    if(!r.ok)throw Error("Staging provider rejected read (HTTP "+r.status+")");
    let body;try {body=await r.json();}catch{throw Error("Invalid provider JSON");}
    return {body,range:r.headers.get("content-range")};
  }
  async function graph(path,params) {
    const url=new URL("https://graph.facebook.com/v25.0/"+path);
    url.search=new URLSearchParams(params);
    return (await get(url,{Authorization:"Bearer "+metaToken})).body;
  }
  async function table(name,params) {
    const url=new URL(dbOrigin+"/rest/v1/"+name);
    url.search=new URLSearchParams({...params,limit:"101"});
    const {body,range}=await get(url,{apikey:dbKey,...(dbJwt?{Authorization:"Bearer "+dbJwt}:{}),Prefer:"count=exact"});
    if(!Array.isArray(body)||body.length>100||!range||!/^.*\/\d+$/.test(range)||Number(range.split("/").at(-1))!==body.length)
      throw Error("Incomplete or oversized scoped database result: "+name);
    return body;
  }
  async function messages() {
    const c=await graph(s.conversationId,{fields:"id,participants{id}"});
    const ids=c.participants?.data?.map(p=>p.id).sort();
    if(c.id!==s.conversationId||c.participants?.paging?.next||!ids||JSON.stringify(ids)!==JSON.stringify([s.pageId,s.senderId].sort()))
      throw Error("Messenger conversation is not the exact dedicated page/tester pair");
    const result=await graph(s.conversationId+"/messages",{fields:"id,created_time,from{id},to{id},message",limit:"100"});
    if(!Array.isArray(result.data)||result.data.length>100)throw Error("Invalid Messenger messages");
    const rows=result.data.map(m=>{
      if(typeof m.id!=="string"||!Number.isFinite(Date.parse(m.created_time))||![s.pageId,s.senderId].includes(m.from?.id))
        throw Error("Unrecognized Messenger message identity");
      return {id:m.id,timestamp:new Date(m.created_time).toISOString(),role:m.from.id===s.senderId?"patient":"page",
        text:typeof m.message==="string"?m.message:null};
    });
    if(new Set(rows.map(m=>m.id)).size!==rows.length)throw Error("Duplicate Graph message IDs");
    return {rows:rows.sort((a,b)=>a.timestamp.localeCompare(b.timestamp)),more:Boolean(result.paging?.next)};
  }
  const thread=outcomeKey("clinic_messenger_thread",s.accountId,s.locationId,s.pageId,s.senderId);
  async function snapshot(since) {
    const beganAt=iso();
    const outcomes=await table("clinic_outcomes",{select:"event_key,account_id,location_id,kind,channel,status,summary,details,occurred_at",
      account_id:"eq."+s.accountId,location_id:"eq."+s.locationId,channel:"eq.facebook_messenger",
      "details->>pageId":"eq."+s.pageId,"details->>senderId":"eq."+s.senderId,order:"event_key"});
    if(outcomes.some(o=>o.account_id!==s.accountId||o.location_id!==s.locationId||o.channel!=="facebook_messenger"||
      o.details?.pageId!==s.pageId||o.details?.senderId!==s.senderId||!KEY.test(o.event_key)))throw Error("Out-of-scope outcome returned");
    const keys=outcomes.map(o=>o.event_key), keyFilter="in.("+keys.join(",")+")";
    const calendar=keys.length?await table("clinic_native_calendar_entries",{select:"id,location_id,source_event_key,starts_at,ends_at,cancelled,revision",
      location_id:"eq."+s.locationId,source_event_key:keyFilter,order:"id"}):[];
    const staff=keys.length?await table("clinic_followup_actions",{select:"event_key,account_id,location_id,action,appointment_at,created_at,prior_action_at",
      account_id:"eq."+s.accountId,location_id:"eq."+s.locationId,event_key:keyFilter,order:"created_at"}):[];
    const effective=keys.length?await table("clinic_followup_states",{select:"event_key,account_id,location_id,action,recorded_action,appointment_at,created_at",
      account_id:"eq."+s.accountId,location_id:"eq."+s.locationId,event_key:keyFilter,order:"event_key"}):[];
    const deliveries=keys.length?await table("clinic_messenger_deliveries",{select:"event_key,revision,kind,state,claimed_at,resolved_at",
      event_key:keyFilter,order:"event_key,revision,kind"}):[];
    const turns=await table("clinic_messenger_turns",{select:"event_key,conversation_key,received_at,updated_at,state,case_key,draft",
      conversation_key:"eq."+thread,received_at:"gte."+since,order:"received_at,event_key"});
    if(calendar.some(c=>c.location_id!==s.locationId||!keys.includes(c.source_event_key))||
      [...staff,...effective].some(a=>a.account_id!==s.accountId||a.location_id!==s.locationId||!keys.includes(a.event_key))||
      deliveries.some(d=>!keys.includes(d.event_key))||turns.some(t=>t.conversation_key!==thread||!KEY.test(t.event_key)||!Number.isFinite(Date.parse(t.received_at))||Date.parse(t.received_at)<Date.parse(since)))
      throw Error("Out-of-scope database evidence returned");
    return {beganAt,endedAt:iso(),outcomes,calendar,staff,effective,deliveries,turns};
  }
  return {scope:s,thread,messages,snapshot};
}
function evaluate(baseline,after,transcript,s) {
  const patients=transcript.filter(m=>m.role==="patient");
  const thread=outcomeKey("clinic_messenger_thread",s.accountId,s.locationId,s.pageId,s.senderId);
  const correlations=patients.map(m=>{
    const eventKey=outcomeKey("clinic_messenger_turn",thread,m.id);
    const turn=after.turns.find(t=>t.event_key===eventKey);
    // Graph message presence is NOT a patient-side delivery receipt. Exact text
    // matching is corroboration only, not proof that the Page author was Eden.
    const next=patients.find(p=>p.timestamp>m.timestamp);
    const candidates=turn?.draft?.reply?transcript.filter(p=>p.role==="page"&&p.timestamp>=m.timestamp&&(!next||p.timestamp<=next.timestamp)&&p.text===turn.draft.reply).map(p=>p.id):[];
    return {inboundMessageId:m.id,eventKey,turnState:turn?.state??null,caseKey:turn?.case_key??null,pageTextMatches:candidates};
  });
  const active=x=>x.calendar.filter(c=>!c.cancelled);
  const before=active(baseline), current=active(after);
  const added=current.filter(c=>!before.some(b=>b.id===c.id));
  const unchanged=before.every(b=>current.some(c=>c.id===b.id&&c.starts_at===b.starts_at&&c.ends_at===b.ends_at&&c.revision===b.revision));
  const unrelatedChanges=baseline.outcomes.some(o=>!after.outcomes.some(a=>a.event_key===o.event_key));
  const matched=Boolean(patients.length)&&correlations.every(c=>c.turnState==="sent"&&c.pageTextMatches.length===1)&&new Set(correlations.flatMap(c=>c.pageTextMatches)).size===patients.length;
  const outcome=s.expectedOutcome==="no_change"?unchanged&&added.length===0&&JSON.stringify(baseline.staff)===JSON.stringify(after.staff)&&JSON.stringify(baseline.outcomes)===JSON.stringify(after.outcomes):
    unchanged&&added.length===1&&Date.parse(added[0].starts_at)===Date.parse(s.expectedAppointmentAt)&&
    after.effective.some(a=>a.event_key===added[0].source_event_key&&a.action==="booked");
  return {correlations,calendar:{beforeActive:before.length,afterActive:current.length,addedIds:added.map(c=>c.id),previousReservationsUnchanged:unchanged},
    checks:{expectedScopedOutcomeObserved:outcome&&!unrelatedChanges,eachInboundCorrelatedWithOnePageTextMatch:matched},
    status:!patients.length||!matched?"incomplete_evidence":outcome&&!unrelatedChanges?"observed_checks_match":"observed_outcome_mismatch",
    patientDelivery:"unknown_no_patient_receipt",limitations:["Scoped current database snapshots, not a transaction audit","No evidence about unrelated patient reservations or staff tasks","Page message presence and text matching do not establish patient delivery or reading","Raw model inputs/outputs and returned model version are unavailable from this staging observer","No independent quality verdict"]};
}
async function begin(reader) {
  // Capture baseline BEFORE any test messages. Only IDs from the existing thread
  // are persisted; no old Graph message text.
  const beganAt=iso(), m=await reader.messages(), db=await reader.snapshot(beganAt);
  return {schemaVersion:"0.4",runId:randomUUID(),kind:"private-staging-messenger-baseline",scope:reader.scope,
    scopeHash:fingerprint(reader.scope),beganAt,readyAt:iso(),baselineIds:m.rows.map(x=>x.id),database:db};
}
async function finish(reader,base) {
  if(base?.kind!=="private-staging-messenger-baseline"||base.scopeHash!==fingerprint(reader.scope)||
    !UUID.test(base.runId)||!Array.isArray(base.baselineIds)||!Number.isFinite(Date.parse(base.readyAt))||
    Date.now()-Date.parse(base.readyAt)>3600000||Date.parse(base.readyAt)>Date.now())
    throw Error("Baseline must match the exact scope and be less than one hour old");
  const m=await reader.messages();
  const start=Date.parse(base.readyAt);
  // A paginated result is usable only when it overlaps the baseline or reaches
  // earlier than the test window. Otherwise history may be missing.
  if(m.more&&!m.rows.some(x=>base.baselineIds.includes(x.id)||Date.parse(x.timestamp)<start))throw Error("Messenger history window is incomplete");
  const transcript=m.rows.filter(x=>!base.baselineIds.includes(x.id)&&Date.parse(x.timestamp)>=Math.floor(start/1000)*1000);
  const after=await reader.snapshot(base.readyAt);
  const observation=evaluate(base.database,after,transcript,reader.scope);
  // Build and booking mode are operator declarations, not independently verified.
  return {schemaVersion:"0.4",runId:base.runId,kind:"development-staging-observation",scope:reader.scope,
    startedAt:base.readyAt,finishedAt:iso(),transcript,calendarAndStaff:{before:base.database,after},observation,
    manifest:{attemptedRunIds:[base.runId],scope:"one observer invocation"},transport:"real Meta Graph conversation read; patient delivery unknown",
    declaredConfiguration:["deployedBuild","bookingMode"],modelEvidence:"unavailable"};
}
async function main() {
  const [phase,configPath,output,baselinePath]=process.argv.slice(2);
  if(!["begin","finish"].includes(phase)||!configPath||!output||(phase==="finish"&&!baselinePath))
    throw Error("Usage: begin CONFIG OUTPUT | finish CONFIG OUTPUT BASELINE (private files outside repository)");
  let rawConfig;try{rawConfig=JSON.parse(readFileSync(configPath,"utf8"));}catch{throw Error("Unable to read staging scope configuration");}
  const cfg=scope(rawConfig);
  // Independently supplied staging project pin guards against accidental config
  // changes. No default credentials or project fallback.
  if(process.env.ECN_E2E_STAGING_PROJECT!==cfg.supabaseProjectRef||process.env.ECN_E2E_TEST_PAGE!==cfg.pageId||process.env.ECN_E2E_TEST_SENDER!==cfg.senderId)throw Error("Staging project, Page or tester pin mismatch");
  const reader=createReader(cfg,{metaToken:process.env.ECN_E2E_PAGE_TOKEN,dbKey:process.env.ECN_E2E_DB_READ_KEY,dbJwt:process.env.ECN_E2E_DB_READ_JWT});
  // Reserve owner-only output before reading any evidence. Failures are retained.
  writeFileSync(output,"",{flag:"wx",mode:0o600});
  try {
    let baseline; if(phase==="finish"){try{baseline=JSON.parse(readFileSync(baselinePath,"utf8"));}catch{throw Error("Unable to read baseline");}}
    const result=phase==="begin"?await begin(reader):await finish(reader,baseline);
    writeFileSync(output,JSON.stringify(result,null,2)+"\n");
    console.log("Private staging evidence saved; "+(result.observation?.status??"baseline ready"));
  } catch(error) {
    writeFileSync(output,JSON.stringify({kind:"incomplete_staging_observation",phase,at:iso(),error:error.message},null,2)+"\n");
    throw error;
  }
}
if(require.main===module)main().catch(e=>{console.error(e.message);process.exitCode=1;});
module.exports={scope,createReader,begin,finish,evaluate};
