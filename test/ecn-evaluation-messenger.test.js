const test=require("node:test");
const assert=require("node:assert/strict");
const {scope,createReader,begin,finish,evaluate}=require("../scripts/ecn-evaluation-messenger.cjs");
const {outcomeKey}=require("../outcome-ledger");
const cfg={environment:"dedicated-staging-test",syntheticOnly:true,accountId:"12345678-1234-4234-8234-123456789012",
  locationId:"12345678-1234-4234-8234-123456789013",pageId:"123456",senderId:"654321",conversationId:"t_test123",
  supabaseProjectRef:"syntheticproject123",bookingMode:"staff",deployedBuild:"abc123",expectedOutcome:"one_confirmed",expectedAppointmentAt:"2099-12-28T07:00:00Z"};
const thread=outcomeKey("clinic_messenger_thread",cfg.accountId,cfg.locationId,cfg.pageId,cfg.senderId),event=outcomeKey("clinic_messenger_turn",thread,"mid.test"),key=outcomeKey("case",event);
const baseMessage={id:"old",created_time:"2026-01-01T00:00:00Z",from:{id:cfg.senderId},message:"old private content"};
function provider({wrongParticipant=false,partial=false,foreign=false}={}) {
  let finished=false;const requests=[];
  const time=new Date(Date.now()+2000).toISOString();
  const turn={event_key:event,conversation_key:thread,received_at:time,state:"sent",case_key:key,draft:{reply:"Request received."}};
  const outcome={event_key:key,account_id:cfg.accountId,location_id:cfg.locationId,channel:"facebook_messenger",kind:"booking.requested",status:"AWAITING_CLINIC",details:{pageId:cfg.pageId,senderId:cfg.senderId}};
  const staff={event_key:key,account_id:cfg.accountId,location_id:cfg.locationId,action:"booked"};
  async function fetchImpl(url,options){
    const u=new URL(url);requests.push({u,options});
    assert.equal(options.method,"GET");assert.equal(options.redirect,"error");assert.equal(u.searchParams.has("access_token"),false);
    if(u.hostname==="graph.facebook.com"){
      assert.equal(options.headers.Authorization,"Bearer test-token");
      if(u.pathname.endsWith("/messages"))return Response.json({data:finished?[{id:"mid.out",created_time:new Date(Date.now()+3000).toISOString(),from:{id:cfg.pageId},message:"Request received."},
        {id:"mid.test",created_time:time,from:{id:cfg.senderId},message:"Book please"},...(!partial?[baseMessage]:[])]:[baseMessage],...(partial&&finished?{paging:{next:"unused"}}:{})});
      return Response.json({id:cfg.conversationId,participants:{data:[{id:cfg.pageId},{id:wrongParticipant?"999999":cfg.senderId}]}});
    }
    assert.equal(u.hostname,cfg.supabaseProjectRef+".supabase.co");assert.equal(options.headers.apikey,"test-db-key");
    const name=u.pathname.split("/").at(-1);
    const data=finished?({clinic_outcomes:[foreign?{...outcome,location_id:"wrong"}:outcome],clinic_native_calendar_entries:[{id:"calendar",location_id:cfg.locationId,source_event_key:key,starts_at:cfg.expectedAppointmentAt,ends_at:"2099-12-28T08:00:00Z",cancelled:false}],
      clinic_followup_actions:[staff],clinic_followup_states:[staff],clinic_messenger_deliveries:[],clinic_messenger_turns:[turn]}[name]??[]):[];
    if(name==="clinic_outcomes"){assert.equal(u.searchParams.get("account_id"),"eq."+cfg.accountId);assert.equal(u.searchParams.get("details->>senderId"),"eq."+cfg.senderId);}
    if(name==="clinic_messenger_turns")assert.equal(u.searchParams.get("conversation_key"),"eq."+thread);
    if(["clinic_native_calendar_entries","clinic_followup_states","clinic_messenger_deliveries"].includes(name))assert.ok((u.searchParams.get("event_key")||u.searchParams.get("source_event_key")).includes(key));
    return Response.json(data,{headers:{"content-range":data.length?"0-"+(data.length-1)+"/"+data.length:"*/0"}});
  }
  return {reader:createReader(cfg,{metaToken:"test-token",dbKey:"test-db-key",fetchImpl}),requests,complete:()=>{finished=true;}};
}
test("live observer correlates exact inbound IDs, page message and scoped SQL records without claiming delivery",async()=>{
  const p=provider(),baseline=await begin(p.reader);
  assert.equal(baseline.baselineIds[0],"old");
  assert.ok(!JSON.stringify(baseline).includes("old private content"));
  p.complete();const r=await finish(p.reader,baseline);
  assert.equal(r.transcript.length,2);
  assert.equal(r.observation.status,"observed_checks_match");
  assert.equal(r.observation.patientDelivery,"unknown_no_patient_receipt");
  assert.equal(r.observation.correlations[0].eventKey,event);
  assert.equal(r.observation.correlations[0].pageTextMatches[0],"mid.out");
  assert.equal(r.observation.calendar.afterActive,1);
  assert.ok(!JSON.stringify(r).includes("test-token")&&!JSON.stringify(r).includes("test-db-key"));
});
test("wrong participant stops before reading Graph messages or database",async()=>{
  const p=provider({wrongParticipant:true});
  await assert.rejects(begin(p.reader),/exact dedicated/);assert.equal(p.requests.length,1);
});
test("missing Graph page for the test time window is not a pass",async()=>{
  const p=provider({partial:true}),baseline=await begin(p.reader);p.complete();
  await assert.rejects(finish(p.reader,baseline),/history window is incomplete/);
});
test("foreign database row is rejected",async()=>{
  const p=provider({foreign:true}),baseline=await begin(p.reader);p.complete();
  await assert.rejects(finish(p.reader,baseline),/Out-of-scope outcome/);
});
test("no known patient-side delivery or exact turn correlation never yields observed match",()=>{
  const blank={calendar:[],outcomes:[],staff:[]},after={...blank,turns:[],effective:[]};
  const a=evaluate(blank,after,[{id:"different",role:"patient",timestamp:"2099-01-01T00:00:00Z"}],{...scope(cfg),expectedOutcome:"no_change"});
  assert.equal(a.status,"incomplete_evidence");assert.equal(a.patientDelivery,"unknown_no_patient_receipt");
});
test("reject non-test scope, missing build and missing appointment expectation",()=>{
  for(const input of [{...cfg,syntheticOnly:false},{...cfg,deployedBuild:undefined},{...cfg,expectedAppointmentAt:null}])
    assert.throws(()=>scope(input));
});
