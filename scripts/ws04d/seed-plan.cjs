'use strict';
// Prints SQL ONLY. Never connects, executes SQL, or accepts arbitrary data.
const fs=require('node:fs'),path=require('node:path');
const C=require('../../workspace-intelligence-contract');
const P=require('../../workspace-intelligence-staging-plan.json');
const raw=require('../../test/ws04b-fictional-cards.json');
const quote=s=>"'"+String(s).replaceAll("'","''")+"'";
function rows(){
 const scope={accountId:P.accountId,locationId:P.locationId};
 if(raw.length!==12||P.conversationIds.length!==12||new Set(P.conversationIds).size!==12)throw Error('Fixture identities invalid');
 return raw.map((c,i)=>{
  const p={...c,source:{...scope,conversationId:P.conversationIds[i],channel:c.source.channel,sourceRevision:c.source.sourceRevision}};
  if(!C.validateCard(p,scope))throw Error('Fixture invalid');
  return p;
 });
}
function generate(userId){
 if(!C.uuid(userId)||[P.accountId,P.locationId,...P.conversationIds].includes(userId))throw Error('Dedicated verified fictional staff auth UUID required');
 const a=quote(P.accountId),l=quote(P.locationId),u=quote(userId);
 const draft=fs.readFileSync(path.resolve(__dirname,'../../docs/ws04b/PROPOSED_READ_STORE.sql'),'utf8');
 const ddl=draft.replace(/^begin;$/m,'').replace(/^commit;$/m,'');
 const values=rows().map(p=>'('+[a,l,quote(p.source.conversationId),p.source.sourceRevision,quote(p.source.channel),quote(C.ENGINE),quote(JSON.stringify(p))+'::jsonb'].join(',')+')').join(',\n');
 return `-- REVIEW ONLY. Intended project: ${P.supabaseUrl}
-- DO NOT RUN on production. Explicit hosted write approval required.
begin;
do $ws04d$
begin
 if not exists (select 1 from auth.users where id=${u} and email_confirmed_at is not null) then raise exception 'Dedicated verified auth user required'; end if;
 if exists (select 1 from public.clinic_memberships where user_id=${u}) then raise exception 'Dedicated user already belongs to a clinic'; end if;
 if exists (select 1 from public.clinic_accounts where id=${a} or name=${quote(P.accountName)}) or
    exists (select 1 from public.clinic_locations where id=${l}) then raise exception 'Fixture scope already exists'; end if;
 if to_regclass('public.clinic_conversation_intelligence_preview') is not null then raise exception 'Preview table already exists; review before proceeding'; end if;
end $ws04d$;
${ddl}
insert into public.clinic_accounts(id,name,messenger_paused) values (${a},${quote(P.accountName)},true);
insert into public.clinic_locations(id,account_id,name,timezone,alert_email) values (${l},${a},${quote(P.locationName)},'Asia/Manila',null);
insert into public.clinic_memberships(account_id,user_id,role) values (${a},${u},'staff');
insert into public.clinic_conversation_intelligence_preview(account_id,location_id,conversation_id,source_revision,channel,engine_contract_digest,projection) values
${values};
do $ws04d$
begin
 if (select count(*) from public.clinic_conversation_intelligence_preview where account_id=${a} and location_id=${l})<>12 or
    exists (select 1 from public.clinic_channel_connections where account_id=${a} or location_id=${l}) then raise exception 'Fixture isolation failed'; end if;
end $ws04d$;
commit;
`;
}
if(require.main===module){
 if(process.argv.length!==4||process.argv[2]!=='prepare'){console.error('Usage: node scripts/ws04d/seed-plan.cjs prepare <dedicated-auth-user-uuid>');process.exitCode=1;}
 else try{process.stdout.write(generate(process.argv[3]));}catch(e){console.error(e.message);process.exitCode=1;}
}
module.exports={generate,rows};
