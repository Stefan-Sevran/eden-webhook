# ECI v1 — Shared conversation outcome contract

Status: proposed internal contract; no runtime activation.

## Architecture
Messenger, AI Phone and Webchat retain their channel adapters.
Extract reusable semantic interpretation and action policy incrementally from
existing Messenger code after auditing it and preserving regression coverage.
Voice adds speech uncertainty, interruptions and real-time turn handling.
The model proposes interpretations; authoritative systems verify actions.

## Shared outcome
A channel adapter supplies authenticated tenant and session identity.
Semantic interpretation produces structured, language-independent evidence:
- reviewed: boolean or unknown; whether the relevant conversation was reviewed.
- resolved: boolean or unknown; whether the patient's inquiry was resolved.
- urgent: boolean or unknown; potential urgency, not a medical diagnosis.
- outstandingIntent: boolean or unknown.
- declined: boolean or unknown.
- callbackRequested: boolean or unknown.

Unknown is null, never silently false. Multiple intents remain distinct until
resolved; a booking does not prove all other intents were satisfied.
A positive urgency signal must survive uncertainty and trigger trusted staff
review independently of routine recovery eligibility.
A transcript or model assertion cannot establish appointment confirmation,
contact permission, tenant identity or completed provider actions.

## Boundaries
Semantic consent is tied to the exact proposed action and its current revision.
Corrections invalidate consent when material details change.
Channel-specific uncertainty must be preserved, not normalized away.
No automatic action based solely on this contract.

## Evaluation
Score entire sessions, including conversation quality, grounded information,
consent, final persisted state and appropriate handoff. Unnecessary handoffs
are functional failures. Track inconclusive cases separately; do not count
them as passes. Target at least 99% complete-session success with zero observed
critical failures, using independent multilingual holdouts and live audio tests.
Report sample sizes and uncertainty; component tests do not establish this target.

## First implementation
Audit existing Messenger interpretation and state transitions before extraction.
Implement a pure shared outcome validator, then channel adapters and persistent
provenance. Connect the phone post-call evidence reader without enabling SMS.
Real-time phone integration follows separately; preserve Messenger behavior.
