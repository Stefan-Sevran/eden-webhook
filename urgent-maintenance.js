// Periodic recovery independent of Meta webhook delivery. Safe across
// instances through SQL row locks and idempotent outcome keys.
function createUrgentMaintenance({ledger,logger=console,sendOperatorAlert}) {
  let running=false;
  return async function tick() {
    if(running) return {skipped:true};
    running=true;
    const result={};
    try {
      try {
        result.recovery=await ledger.recoverUrgentHandoffs();
        if(result.recovery.pending || result.recovery.unalerted)
          logger.warn("Urgent handoff maintenance: unresolved items", {pending:result.recovery.pending,unalerted:result.recovery.unalerted});
      } catch {result.recoveryError=true;logger.error("Urgent handoff recovery failed");}
      try {
        result.notifications=await ledger.dispatch();
        if(result.notifications.reason==="email_not_configured") logger.warn("Clinic notification maintenance: email not configured");
        if(result.notifications.failed) logger.warn("Urgent maintenance: notification retry pending",{failed:result.notifications.failed});
      } catch {result.notificationError=true;logger.error("Clinic notification maintenance failed");}
      if(sendOperatorAlert) try {
        result.operatorAlerts=await ledger.dispatchUrgentOperatorAlerts(sendOperatorAlert);
        if(result.operatorAlerts.failed) logger.warn("Urgent operator alert retry pending",{failed:result.operatorAlerts.failed});
      } catch {result.operatorAlertError=true;logger.error("Urgent operator alert dispatch failed");}
      return result;
    } finally {running=false;}
  };
}
function startUrgentMaintenance(options) {
  const tick=createUrgentMaintenance(options);
  const timer=setInterval(tick,30_000);
  timer.unref();
  setImmediate(tick).unref();
  return ()=>clearInterval(timer);
}
module.exports={createUrgentMaintenance,startUrgentMaintenance};
