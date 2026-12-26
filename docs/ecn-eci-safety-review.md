# SMS5F.8.2 — ECI safety signal preservation (development only)

F7 identified a provisional incomplete-transcript case where the urgency model
proposed a positive signal but its literal quote failed validation. V6 correctly
held the six-field outcome; the positive proposal did not survive in its
normal output. Its clinical reference label is not adjudicated. This change
does not modify that label, diagnose the synthetic patient, or validate triage.

`createConversationSafetyReview({ classifyUrgency, classifyIntent, timeoutMs })`
is an opt-in companion using the frozen grounded V6 interpreter. It returns
`{ baseline, safetyReview }`. The original outcome, status, evidence checks,
version and decision fields are preserved, not recomputed or promoted.

| Signal | Evidence | Review required | Meaning |
|---|---|---|---|
| present | grounded | yes | V6 accepted a positive patient anchor |
| present | unverified | yes | recognized positive proposal without a validated outcome |
| uncertain | unverified | yes | interpretable uncertainty classification |
| not_indicated | checked | no | no signal identified in supplied turns, not clearance |
| unassessed | unavailable | yes | no valid safety assessment available |

Coverage is complete_history, partial_history or unavailable, describing
the input, not medical certainty. A complete history can still be
unreviewable. A partial negative signal does not become urgent=false in V6.
The flag is an internal review recommendation. It is not an instruction
to contact a patient, an emergency dispatch, or authorization to send SMS.
The unavailable path is distinct from a recognized positive signal and
should not be routed as a confirmed clinical concern.

No additional provider calls: the companion uses the existing diagnostic
observer for each invocation; incomplete trusted input still skips intent.
It does not store or expose transcript excerpts or provider error text.
The result includes a fixed version and finite status codes only, alongside
the unchanged baseline. There are no production callers, network defaults,
notification hooks, new databases, model changes, or scoring changes.

Run offline:
```sh
node --test test/missed-call-eci-safety-review.test.js
```

Before wiring any live review queue, independently validate clinician-approved
review policy, access control, identity and tenant binding, retention,
idempotence, workload and failure routing. The next phase can separately
represent patient intent lifecycle and the channel for desired follow-up.
