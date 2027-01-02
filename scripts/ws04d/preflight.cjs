'use strict';
// One optional read-only HTTP GET to the exact existing staging service.
// Never logs config values or keys. No API model calls.
const P=require('../../workspace-intelligence-staging-plan.json');
async function main(){
 const r=await fetch('https://eden-webhook-staging.onrender.com/clinic/public-config',{redirect:'error',cache:'no-store',signal:AbortSignal.timeout(90000)});
 if(!r.ok)throw Error('Staging public config HTTP '+r.status);
 const d=await r.json();
 const projectMatches=typeof d.supabaseUrl==='string'&&d.supabaseUrl.replace(/\/$/,'')===P.supabaseUrl;
 console.log(JSON.stringify({status:projectMatches?'staging_project_matches':'held_project_mismatch',projectMatches,publishableKeyConfigured:typeof d.publishableKey==='string'&&d.publishableKey.length>0,featureFlagExposed:Object.hasOwn(d,'workspaceIntelligenceReadAvailable'),featureFlagEnabled:d.workspaceIntelligenceReadAvailable===true},null,2));
 if(!projectMatches||typeof d.publishableKey!=='string'||!d.publishableKey||d.workspaceIntelligenceReadAvailable===true)process.exitCode=1;
}
if(process.argv.length!==3||process.argv[2]!=='inspect-current-staging'){console.error('Usage: node scripts/ws04d/preflight.cjs inspect-current-staging');process.exitCode=1;}
else main().catch(e=>{console.error(e.message);process.exitCode=1;});
