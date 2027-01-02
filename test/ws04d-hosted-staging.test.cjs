'use strict';
const {test}=require('node:test'),A=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const P=require('../workspace-intelligence-staging-plan.json'),C=require('../workspace-intelligence-contract');
const {createHostedWorkspaceIntelligenceRead}=require('../workspace-intelligence-staging');
const {createClinicTenantApi}=require('../clinic-tenant');
const {rows,generate}=require('../scripts/ws04d/seed-plan.cjs');
const user='dddddddd-dddd-4ddd-8ddd-dddddddddddd',other='eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const S={accountId:P.accountId,locationId:P.locationId};
const env={RENDER_SERVICE_NAME:P.serviceName,SUPABASE_URL:P.supabaseUrl,SUPABASE_SECRET_KEY:'fictional',EDEN_WS04B_INTELLIGENCE_READ:'1',EDEN_WS04B_ACCOUNT_ID:P.accountId,EDEN_WS04B_LOCATION_ID:P.locationId,EDEN_WS04D_USER_ID:user};
const req={clinicUserId:user,clinicToken:'fictional',query:S};
function model(config=env,{revoke=false}={}){
 let calls=[],read=false;
 const response=x=>({ok:true,json:async()=>x});
 const tenant=createClinicTenantApi({url:P.supabaseUrl,publishableKey:'fictional',fetchImpl:async(u,opts)=>{
  calls.push(u);A.equal(opts.headers.Authorization,'Bearer fictional');
  if(u.includes('clinic_memberships?'))return response(revoke&&read?[]:[{account_id:P.accountId,user_id:user}]);
  if(u.includes('clinic_locations?'))return response([{account_id:P.accountId,id:P.locationId}]);
  throw Error('Unexpected mock request');
 }});
 const reader=createHostedWorkspaceIntelligenceRead({tenant,env:config,fetchImpl:async(u,opts)=>{
  calls.push(u);read=true;A.equal(opts.method,'GET');A.equal(opts.headers.apikey,'fictional');
  return response(rows().map(p=>({account_id:P.accountId,location_id:P.locationId,conversation_id:p.source.conversationId,source_revision:p.source.sourceRevision,channel:p.source.channel,engine_contract_digest:C.ENGINE,projection:p})));
 }});
 return {reader,calls};
}
test('explicit service, exact staging project, fixed scope and dedicated user are all required; deny by default',async()=>{
 for(const change of [{RENDER_SERVICE_NAME:'eden-webhook'},{SUPABASE_URL:'https://qsdvriukwxcgkeciwoxz.supabase.co'},{SUPABASE_URL:P.supabaseUrl+'/rest/v1'},{EDEN_WS04B_INTELLIGENCE_READ:'0'},{EDEN_WS04B_ACCOUNT_ID:other},{EDEN_WS04B_LOCATION_ID:other},{EDEN_WS04D_USER_ID:''}]){
  const m=model({...env,...change});A.equal(m.reader.enabled,false);await A.rejects(m.reader.read(req),{status:404});A.equal(m.calls.length,0);
 }
});
test('dedicated user and exact scope only; neither foreign staff nor other clinic reaches store',async()=>{
 const m=model();await A.rejects(m.reader.read({...req,clinicUserId:other}),{status:403});
 await A.rejects(m.reader.read({...req,query:{...S,locationId:other}}),{status:403});A.equal(m.calls.length,0);
});
test('12 fictional cards use real frozen reader and tenant adapter; reauthorization still required',async()=>{
 const m=model(),out=await m.reader.read(req);A.ok(C.validateEnvelope(out,S));A.equal(out.cards.length,12);A.equal(out.cards.filter(x=>x.humanReviewRequired).length,9);A.equal(m.calls.length,5);
 const revoked=model(env,{revoke:true});await A.rejects(revoked.reader.read(req),{status:403});A.equal(revoked.calls.length,5);
});
test('seed plan is deterministic, refuses arbitrary or existing fixture ID as user, no connection or operational inserts',()=>{
 A.throws(()=>generate('x'));A.throws(()=>generate(P.accountId));
 const sql=generate(user);A.equal(sql,generate(user));A.match(sql,/email_confirmed_at is not null/);A.match(sql,/Dedicated user already belongs/);A.match(sql,/Preview table already exists/);A.match(sql,/messenger_paused\) values/);A.match(sql,/,'staff'\)/);
 A.doesNotMatch(sql,/insert into public\.(?:clinic_channel_connections|clinic_outcomes|clinic_native_calendar_entries|clinic_messenger_turns)\b/i);
 A.ok(rows().every(p=>C.validateCard(p,S)));
});
test('actual deployed index uses staging wrapper behind original authentication, no write route',()=>{
 const s=fs.readFileSync(path.join(__dirname,'../index.js'),'utf8');
 A.match(s,/const workspaceIntelligenceRead = createHostedWorkspaceIntelligenceRead\(\{tenant:clinicTenantApi\}\)/);
 A.match(s,/workspaceIntelligenceReadAvailable: workspaceIntelligenceRead.enabled/);
 A.match(s,/app\.get\("\/clinic\/conversation-intelligence", requireClinicUser, clinicRoute\(workspaceIntelligenceRead.read\)\)/);
 A.doesNotMatch(s,/app\.(?:post|put|patch|delete)\("\/clinic\/conversation-intelligence"/);
});
