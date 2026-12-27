"use strict";
// Focused comparison only. Original labels and policy variants remain frozen.
const {getBatch:original}=require("./evidence-reference-novel-fixtures.cjs");
const ids=Object.freeze({1:Object.freeze(["R103-008"]),2:Object.freeze(["R103-002","R103-003","R103-005","R103-007"])});
function getBatch(batch){
 if(!Number.isInteger(batch)||!Object.hasOwn(ids,batch))throw Error("Unknown span evaluation batch");
 const cases=[...original(1),...original(2)];
 return Object.freeze(ids[batch].map(id=>{
  const c=cases.find(f=>f.id===id);
  if(!c)throw Error("Frozen comparison case unavailable");
  return c;
 }));
}
module.exports={SUITE:"eci-evidence-span-comparison-01",getBatch};
