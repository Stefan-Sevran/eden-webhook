"use strict";
// Explicitly separate opt-in and entrypoint. Same durable lab budget as v1.
const {main}=require("./direct-eci-shadow.cjs");
if(require.main===module){
 process.umask(0o077);
 main(process.argv.slice(2),true).catch(()=>{
  console.error("Interruption shadow held. Check private lab, restored routing, synthetic transcript, credentials and one-shot budget. Do not clear the marker or retry an uncertain review.");
  process.exitCode=1;
 });
}
