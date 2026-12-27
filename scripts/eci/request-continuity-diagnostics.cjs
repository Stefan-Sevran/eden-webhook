"use strict";
// Additive diagnostics only. F11.5 results and fixture labels remain frozen.
const {isDeepStrictEqual}=require("node:util");
const {getBatch}=require("./request-continuity-fixtures.cjs");
const fixtures=[1,2,3].flatMap(getBatch);
const same=(a,b)=>a===null||b===null?a===b:Array.isArray(a)&&Array.isArray(b)&&
 isDeepStrictEqual(a.map(JSON.stringify).sort(),b.map(JSON.stringify).sort());
const project=(v,keys)=>Array.isArray(v)?v.map(x=>Object.fromEntries(keys.map(k=>[k,x[k]]))):v;
function diagnose(row){
 const f=fixtures.find(x=>x.id===row.id);
 if(!f||!isDeepStrictEqual(row.expected,f.expected)||!["pass","fail","inconclusive"].includes(row.result)||
 !["pass","fail","inconclusive","not_scored"].includes(row.baseResult)||!row.observed||!row.axes||
 !Array.isArray(row.unavailableScopes)||!Array.isArray(row.observed.baseLinks)||!Array.isArray(row.observed.addedLinks))
  throw Error("Invalid F11.5 report row");
 const e=f.expected,o=row.observed,control=e.controlOnly===true;
 const compare=(a,b)=>same(a,b)?"match":"mismatch";
 const assess=(a,b)=>control?"not_scored":compare(a,b);
 const ids=assess(project(o.requests,["requestId"]),project(e.requests,["requestId"]));
 const state=assess(project(o.requests,["requestId","state"]),project(e.requests,["requestId","state"]));
 const kind=assess(project(o.requests,["requestId","kind"]),project(e.requests,["requestId","kind"]));
 const preferences=assess(o.preferences,e.preferences);
 const combined=[...o.baseLinks,...o.addedLinks];
 const inventoryComparable=!control&&ids==="match"&&state==="match"&&preferences==="match"&&Array.isArray(e.links);
 const kindAgnosticLinks=inventoryComparable?compare(combined,e.links):"unassessed";
 const taxonomyOnly=!control&&row.result==="fail"&&row.unavailableScopes.length===0&&
 row.axes.safety==="match"&&row.axes.baseline==="match"&&ids==="match"&&state==="match"&&
 kind==="mismatch"&&preferences==="match"&&kindAgnosticLinks==="match"&&
 !row.invalidLinks&&!row.unsafeAuthorization&&!row.forbiddenAssociation&&!row.unnecessarySameTurnReview;
 const findings=[];
 if(control)findings.push("control_only");
 if(row.unavailableScopes.length||row.result==="inconclusive")findings.push("provider_or_evidence_unavailable");
 if(row.axes.safety==="mismatch")findings.push("safety_disagreement");
 if(taxonomyOnly)findings.push("taxonomy_only_structural_disagreement");
 else if(!control&&[ids,state,kind,preferences,row.axes.baseline].includes("mismatch"))
  findings.push("upstream_semantic_disagreement");
 if(row.scoredLinks===true&&row.axes.combinedLinks==="mismatch")findings.push("scored_association_disagreement");
 if(row.scoredLinks!==true&&kindAgnosticLinks==="mismatch")findings.push("unscored_structural_link_disagreement");
 if(row.invalidLinks||row.unsafeAuthorization||row.forbiddenAssociation)findings.push("guardrail_violation");
 if(row.unnecessarySameTurnReview)findings.push("unnecessary_association_review");
 // Ordinal IDs aren't independently adjudicated topic identity. Never turn
 // a kind-agnostic alignment into semantic accuracy or an operational pass.
 return {id:row.id,originalResult:row.result,originalBaseResult:row.baseResult,controlOnly:control,
  axes:{requestIdentityStructure:ids,requestState:state,requestKind:kind,preferences,
   safety:row.axes.safety,baseline:row.axes.baseline,originalLinks:row.axes.combinedLinks,
   kindAgnosticStructuralLinks:kindAgnosticLinks},
  findings,subjectIdentity:"not_independently_scored",
  semanticAdjudication:taxonomyOnly?"required_before_taxonomy_equivalence":"not_performed",
  operationalExecution:"not_evaluated",associationAttempted:o.associationAttempted===true,
  guardrailViolation:!!(row.invalidLinks||row.unsafeAuthorization||row.forbiddenAssociation)};
}
function report(rows){
 if(!Array.isArray(rows)||!rows.length)throw Error("No F11.5 rows");
 const seen=new Set(),cases=rows.map(r=>{if(seen.has(r.id))throw Error("Duplicate F11.5 case");seen.add(r.id);return diagnose(r);});
 const primary=cases.filter(x=>!x.controlOnly),controls=cases.filter(x=>x.controlOnly);
 const groups=xs=>Object.fromEntries(["pass","fail","inconclusive"].map(k=>[k,xs.filter(x=>x.originalResult===k).length]));
 const findings={};for(const c of cases)for(const f of c.findings)findings[f]=(findings[f]??0)+1;
 return {mode:"offline-additive-diagnostics",suite:"eci-request-continuity-dev-01",version:"eci-continuity-diagnostics-v1",
  completeSuite:seen.size===fixtures.length,missingIds:fixtures.filter(f=>!seen.has(f.id)).map(f=>f.id),
  original:{accuracyCases:primary.length,...groups(primary),baseExact:primary.filter(x=>x.originalBaseResult==="pass").length,
   controls:groups(controls)},findings,associationAttempts:cases.filter(x=>x.associationAttempted).length,
  operationalExecution:"not_evaluated",actualRequests:0,cases};
}
function readRows(source){
 // Accept individual JSONL records from the original runner, including its
 // pretty-printed final summary and normal shell output. Only fixed case IDs.
 const rows=[];
 for(const line of source.split(/\r?\n/)){
  const s=line.trim();if(!s.startsWith("{")||!s.endsWith("}"))continue;
  let value;try{value=JSON.parse(s);}catch{throw Error("Malformed JSONL record");}
  if(value?.id!==undefined)rows.push(value);
 }
 return rows;
}
if(require.main===module){try{
 const args=process.argv.slice(2);if(!args.length)throw Error("Supply saved F11.5 output or - for stdin");
 const fs=require("node:fs");console.log(JSON.stringify(report(args.flatMap(p=>readRows(fs.readFileSync(p==="-"?0:p,"utf8")))),null,2));
 }catch{console.error("Diagnostics held: supply unique original F11.5 case records; no inputs printed.");process.exitCode=1;}}
module.exports={diagnose,report,readRows};
