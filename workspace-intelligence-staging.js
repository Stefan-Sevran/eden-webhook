'use strict';
// WS-04D: strict deployment adapter. WS-04B generic reader retained unchanged.
const P=Object.freeze(require('./workspace-intelligence-staging-plan.json'));
const C=require('./workspace-intelligence-contract');
const {createWorkspaceIntelligenceRead}=require('./workspace-intelligence-read');
function createHostedWorkspaceIntelligenceRead({tenant,env=process.env,fetchImpl=fetch}){
 const normalized=typeof env.SUPABASE_URL==='string'?env.SUPABASE_URL.replace(/\/$/,''):'';
 const allowed=env.RENDER_SERVICE_NAME===P.serviceName&&normalized===P.supabaseUrl&&
  env.EDEN_WS04B_ACCOUNT_ID===P.accountId&&env.EDEN_WS04B_LOCATION_ID===P.locationId&&
  C.uuid(env.EDEN_WS04D_USER_ID)&&env.EDEN_WS04D_USER_ID!==P.accountId&&env.EDEN_WS04D_USER_ID!==P.locationId;
 const identity=env.EDEN_WS04D_USER_ID;
 const inner=createWorkspaceIntelligenceRead({tenant,env:{...env,EDEN_WS04B_INTELLIGENCE_READ:allowed?env.EDEN_WS04B_INTELLIGENCE_READ:'0'},fetchImpl});
 return Object.freeze({enabled:inner.enabled,async read(req){
  if(!inner.enabled)throw Object.assign(Error('Conversation intelligence unavailable'),{status:404});
  if(req.clinicUserId!==identity)throw Object.assign(Error('Conversation intelligence unavailable'),{status:403});
  return inner.read(req);
 }});
}
module.exports={createHostedWorkspaceIntelligenceRead};
