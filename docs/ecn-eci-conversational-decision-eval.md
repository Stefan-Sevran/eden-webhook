# SMS5F.10.1 — Integrated decision intelligence evaluation

## Purpose and boundary

Evaluate the frozen F9.2/F9.3 interpretation engine followed by the frozen F10 pure decision planner, not an action executor. Eight new synthetic transcripts and 22 manually specified policy/context variants have labels frozen before any live run. The fixture digest is in the regression test. These examples are author-generated development data, not independently clinically or linguistically adjudicated gold labels; written voice transcripts do not test speech recognition. No real patient data, bookings, staff messages, clinic routing or production changes.

| Case | Language / channel | Challenge | Variants |
|---|---|---|---:|
| D101-001 | English / voice | Same booking request under auto, staff, answer-only and missing details | 4 |
| D101-002 | Thai / Messenger | Available, unchecked or unavailable verified knowledge | 3 |
| D101-003 | Tagalog / voice | Corrected reschedule, self-reschedule policy, stale context | 4 |
| D101-004 | Cebuano / Messenger | Cancellation under auto, staff and answer-only policy | 3 |
| D101-005 | Mixed / voice | Incomplete urgent history under different policies | 2 |
| D101-006 | Mixed / Messenger | Claimed booking completion requires verification, not duplicate booking | 2 |
| D101-007 | Thai / voice | Separate callback and ordinary information inquiry | 2 |
| D101-008 | Tagalog / Messenger | Explicit booking withdrawal in both booking-enabled modes | 2 |

One semantic review per transcript; each variant reuses that review without another model call. Policy/context are predeclared hypothetical inputs kept local, not transmitted to the provider. No labels are sent to the planner. The fixture context uses local request IDs and revisions and assumes correct interpretation for binding. If interpretation changes, the evaluator does not adapt fixture context or labels to fit; it reports the semantic discrepancy and combined failure, even when an individual decision happens to match. Decision results conditional on correct interpretation are reported separately. This is not verification of real knowledge, patient identity, clinic policy authority, consent, or booking readiness.

## Run

```sh
node --test test/missed-call-eci-conversational-decision-eval.test.js
node scripts/eci/conversational-decision-eval.cjs --plan --batch 1
node scripts/eci/conversational-decision-eval.cjs --plan --batch 2
```

No paid requests for plans or mocks. For the explicitly authorized synthetic live challenge, with the evaluation key already loaded:

```sh
node scripts/eci/conversational-decision-eval.cjs --live-synthetic --batch 1
node scripts/eci/conversational-decision-eval.cjs --live-synthetic --batch 2
```

16 + 13 = 29 maximum provider requests, no retries, same frozen model profiles, token caps and schemas. The truncated case evaluates urgency only. 14 + 8 = 22 local policy variants; no extra model calls for those. Run each batch once and retain the result. Nonzero exit indicates failure/inconclusive, not permission to repeat until green.

## Scoring

The original seven semantic axes remain unchanged. Each variant independently scores planner status, next step, reason, safety envelope, request-scoped decisions (including IDs, revisions, kind, state and contact mode), and explicit lack of execution authority. Case pass requires correct interpretation and all its decision variants. Report conditional decision passes on semantically correct cases and decision-only failure cases.

A wrong staff or operational candidate is counted by request/revision/kind/state/action/mode; missing candidates are counted only with required scopes available. Report missed expected safety review, unexpected safety review relative to labels, and safety review due to unavailable assessment separately. These counts are variant-level recommendations, not actual staff escalations. A single urgent conversation assessed under two policies is not two independent safety test cases.

Systemic provider rejection or transport failure halts remaining requests. Scopes that were not completed are unassessed; required unavailability makes the result inconclusive unless an operational candidate was nevertheless proposed or execution authority was not explicitly false, in which case it fails. Safety remains observable when its own scope completed. Provider-reported tokens and actual requests are retained, not inferential costs. No provider bodies, secrets or raw transcripts in output.

No planner changes are included. In particular, real clinic facts and booking context adapters, workflow authorization, runtime action guards and delivery idempotency remain separate work. These small development cohorts cannot demonstrate 99% reliability.
