# SMS 5B.1 — Outcome evidence contract (v1 draft)

Scope: missed-call recovery SMS only. No runtime activation. Unknown is not false.

## Identity and provenance

Every decision must refer to one tenant-scoped root Twilio CallSid. Conversation
evidence must be correlated through the verified lifecycle association.
Authenticated transport proves event origin, not the truth of model conclusions.
Patient text, transcript instructions and model summaries cannot establish
authorization, booking success or provider identity.

## Required policy inputs

| Field | Authoritative evidence | Unknown handling |
|---|---|---|
| clinicEnabled | Current server-side clinic configuration | Do not send |
| optedOut | Current authoritative suppression record | Hold |
| contactPermitted | Applicable contact permission and approved use case | Hold |
| trusted | Authenticated, correlated and tenant-scoped evidence | Hold |
| terminal | Verified terminal call lifecycle | Hold |
| missedCall | Verified staff missed leg or validated conditional-forwarding provenance | Hold |
| fallbackPending | All applicable fallback legs accounted for | Hold |
| staffAnswered | Verified staff/fallback connection and applicable resolution policy | Hold |
| bookingConfirmed | Authoritative booking record for this call, not model prose | Hold |
| inquiryResolved | Supported conversation outcome; no outstanding patient intent | Hold |
| urgent | Safety assessment; any credible urgent signal takes precedence | Hold and prioritize staff |
| outcome | Evidence-supported outcome classification | Hold |

Boolean values must be explicit true/false or unknown (null/absent).
Absence of a booking record alone does not establish absence of a booking if
the booking store is unavailable or external booking remains possible.
A signed completed-call event alone does not establish inquiry resolution.

## Outcomes

- booked: authoritative confirmed booking associated with the relevant intent.
- resolved: all relevant patient inquiries addressed, no outstanding request.
- declined: clear patient refusal of further assistance; never override opt-out.
- callback_requested: clear unresolved request for human callback.
- abandoned: verified missed call ended before assistance, fallback exhausted.
- ai_unavailable: verified AI failure, fallback exhausted, no staff answer.
- interrupted_unresolved: conversation ended with supported outstanding intent.
- unknown: insufficient, conflicting or uncorrelated evidence.

## Precedence and contradictions

Urgent evidence must trigger independent staff handling even when SMS is
suppressed for another reason. Do not use a routine SMS as emergency handling.
Any contact prohibition suppresses SMS. A confirmed booking with a separate
unresolved intent is not automatically eligible for SMS: hold for review until
multi-intent policy is explicitly defined. Contradictory evidence holds.
Do not coerce strings or missing fields into booleans. Never infer a missed call
from after-hours routing alone. Recheck current clinic and contact permissions
immediately before submission. Do not infer consent from calling a clinic.

## Implementation gates

5B.2: normalize verified evidence with provenance and explicit unknowns.
5B.3: enforce contradiction handling and urgent routing independently of SMS.
5B.4: regression tests including multilingual and multi-intent conversations.
5C: wire only after real provider identity, durable replay and authoritative
booking/contact sources are validated. No live sends from this contract.
