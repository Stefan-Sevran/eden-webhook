// Separate operator Telegram channel. Explicit opt-in destination only;
// no patient identifiers, clinical details, clinic names or credentials in logs.
function createUrgentOperatorSender({token,chatId,fetchImpl=fetch}) {
  if(!token || !chatId) return undefined;
  if(!/^\d+:[A-Za-z0-9_-]+$/.test(token)||! /^-?\d+$/.test(chatId)) throw Error("Invalid urgent operator channel configuration");
  return async incidentKey=>{
    if(!/^[a-f0-9]{64}$/.test(incidentKey)) throw Error("Invalid incident reference");
    const response=await fetchImpl("https://api.telegram.org/bot"+token+"/sendMessage",{
      method:"POST",redirect:"error",signal:AbortSignal.timeout(10000),
      headers:{"Content-Type":"application/json"},
      body:JSON.stringify({chat_id:chatId,text:"ECN urgent staff alert needs operator attention. Primary notification is not confirmed. Review the authorized ECN operations workspace and contact the appropriate clinic. Incident: "+incidentKey+"."})
    });
    const body=await response.json().catch(()=>null);
    if(!response.ok || body?.ok!==true || !body.result?.message_id) throw Error("Operator alert not accepted by Telegram");
    return true;
  };
}
module.exports={createUrgentOperatorSender};
