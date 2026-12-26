# SMS5F.9.2 — Evidence grounding refinement (development only)

## Observed baseline (F9.1)

New development cohort: 4/6 exact matches. Previously seen comparison cohort:
2/3 exact matches. All three failed cases reported invalid_review_evidence
in at least one upstream scope (three lifecycle holds and two contact holds).
There were zero wrong candidate links, five missing expected candidate links,
zero association mismatches after both scopes grounded, and no missed grounded
urgency in these small samples. These counts do not establish real clinical,
booking or semantic reliability.

The existing review validator reports a single issue for several distinct
causes. Multiple exact quotes from one patient turn at review level are one
plausible explanation, NOT established by the old reports. The event-specific
span instruction may encourage a model to repeat the turn for the overall
review anchor. No raw prior response was retained or reconstructed.

## Opt-in mechanism

The new evidence wrapper uses the unchanged F9 request-specific projection
and original lifecycle/contact folds. It clarifies the distinction between
review-level patientEvidence (proof of a meaningful exchange, not a binding)
and event-specific exact quotes (used for current request/preference spans).
For each meaningful response, each review reference must be structurally
valid, in range, patient-authored, nonempty, at most 600 UTF-8 bytes and an
exact literal substring, with a total count of 1–4 references. Only if the
sole defect is duplicate turn numbers, consolidate to one checked reference
per turn, retaining the first. Every original reference, including ones
removed as redundant, is checked. Invalid quotes or other errors are not
repaired. Event evidence is never changed; duplicate event references,
future references, stale revisions and ambiguous span matches remain
subject to the original validators. No fuzzy matching, translations,
invented evidence, guessed identity or widened event-evidence limits.

Emit only fixed diagnostic statuses/codes and bounded counts, scoped to each
invocation. Review-level diagnostics distinguish invalid envelope, reference
count/shape, turn range, nonpatient review source, invalid quote, literal
mismatch and duplicate turn. Event diagnostics inspect basic reference shape,
range, literal match, future turn and duplication; the original folds remain
authoritative for other event identity, role and transition rules.
Report normalization attempted vs normalization followed by a grounded scope;
the latter is structural validation, not semantic correctness.

Original F9/F9.1 modules, fixtures, labels, scores, transport and safety logic
remain unchanged. No new provider call, retry, model configuration, raw body
logging, storage request or operational action. Candidate status confers
no authority to contact or book a patient.

## Repeat fixed live challenge

Free offline plans:

    node scripts/eci/request-specific-refined-eval.cjs --plan --batch 1
    node scripts/eci/request-specific-refined-eval.cjs --plan --batch 2

Explicit paid synthetic runs with the existing private evaluation API key:

    node scripts/eci/request-specific-refined-eval.cjs --live-synthetic --batch 1
    node scripts/eci/request-specific-refined-eval.cjs --live-synthetic --batch 2

Maximum 21 and 12 requests, respectively. Same immutable case registry
and expected labels, original scoring function and bounded provider
adapters. Separate cohorts, original reports remain historical baselines.
Review outcome, scope hold codes, normalization counts, missing and unexpected
links, safety and provider failure accounting. The original runner continues
to work unchanged. A refined run measures performance on already seen
development examples; further novel and independently adjudicated cases are
needed before any broader deployment. No real patient data is involved.

Offline tests:

    node --test test/missed-call-eci-request-specific-evidence.test.js

Mock tests verify normalization, preservation of invalid-evidence holds,
unchanged event strictness, ambiguity, multilingual exactness, independent
safety, privacy, concurrency, fixed request cap, and provider halt. They do
not establish that this mechanism improves live Terra accuracy.
