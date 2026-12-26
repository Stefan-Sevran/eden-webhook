# SMS5F.9.3 — New conversation challenge

## Frozen comparison (F9.2)

User-reported live synthetic results: batch 1 6/6 and batch 2 3/3 exact matches, versus 4/6 and 2/3 before refinement. The nine examples were previously seen. No observed missing or unexpected candidate links, missed grounded urgency, unassessed urgency, or evidence normalization in the refined runs. 33 requests; 33,291 reported tokens. This is developmental retesting, not an independent accuracy estimate.

## New challenge

Freeze the existing F9.2 implementation and model profiles. The fixture labels are defined before live execution and the fixture digest is recorded in the offline tests. The model receives only the normalized conversation and the existing scope instructions/schema. No label, ID, expected output, or clinic identity is transmitted.

| ID | Language | Channel | Main challenge |
|---|---|---|---|
| N93-001 | English | Voice | Two distinct requests with the same telephone preference; avoid merging or swapping |
| N93-002 | Thai | Messenger | Answered information versus an independent later WhatsApp request |
| N93-003 | Tagalog | Voice | Explicit AI-now preference, no automatic human handoff |
| N93-004 | Cebuano | Voice | Explicit withdrawal of an entire request and its WhatsApp preference |
| N93-005 | Mixed | Voice | Trusted incomplete transcript with positive urgency evidence |
| N93-006 | Thai | Voice | Appointment rescheduling correction while retaining answered parking inquiry |
| N93-007 | Mixed | Messenger | Change the second request's contact channel only |
| N93-008 | English | Messenger | Explicit acceptance of offered callback while information remains pending |

Structural labels assume chronological request/preference IDs, each independent contact task remains distinct, and an accepted callback for an unanswered inquiry creates a follow-up distinct from the inquiry. Withdrawn requests cannot receive active links, so N93-004 expects a hold, not a workflow action. N93-005 expects only urgency review; all intent scopes are skipped. These are contract hypotheses, not independent clinical or native-language adjudications. Flag defensible alternative interpretations for later review rather than silently changing labels.

## Run

```sh
node scripts/eci/request-specific-novel-eval.cjs --plan --batch 1
node scripts/eci/request-specific-novel-eval.cjs --plan --batch 2
node --test test/missed-call-eci-request-specific-novel.test.js
```

Plans and mock tests are offline. After explicit approval for the paid benchmark, run separately using the already loaded evaluation API key:

```sh
node scripts/eci/request-specific-novel-eval.cjs --live-synthetic --batch 1
node scripts/eci/request-specific-novel-eval.cjs --live-synthetic --batch 2
```

Maximum 16 and 13 API requests respectively; no retries. Same model profiles, token ceilings, output schema names, refined prompts, evidence normalization, scoring, and safety checks as F9.2. Keep the results separate from earlier suites. Report exact-match, each axis, scope holds, evidence diagnostics, missed/unassessed/unexpected urgency, missing/wrong links, actual requests and tokens. A nonzero exit for a benchmark mismatch is an evaluation result, not a reason to retry until green.

No actual booking, notification, real patient input, provider routing, customer-facing runtime, or deployment changes. These examples are new but author-generated and not independent annotations; they are written transcripts rather than speech-recognition tests. Eight cases cannot establish 99% reliability or clinical safety.
