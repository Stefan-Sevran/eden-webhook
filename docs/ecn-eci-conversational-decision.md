# SMS5F.10 — Conversational decision intelligence

## Development milestone

F9.3 user-reported results: eight newly authored synthetic conversations passed on the first live run, 52/52 applicable axes matched, four intentionally not required on the incomplete case. 29 provider requests, 29,577 reported tokens, no incorrect or missing links, no missed/unassessed/unexpected urgency, no evidence normalization. Development examples are neither independent clinical annotation nor real speech tests; the sample does not establish general accuracy.

F10 introduces a deterministic, read-only planner after F9.2/F9.3 evidence-refined request review. It does not change classifiers, prompts, models, previous labels, existing runtime or provider configuration.

```js
const {planConversationalDecision}=require("../eci/conversational-decision");
const result=planConversationalDecision(refinedReview,
  {bookingMode:"staff_confirmed",selfRescheduling:false},
  [{requestId:1,requestRevision:2,knowledge:"not_checked",details:"ready_for_review"}]);
```

The example is hypothetical. Only pass a trusted internally generated review, a policy supplied by the clinic's verified configuration adapter, and context from trusted evidence sources for this exact conversation and revision. The planner does **not** establish provenance, authentication, tenant membership, patient identity, slot availability, contact permission, consent or verified booking details. Context is optional and defaults to unknown. The caller must not substitute model output or patient text for authoritative policy or facts. Local request IDs and revisions are not globally unique. This version has no persistent store and must not be used to accept network input or authorize actions.

## Priority and output

* Positive safety signal (grounded or not), uncertain signal, unavailable or malformed assessment: hold and recommend human safety review, even on incomplete input. No notification dispatched. A checked negative signal means only that none was identified in supplied history; not clinical clearance.
* Partial history without detected urgency: hold for clarification; do not invent intent or forward routine ambiguity to clinic staff.
* Invalid policy, inconsistent grounding, wrong request revision or malformed context: hold. Upstream holds block active candidates. Already withdrawn/answered requests remain quiet; no routine escalation just because contact linkage is unavailable. A positive safety signal is never suppressed by withdrawal.
* Pending information: consult clinic knowledge first. With independently verified relevant knowledge, propose an answer or an explicitly scoped message reply; no actual text generated. Missing knowledge suggests clarification or offering staff help rather than immediate handoff. A negative contact preference does not grant authorization for that mode or other requests.
* Pending appointment: answer-only mode explains the clinic policy. Otherwise collect missing details, then prepare a staff-confirmation candidate or an automatic booking preview according to the explicit policy. Self-rescheduling requires automatic booking mode and an explicit flag; cancellation is staff-confirmed in booking-enabled modes. Pending confirmation or reported completion needs checking, not creating a duplicate.
* Scoped explicit callback or immediate staff request: prepare a candidate; do not contact anyone. Explicit messaging preference: prepare a reply candidate. Ambiguous, conflicting, or unspecified mode: clarify rather than infer a call or channel. A preference is not consent or delivery permission. AI-now does not trigger staff handoff.
* All decisions are request/revision-specific and contain fixed codes, not quotes, patient contact details, raw provider output or generated medical advice. The planner does not mutate its input. No callback destination, workflow action or action token is returned. Every result has `executionAuthorized:false`.

The initial policy values and knowledge/readiness states are an explicit development contract, not a mapping to real clinic configuration flags. The statuses `candidate_only`, `hold` and `no_action` describe planner output only, not success of booking or message delivery. This conservative version blocks positive actions across a held conversation instead of independently clearing other active requests; further evaluation should assess unnecessary holds. `no_action` for an answered request reflects conversational evidence, not factual verification of the answer.

## Offline verification

```sh
node --test test/missed-call-eci-conversational-decision.test.js
```

Tests include the real refined-review factory with deterministic mocked classifiers; no live model calls. Cover answer-first knowledge, explicit booking modes, confirmation and completion, correction/revision isolation, withdrawal, two independent contact tasks, negative preferences, conflict and invalid input, safety priority, and no authorization. The next stage should exercise the complete stack with new independently annotated conversations and configuration variants, measure false escalations/holds as well as missing safety review, and only then consider a staging-only action adapter with separate authoritative verification and idempotency.
