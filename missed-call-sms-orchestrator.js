"use strict";
const { decideMissedCallSms } = require("./missed-call-sms-policy");

// db must be a trusted backend PostgreSQL query adapter. Input must be
// assembled from authenticated, tenant-scoped call and clinic evidence.
function createMissedCallSmsOrchestrator({ db, transport, enabledCountries = [], callbackBaseUrl, recoveryPreflight }) {
  const enabled = new Set(enabledCountries);
  if (callbackBaseUrl && (!/^https:\/\/[^?#]+$/.test(callbackBaseUrl) || callbackBaseUrl.endsWith('/'))) throw Error('Invalid callback base URL');
  return async function process(event = {}) {
    const { accountId, locationId, callSid, country, to, approvedClinicName, evidence } = event;
    const policy = decideMissedCallSms(evidence);
    if (policy.decision !== "send") return policy;
    if (!enabled.has(country) || !["TH","PH"].includes(country)) return {decision:"skip",reason:"market_disabled"};
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuid.test(accountId || "") || !uuid.test(locationId || "") || !/^CA[0-9a-f]{32}$/i.test(callSid || ""))
      return {decision:"hold",reason:"invalid_identity"};
    const phone = country === "TH" ? /^\+66[689]\d{8}$/ : /^\+639\d{9}$/;
    if (!phone.test(to || "") || typeof approvedClinicName !== "string" || !/^[A-Za-z0-9 .&'()-]{1,60}$/.test(approvedClinicName.trim()))
      return {decision:"hold",reason:"invalid_destination_or_template"};
    let id;
    let preview;
    if (recoveryPreflight) {
      try { preview = await recoveryPreflight({accountId,locationId,callSid,revision:event.revision}); }
      catch { return {decision:'hold',reason:'preflight_unavailable'}; }
      if (preview?.status !== 'eligible_preview' || preview.country !== country || preview.to !== to || preview.approvedClinicName !== approvedClinicName.trim() || preview.revision !== String(event.revision)) return {decision:'hold',reason:'preflight_not_eligible'};
    }
    try {
      const claim = recoveryPreflight ? await db.query("select public.claim_revisioned_recovery_sms($1,$2,$3,$4,$5,$6,$7) as id",[accountId,locationId,callSid,preview.revision,country,to,preview.approvedClinicName]) : await db.query("select public.claim_clinic_missed_call_sms($1,$2,$3,$4) as id",[accountId,locationId,callSid,country]);
      id = claim.rows[0]?.id;
    } catch { return {decision:"hold",reason:"claim_unavailable"}; }
    if (!id) return recoveryPreflight ? {decision:"hold",reason:"claim_denied_or_duplicate"} : {decision:"skip",reason:"already_claimed"};
    let result;
    try { result = await transport.send({country,to,approvedClinicName,eligible:true,clinicEnabled:true,...(callbackBaseUrl ? {statusCallback:callbackBaseUrl+'/'+id} : {})}); }
    catch { result = {status:"unknown"}; }
    const accepted = result?.status === "accepted" && /^SM[0-9a-f]{32}$/i.test(result.messageSid || "");
    const state = accepted ? "accepted" : ["rejected","skipped"].includes(result?.status) ? "rejected" : "unknown";
    const messageSid = accepted ? result.messageSid : null;
    try {
      const write = await db.query("update public.clinic_missed_call_sms set state=$1,message_sid=$2,updated_at=now() where id=$3 and account_id=$4 and location_id=$5 and state='claimed' returning id",[state,messageSid,id,accountId,locationId]);
      if (write.rows.length !== 1) {
        const existing = await db.query("select state,message_sid from public.clinic_missed_call_sms where id=$1 and account_id=$2 and location_id=$3",[id,accountId,locationId]);
        const row = existing.rows[0];
        if (row?.message_sid && (!messageSid || row.message_sid === messageSid) && state !== "rejected")
          return {decision:"submitted",state:row.state,id,messageSid:row.message_sid};
        return {decision:"hold",reason:"persistence_uncertain",id};
      }
    } catch { return {decision:"hold",reason:"persistence_uncertain",id}; }
    return {decision:"submitted",state,id,messageSid};
  };
}
module.exports = { createMissedCallSmsOrchestrator };
