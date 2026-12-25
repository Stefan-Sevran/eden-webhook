"use strict";

// Pure policy only. Inputs must come from authenticated, tenant-scoped evidence,
// not raw transcript text or unverified model assertions.
function decideMissedCallSms(evidence = {}) {
  const hold = reason => ({ decision: "hold", reason });
  const skip = reason => ({ decision: "skip", reason });
  if (evidence.clinicEnabled !== true) return skip("clinic_disabled");
  if (evidence.optedOut === true || evidence.contactPermitted === false) return skip("contact_not_permitted");
  if (evidence.staffAnswered === true || evidence.bookingConfirmed === true || evidence.inquiryResolved === true)
    return skip("resolved");
  if (evidence.urgent === true) return hold("urgent_staff_review");
  if (evidence.contactPermitted !== true || evidence.optedOut !== false) return hold("permission_unknown");
  if (evidence.trusted !== true || evidence.terminal !== true || evidence.missedCall !== true)
    return hold("insufficient_evidence");
  if (evidence.fallbackPending !== false) return hold("fallback_not_finished");
  if (evidence.staffAnswered !== false || evidence.bookingConfirmed !== false || evidence.inquiryResolved !== false || evidence.urgent !== false)
    return hold("resolution_unknown");
  switch (evidence.outcome) {
    case "abandoned":
    case "ai_unavailable":
    case "interrupted_unresolved":
    case "callback_requested":
      return { decision: "send", reason: evidence.outcome };
    case "resolved":
    case "booked":
    case "declined":
      return skip("resolved_or_declined");
    default:
      return hold("unknown_outcome");
  }
}
module.exports = { decideMissedCallSms };
