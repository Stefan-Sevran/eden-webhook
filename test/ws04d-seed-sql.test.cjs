'use strict';
const {test}=require('node:test'),A=require('node:assert/strict');
const P=require('../workspace-intelligence-staging-plan.json');
const {generate}=require('../scripts/ws04d/seed-plan.cjs');
const user='dddddddd-dddd-4ddd-8ddd-dddddddddddd',unverified='eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
test('in-memory PostgreSQL: complete fictional seed atomic, one staff identity, no operational writes, repeat refused',async()=>{
 const {PGlite}=await import('@electric-sql/pglite');
 const db=new PGlite();
 try{
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
   create schema auth;
   create table auth.users(id uuid primary key,email_confirmed_at timestamptz);
   create table public.clinic_accounts(id uuid primary key,name text not null,messenger_paused boolean not null);
   create table public.clinic_locations(id uuid primary key,account_id uuid references public.clinic_accounts(id),name text not null,timezone text,alert_email text);
   create table public.clinic_memberships(account_id uuid references public.clinic_accounts(id),user_id uuid references auth.users(id),role text,primary key(account_id,user_id));
   create table public.clinic_channel_connections(account_id uuid,location_id uuid);
   insert into auth.users values ('${user}',now()), ('${unverified}',null);`);
  await A.rejects(db.exec(generate(unverified)));await db.exec('rollback');
  A.equal((await db.query('select count(*)::int as n from public.clinic_accounts')).rows[0].n,0);
  await db.exec(generate(user));
  A.deepEqual((await db.query('select id,name,messenger_paused from public.clinic_accounts')).rows,[{id:P.accountId,name:P.accountName,messenger_paused:true}]);
  A.deepEqual((await db.query('select account_id,user_id,role from public.clinic_memberships')).rows,[{account_id:P.accountId,user_id:user,role:'staff'}]);
  A.equal((await db.query('select count(*)::int as n from public.clinic_conversation_intelligence_preview')).rows[0].n,12);
  A.equal((await db.query('select count(*)::int as n from public.clinic_channel_connections')).rows[0].n,0);
  await A.rejects(db.exec(generate(user)));await db.exec('rollback');
  A.equal((await db.query('select count(*)::int as n from public.clinic_conversation_intelligence_preview')).rows[0].n,12);
  const table='public.clinic_conversation_intelligence_preview';
  await db.exec('set role authenticated');await A.rejects(db.query('select * from '+table));await db.exec('reset role');
  await db.exec('set role service_role');A.equal((await db.query('select count(*)::int as n from '+table)).rows[0].n,12);
  await A.rejects(db.query('delete from '+table));await db.exec('reset role');
 }finally{await db.close();}
});
