'use strict';
const {test}=require('node:test'),A=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {createClinicTenantApi}=require('../clinic-tenant');
const {createWorkspaceIntelligenceRead}=require('../workspace-intelligence-read');
const C=require('../workspace-intelligence-contract');
const raw=require('./ws04b-fictional-cards.json');
const S={accountId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',locationId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'};
const user='dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const id=n=>'cccccccc-cccc-4ccc-8ccc-'+String(n).padStart(12,'0');
const cards=raw.map((c,n)=>({...c,source:{...S,conversationId:id(n+1),channel:c.source.channel,sourceRevision:c.source.sourceRevision}}));
const row=c=>({account_id:S.accountId,location_id:S.locationId,conversation_id:c.source.conversationId,source_revision:c.source.sourceRevision,channel:c.source.channel,engine_contract_digest:C.ENGINE,projection:c});
const env={RENDER_SERVICE_NAME:'eden-webhook-staging',EDEN_WS04B_INTELLIGENCE_READ:'1',SUPABASE_URL:'https://fictional.invalid',SUPABASE_SECRET_KEY:'mock-secret',EDEN_WS04B_ACCOUNT_ID:S.accountId,EDEN_WS04B_LOCATION_ID:S.locationId};
const response=x=>({ok:true,status:200,json:async()=>x});
function mock({rows=cards.map(row),member=true,location=true,config=env,validToken=true,revokeAfterRead=false,storeUnavailable=false}={}){
 const calls=[];
 const tenant=createClinicTenantApi({url:env.SUPABASE_URL,publishableKey:'mock-publishable',fetchImpl:async(u,o)=>{
   calls.push({u,o});
   if(u.endsWith('/auth/v1/user'))return validToken?response({id:user}):{ok:false,status:401};
   if(u.includes('clinic_memberships?'))return response(member&&!(revokeAfterRead&&calls.some(x=>x.u.includes('clinic_conversation_intelligence_preview?')))?[{account_id:S.accountId,user_id:user}]:[]);
   if(u.includes('clinic_locations?'))return response(location?[{id:S.locationId,account_id:S.accountId}]:[]);
   throw Error('Unexpected request');
 }});
 const reader=createWorkspaceIntelligenceRead({tenant,env:config,fetchImpl:async(u,o)=>{calls.push({u,o});return storeUnavailable?{ok:false,status:503}:response(rows);}});
 return {reader,tenant,calls};
}
const req={query:S,clinicUserId:user,clinicToken:'mock-user-token'};
test('all 12 WS03 fictional projections satisfy unchanged closed contracts',()=>{
 A.ok(cards.every(c=>C.validateCard(c,S)));A.equal(cards.filter(c=>c.humanReviewRequired).length,9);
 A.equal(cards.filter(c=>c.status==='safety_review').length,1);
});
test('real existing tenant authentication and read adapter use bearer-scoped membership + location before server GET',async()=>{
 const m=mock();const identity=await m.tenant.authenticate('Bearer mock-user-token');
 A.equal(identity.userId,user);
 const out=await m.reader.read({query:S,clinicToken:identity.token,clinicUserId:identity.userId});
 A.ok(C.validateEnvelope(out,S));A.equal(out.cards.length,12);A.equal(out.truncated,false);
 A.equal(m.calls.length,6);
 A.ok(m.calls.slice(0,3).every(x=>x.o.headers.Authorization==='Bearer mock-user-token'));
 A.equal(m.calls[3].o.method,'GET');A.equal(m.calls[3].o.headers.apikey,'mock-secret');
 A.equal(m.calls[3].o.redirect,'error');A.equal(m.calls[3].o.body,undefined);
 const u=new URL(m.calls[3].u);A.equal(u.searchParams.get('account_id'),'eq.'+S.accountId);A.equal(u.searchParams.get('location_id'),'eq.'+S.locationId);
 A.doesNotMatch(JSON.stringify(out),/mock-secret|mock-user-token|fixture-tenant|transcript/);
});
test('default off, production even with flag off-gate, invalid/missing identity, malformed scope, wrong membership/location',async()=>{
 for(const config of [{...env,EDEN_WS04B_ACCOUNT_ID:''},{...env,EDEN_WS04B_INTELLIGENCE_READ:'0'},{...env,RENDER_SERVICE_NAME:'eden-webhook'}]){
   const m=mock({config});A.equal(m.reader.enabled,false);await A.rejects(m.reader.read(req),{status:404});A.equal(m.calls.length,0);
 }
 for(const bad of [{...req,clinicToken:null},{...req,query:{accountId:[S.accountId],locationId:S.locationId}},{...req,query:{...S,other:'x'}}]){
   const m=mock();await A.rejects(m.reader.read(bad),e=>[400,401].includes(e.status));A.equal(m.calls.length,0);
 }
 for(const opts of [{member:false},{location:false}]){
   const m=mock(opts);await A.rejects(m.reader.read(req),{status:403});A.equal(m.calls.length,2);
 }
 const wrong=mock();await A.rejects(wrong.reader.read({...req,query:{...S,locationId:user}}),{status:403});A.equal(wrong.calls.length,0);
 const m=mock({validToken:false});A.deepEqual(await m.tenant.authenticate('Bearer bogus'),{error:401});
});
test('mismatched scope, revision, source, engine, duplicate and raw extra data fail whole response closed',async()=>{
 const variations=[
   r=>r.account_id=user,r=>r.location_id=user,r=>r.source_revision=99,r=>r.engine_contract_digest='wrong',r=>r.channel='sms',
   r=>r.projection.source.accountId=user,r=>r.projection.transcript='raw',r=>r.projection.executionAuthorized=true,
   r=>r.projection.operationalFacts.booking='confirmed',r=>r.projection.requests[0].contactMode='telephone_callback'
 ];
 for(const change of variations){
   const r=structuredClone(row(cards[0]));change(r);
   await A.rejects(mock({rows:[r]}).reader.read(req),{status:503});
 }
 await A.rejects(mock({rows:[row(cards[0]),row(cards[0])]}).reader.read(req),{status:503});
});
test('safety and history constraints never allow a safety row to carry ordinary action candidates',()=>{
 const c=structuredClone(cards.find(c=>c.status==='safety_review'));c.requests=structuredClone(cards[0].requests);A.equal(C.validateCard(c,S),false);
 const x=structuredClone(cards.find(c=>c.status==='no_open_request'));x.requests=structuredClone(cards[0].requests);A.equal(C.validateCard(x,S),false);
 const y=structuredClone(cards.find(c=>c.requests.some(r=>r.contactMode)));y.requests[0].contactObservations[0].state='withdrawn';A.equal(C.validateCard(y,S),false);
});
test('empty available store distinct from rejection; bounded data reports truncation',async()=>{
 const empty=await mock({rows:[]}).reader.read(req);A.equal(empty.cards.length,0);A.equal(empty.truncated,false);
 const many=Array.from({length:101},(_,i)=>{const c=structuredClone(cards[0]);c.source.conversationId=id(i+1);return row(c);});
 const out=await mock({rows:many}).reader.read(req);A.equal(out.cards.length,100);A.equal(out.truncated,true);
});
test('membership revoked after store read and unavailable store fail closed without retries',async()=>{
 const revoked=mock({revokeAfterRead:true});await A.rejects(revoked.reader.read(req),{status:403});A.equal(revoked.calls.filter(x=>x.u.includes('clinic_conversation_intelligence_preview?')).length,1);
 const down=mock({storeUnavailable:true});await A.rejects(down.reader.read(req),{status:503});A.equal(down.calls.length,3);
});
test('real index registers exactly one GET behind existing auth; SQL is a draft with no staff write/read grants',()=>{
 const source=fs.readFileSync(path.join(__dirname,'../index.js'),'utf8');
 A.match(source,/app\.get\("\/clinic\/conversation-intelligence", requireClinicUser, clinicRoute\(workspaceIntelligenceRead\.read\)\)/);
 A.doesNotMatch(source,/app\.(?:post|put|patch|delete)\("\/clinic\/conversation-intelligence"/);
 const sql=fs.readFileSync(path.join(__dirname,'../docs/ws04b/PROPOSED_READ_STORE.sql'),'utf8');
 A.match(sql,/enable row level security/i);A.match(sql,/revoke all[^;]+authenticated, service_role/i);
 A.match(sql,/grant select[^;]+service_role/i);A.doesNotMatch(sql,/grant (?:insert|update|delete|all)/i);
});
