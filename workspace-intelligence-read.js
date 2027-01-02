'use strict';
const C=require('./workspace-intelligence-contract');
const fail=status=>Object.assign(Error('Conversation intelligence unavailable'),{status});
const isEnabled=(env,tenant)=>env.RENDER_SERVICE_NAME==='eden-webhook-staging'&&env.EDEN_WS04B_INTELLIGENCE_READ==='1'&&tenant.enabled===true&&Boolean(env.SUPABASE_URL&&env.SUPABASE_SECRET_KEY)&&C.uuid(env.EDEN_WS04B_ACCOUNT_ID)&&C.uuid(env.EDEN_WS04B_LOCATION_ID);
function createWorkspaceIntelligenceRead({tenant,env=process.env,fetchImpl=fetch}){
  const enabled=isEnabled(env,tenant);
  async function read(req){
    if(!enabled)throw fail(404);
    const accountId=req.query?.accountId,locationId=req.query?.locationId;
    const scope={accountId,locationId};
    if(!C.validScope(scope)||Object.keys(req.query).some(k=>!['accountId','locationId'].includes(k)))throw fail(400);
    if(!req.clinicToken||!C.uuid(req.clinicUserId))throw fail(401);
    if(accountId!==env.EDEN_WS04B_ACCOUNT_ID||locationId!==env.EDEN_WS04B_LOCATION_ID)throw fail(403);
    // The existing requireClinicUser middleware verifies the bearer token remotely.
    // Check BOTH membership and selected location using that user's RLS-scoped token.
    const membershipParams=new URLSearchParams({select:'account_id,user_id',account_id:'eq.'+accountId,user_id:'eq.'+req.clinicUserId,limit:'2'});
    const locationParams=new URLSearchParams({select:'id,account_id',id:'eq.'+locationId,account_id:'eq.'+accountId,limit:'2'});
    async function authorizeScope(){
      let membership,locations;
      try{
        [membership,locations]=await Promise.all([
          tenant.request(req.clinicToken,'clinic_memberships?'+membershipParams),
          tenant.request(req.clinicToken,'clinic_locations?'+locationParams)
        ]);
      }catch{throw fail(403);}
      if(!Array.isArray(membership)||membership.length!==1||membership[0]?.account_id!==accountId||membership[0]?.user_id!==req.clinicUserId||
        !Array.isArray(locations)||locations.length!==1||locations[0]?.id!==locationId||locations[0]?.account_id!==accountId)throw fail(403);
    }
    await authorizeScope();
    // Server-only store. No staff direct grant, no write endpoint, no model invocation.
    const query=new URLSearchParams({select:'account_id,location_id,conversation_id,source_revision,channel,engine_contract_digest,projection',
      account_id:'eq.'+accountId,location_id:'eq.'+locationId,order:'conversation_id.asc',limit:'101'});
    let rows;
    try{
      const result=await fetchImpl(env.SUPABASE_URL.replace(/\/$/,'')+'/rest/v1/clinic_conversation_intelligence_preview?'+query,
        {method:'GET',headers:{apikey:env.SUPABASE_SECRET_KEY},cache:'no-store',redirect:'error',signal:AbortSignal.timeout(10000)});
      if(!result.ok)throw fail(503);
      rows=await result.json();
    }catch{throw fail(503);}
    if(!Array.isArray(rows)||rows.length>101)throw fail(503);
    // No raw JSON, malformed, wrong scope, unexpected engine or duplicate ID is emitted.
    const ids=new Set();
    for(const r of rows){
      const p=r?.projection;
      if(r?.account_id!==accountId||r?.location_id!==locationId||r.engine_contract_digest!==C.ENGINE||
        !C.validateCard(p,scope)||p.source.conversationId!==r.conversation_id||p.source.sourceRevision!==r.source_revision||p.source.channel!==r.channel||ids.has(r.conversation_id))throw fail(503);
      ids.add(r.conversation_id);
    }
    const cards=rows.slice(0,100).map(r=>r.projection);
    const envelope={version:C.VERSION,engineContractDigest:C.ENGINE,scope,cards,truncated:rows.length>100};
    if(!C.validateEnvelope(envelope,scope))throw fail(503);
    // Recheck after the store read to narrow revocation races. The staging gate is not a production authorization design.
    await authorizeScope();
    return envelope;
  }
  return Object.freeze({enabled,read});
}
module.exports={createWorkspaceIntelligenceRead,isEnabled};
