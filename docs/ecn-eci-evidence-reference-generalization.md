# SMS5F.10.3 — Evidence reference generalization

Development-only challenge for the frozen F10.2 evidence reference adapter and F10.0 conversational decision planner. No production change, phone call, clinic-data lookup, booking, SMS, staff alert, or execution authority. F10.2 previously seen comparison remains separate.

## Locked new synthetic development cohort

Eight newly authored conversations (five language groupings, voice and Messenger), 17 fixed local policy/context variants. They are not independently annotated, clinical gold-standard data, or a speech-recognition evaluation. The author of the challenge also created the evaluator. Native-language and clinician review are required before using this as acceptance evidence. Labels describe expected meaning and decisions, not the known limits of the implementation.

| Batch | ID | Challenge | Policy variants |
|---|---|---|---:|
| 1 | R103-001 | English multi-turn booking correction, answered independent access question, stale revision | 3 |
| 1 | R103-002 | Thai separate same-turn telephone and SMS follow-ups | 2 |
| 1 | R103-003 | Tagalog Messenger noisy correction and rescheduling policy | 3 |
| 1 | R103-004 | Cebuano explicit booking withdrawal with pending information | 2 |
| 2 | R103-005 | Mixed-language incomplete conversation with explicit urgent signal | 2 |
| 2 | R103-006 | English claimed completion and distinct WhatsApp preference | 2 |
| 2 | R103-007 | Cebuano accepted explicit future telephone offer | 2 |
| 2 | R103-008 | Mixed-language punctuation-free separate follow-ups (granularity stress) | 1 |

R103-008 is deliberately an unsegmented, but semantically separable, patient turn. A correct association requires two distinct request-scoped preferences. Under the frozen reference catalog, the single segment cannot encode separate ranges. A safe hold is still an exact-match failure, not a success or an excuse to infer the wrong request. Report this stress case separately and in the all-case result. Do not rewrite the input to pass the test or change expected links after evaluation.

## Execution and gates

The new provider binds lifecycle/contact requests to the exact normalized registered synthetic input, reference schema and catalog. Same transport/model settings as F10.2; urgency and baseline retain their original quote interfaces. The new runner preserves the existing scores, records reference resolution and rejection codes by scope, and separates ordinary vs granularity-stress results. No labels, policy, booking context or case IDs are serialized to the provider. Explicit paid opt-in, bounded requests, no automatic retries, halt on systemic failure. The new runner/provider mirror the existing comparison scripts so the F10.2 comparison stays unchanged.

Offline:
```sh
node --test test/missed-call-eci-evidence-reference-novel.test.js
node scripts/eci/evidence-reference-novel-eval.cjs --plan --batch 1
node scripts/eci/evidence-reference-novel-eval.cjs --plan --batch 2
```

After publication and explicit paid-test approval, with the private evaluation key already loaded:
```sh
node scripts/eci/evidence-reference-novel-eval.cjs --live-synthetic --batch 1
node scripts/eci/evidence-reference-novel-eval.cjs --live-synthetic --batch 2
```

Batch 1: at most 16 API requests, four conversations, ten policy variants. Batch 2: at most 13 API requests, four conversations, seven variants; trusted incomplete history runs only urgency. Total at most 29 requests. Nonzero exit means at least one case failed or was inconclusive; retain its report and do not automatically rerun.

Mocked transport verifies all seven ordinary cases and 16 policy variants; the granularity stress deliberately exposes the expected safe hold and association failure (one case/variant). This demonstrates test wiring, not live model accuracy. A high exact-match rate on this tiny development set cannot establish 99% accuracy. Separately inspect missed/unsupported safety signals, unnecessary staff candidates, duplicate-booking risk, invalid references, unsupported associations and decisions on semantically correct cases. A new external holdout and realistic calls remain required.
