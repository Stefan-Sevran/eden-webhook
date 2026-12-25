"use strict";
const fields=Object.freeze(["reviewed","resolved","urgent","outstandingIntent","declined","callbackRequested"]);
function validateSemanticOutcome(raw){
 const validObject=raw!==null&&typeof raw==="object"&&!Array.isArray(raw);
 const input=validObject?raw:{};
 const issues=[];
 const outcome={};
 if(!validObject)issues.push("invalid_outcome");
 for(const key of fields){
 const value=Object.hasOwn(input,key)?input[key]:undefined;
 outcome[key]=typeof value==="boolean"?value:null;
 if(value!==null&&typeof value!=="boolean")issues.push("invalid_or_missing_"+key);
 }
 const urgentStaffReview=outcome.urgent===true;
 if(outcome.reviewed!==true){
 issues.push("review_incomplete");
 for(const key of fields)if(key!=="reviewed"&&key!=="urgent")outcome[key]=null;
 if(!urgentStaffReview)outcome.urgent=null;
 }
 if(outcome.resolved===true&&outcome.outstandingIntent===true)issues.push("resolved_with_outstanding_intent");
 if(outcome.declined===true&&(outcome.outstandingIntent===true||outcome.callbackRequested===true))issues.push("declined_with_active_intent");
 if(outcome.callbackRequested===true&&outcome.outstandingIntent!==true)issues.push("callback_without_verified_outstanding_intent");
 if(outcome.callbackRequested===true&&outcome.resolved===true)issues.push("resolved_with_callback");
 const complete=issues.length===0&&fields.every(k=>typeof outcome[k]==="boolean");
 return {status:complete?"validated":"hold",outcome,issues,urgentStaffReview};
}
module.exports={validateSemanticOutcome};
