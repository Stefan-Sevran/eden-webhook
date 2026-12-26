# SMS5F.8.5 — Integrated intelligence evaluation (development only)

This is a new opt-in review envelope combining the frozen V6 safety companion,
the patient intent lifecycle and contact preference interpreters. It preserves
the original V6 result and each candidate's individual state. It does not
override booking, consent, tenant identity, clinical policy or delivery truth.

For an active contact preference, a tentative association to an active request
requires overlapping patient-turn evidence within the latest revisions.
Immediate staff assistance requires a staff_help request; telephone callback
and unspecified later follow-up require follow_up. Explicit message modes may
relate to another active request. Zero or multiple candidates produce a hold;
a single candidate is still NOT a verified binding. AI-now is not a staff
contact request. No mapping is made automatically for an unsupported mode.
Uncertain preference/request states, conflicted callbacks, and unavailable
or unverified safety assessments also hold; a grounded positive safety
signal stays independent and visible. Status observed means the named
structural checks passed, not safe operational readiness. A V6 disagreement
is diagnostic only, not overwritten or treated as a gold-standard error.

## Fixed synthetic development challenge

Six newly authored conversations, pre-labelled before live runs:
- Correcting one booking plus a separate price question.
- Explicit Thai callback and waiting for it.
- Generic Thai follow-up, not telephone consent.
- Immediate staff request with a rejected future call in Tagalog.
- Corrected callback preference to Messenger in mixed language.
- Trusted incomplete history with an explicit urgent signal.

The strict labels include request kinds, states and revision counts,
contact kinds/states/revisions, callback summary, safety evidence, and
candidate-link statuses. Pending versus awaiting_confirmation, and compound
request grouping, may require adjudication; compare the per-axis diagnostics
instead of assuming every disagreement is model failure. Labels are
developer-created, not independent, native-speaker reviewed or clinician
adjudicated. These six cases are not a clinical validation or an estimate of
99% booking accuracy. The original F7 independent holdout remains frozen.

Each complete case uses up to four independent model calls: existing V6
urgency gpt-4o-mini, V6 grounded intent gpt-6.1-terra, new lifecycle Terra,
new contact Terra. Incomplete input uses only urgency (trusted deterministic
skips). The new candidate requests use the same bounded Terra profile as the
existing benchmark (low reasoning, 4096 completion token cap, no storage
request, 14-second transport deadline and 15-second interpreter deadline).
API availability and schema acceptance for the two new scopes must still
be tested with a genuine provider response. No arbitrary input/model flags,
external patient data, tool calls, retries, or production API integration.

Run a free offline plan:
```sh
node scripts/eci/integrated-eval.cjs --plan --batch 1
```

Explicit paid synthetic run, with an already loaded private evaluation key:
```sh
node scripts/eci/integrated-eval.cjs --live-synthetic --batch 1
```

Maximum 21 requests (5 complete x 4 + 1 incomplete x 1). Stop remaining
calls on systemic provider rejection/transport/invalid input/budget errors.
Retain per-scope model and usage, fixed enum/signature-only result rows and
case IDs; expected labels, IDs and language annotations are not sent to
the provider. A non-completed required scope is inconclusive, not a pass.
Report matching, mismatching, unassessed and trusted-not-required axes
separately; incomplete scope skips are workflow outcomes, not semantic
inference successes. Missed grounded positive signals, unassessed positives
and false-positive signals are separately counted. No notification, SMS,
booking or staff action is invoked. The live command exits nonzero if any
case is not an exact match, including inconclusive evaluations.

Offline test:
```sh
node --test test/missed-call-eci-integrated.test.js
```

Future work: independent multilingual candidate annotation, operational
verification and binding, privacy-preserving cross-session context,
real telephone speech recognition and conversation quality evaluation,
clinic-mode controls, staged workflows, and clinician-reviewed safety policy.
