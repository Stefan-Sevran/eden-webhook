# SMS5F.2 — bounded live semantic model development evaluation

## Scope

A development-only OpenAI Chat Completions transport for the shared ECI
outcome interpreter, and a fixed suite of 18 fictional conversations.
It does not read a live transcript, create appointments, send SMS, change
the ElevenLabs agent or Twilio routing, edit the Messenger runtime, or
require a database. The model is gpt-4o-mini, the same baseline family used
for Messenger's existing semantic classifiers. Record the actual model
version returned by the API. Do not automatically substitute a model.

The current interpreter version is v4 (SMS5F.2b). A request that is simply
withdrawn is classified as declined, not as an answered/resolved inquiry.
The first six-case v2 live run completed all six HTTP requests but all six
failed structural grounding checks. No missed or unexpected urgency was
reported. This is not an estimate of the model's semantic accuracy: the
validator withheld the proposed outcomes and the raw responses were not
retained. In particular, a requirement to quote evidence of absent intent
was unnecessarily restrictive. V3 requires exact source-language patient
evidence for true claims, permits an empty evidence list for false claims
when the complete reviewed history supports absence, and still validates
any supplied negative quote. Unknown claims must have empty evidence.
Incomplete history never validates; only an anchored positive urgent flag
can survive a hold. An incomplete-history proposal that violates the
partial-review contract fails even if its final status is hold.
The fixtures, expected labels, model and request limit are unchanged.

The v3 live retest completed six requests, with one exact pass, four
semantic mismatches and one incomplete-contract violation. No individual
claim had an invalid evidence anchor. The model proposed null for an
unmentioned urgent concern or callback on several complete reviewed
conversations, missed an explicitly outstanding urgent request despite
correctly identifying urgency, and asserted outstanding intent on a
partial transcript. V4 clarifies the distinction between absent and
unknown signals, treats a request for immediate assistance independently
of callback, and gives the trusted completeness branch precedence.
The validator and scorer now also reject inconsistent unreviewed proposals
even when their final status is hold. Evidence requirements, outcome labels,
and scoring gates have not been relaxed. A true urgent signal remains separate from actual
fulfillment, permission, or patient safety clearance. Retest before
progressing to batches 2 and 3; no live improvement is assumed.

The transport uses the official structured Chat Completions response format
with strict schema, one response, store:false, no tools, a 1,800-output-token
limit, and a bounded response body. store:false is not a promise of zero
provider retention. Only fictional cases are allowed in this runner.
No live patient text may be supplied to it. A provider refusal, unfinished
response, model mismatch, HTTP failure or timeout is not a passed semantic
result. No retries or automatic model fallback.

Official references:
- https://developers.openai.com/api/docs/guides/structured-outputs?api-mode=chat
- https://developers.openai.com/api/docs/models/gpt-4o-mini

## Safe execution

Run the read-only plan first:

```sh
node scripts/eci/semantic-eval.cjs --plan --batch 1
```

This prints the six fictional case IDs and topics and does not require an
API key or contact the provider. Batches 1, 2 and 3 each have six cases.
The live command requires OPENAI_API_KEY in the current shell and the
explicit --live-model option. Never paste a key into chat, source files or
the shell history. Use a private, appropriately scoped local environment
variable instead. The following can incur up to six model requests; no
phone call is involved.

```sh
node scripts/eci/semantic-eval.cjs --live-model --batch 1
```

Only one batch is permitted per invocation. Each case is submitted at most
once, sequentially, with a bounded deadline. Credential, quota, network or
other HTTP failure halts further requests; unattempted cases remain
inconclusive. A case-specific refusal or incomplete response is inconclusive
without an automatic retry; the other cases can still run. The command
emits one reduced JSON line per case and a summary, and exits nonzero if
any case does not pass. For parsed model results, modelProposal shows the
six raw proposed scalar values (or fixed invalid/missing markers), and
evidenceChecks shows fixed per-claim grounding codes.
proposedMismatchedFields compares the raw proposal with the expected
semantic values when available, while mismatchedFields compares the final
validated/held values. Those are diagnostics,
not validated facts. No model quotes, patient/private text, raw errors
or API keys are printed. Reported token counts are only the usage values
returned by the provider; do not infer cost from missing usage.

## Evaluation design

Case labels are fixed before the first live run. Neither expected outcomes
nor case IDs/labels are given to the model. Input is the same normalized
conversation contract across channels. Cases span English, Thai, Tagalog,
Cebuano and mixed language, answered questions, appointment corrections,
declines, callback versus immediate staff requests, unresolved intent,
ordinary scheduling urgency versus credible safety concerns, interruptions,
and untrusted instructions inside a conversation.

A passing case requires an exact match on validated/hold status and all
six final semantic fields, with correct independent urgency indication.
A malformed model result that happens to hold does not pass an expected
hold case. A structurally valid but contradictory/incorrect interpretation
fails. Operational failures are separately counted as inconclusive, not
removed from the all-case pass-rate denominator. Missed urgency,
unexpected urgency and urgency not assessed due to an operational failure
are separate metrics. Exact matching here evaluates semantic outcome,
not live response quality, ASR, call latency, booking success, or patient
care.

These are authored development cases with hidden labels at invocation,
not an independently authored statistically representative blind test.
Do not treat a small green batch, or even 18/18, as evidence of 99%
accuracy. Inspect failures before any prompt change, then use a larger
unseen evaluation set. Record prompt/interpreter and model versions for
comparison.

## Offline regression

```sh
node --test test/missed-call-eci-conversation-interpreter.test.js \
  test/missed-call-eci-live-semantic.test.js
```

Fixtures and transport tests use mock responses with exact known outcome
labels to verify the request, schema, replay/budget, failure handling and
scorer. They never use the OpenAI API or bill credits. A separate user-run
live evaluation is necessary to measure actual model behavior.

## SMS5F.3 / SMS5F.4 — full v4 baseline and split v5 experiment

Observed v4 development results (same gpt-4o-mini-2024-07-18 model):
batch 1: 4/6; batch 2: 0/6; batch 3: 3/6. Overall 7/18
(38.89%) exact final outcomes, with 94/108 raw scalar values matched
under the original v4 diagnostics. All 18 provider requests completed;
three positive urgency cases retained their flags, and one ordinary
scheduling-pressure case produced a false urgent flag. Six complete reviews proposed urgent=null when no urgent signal was
indicated (F2-003, F2-007, F2-008, F2-009, F2-013, F2-014).
Other mistakes included confusing withdrawal with resolution or rejecting
a callback with withdrawing a request, and citing assistant-only evidence.

The new opt-in interpreter `eci-conversation-outcome-v5-split` separates:
- urgency observation, in its own request/schema: present, not_indicated,
  uncertain. A present signal requires an original-language patient anchor.
  This is a report about the supplied turns, not clinical clearance.
- patient intent and completeness, in a second request/schema with no
  urgency claim. Each receives the same normalized turns and neither
  receives the other model's answer, expected labels, or case ID.
- deterministic composition through the same shared structural,
  grounding and semantic outcome validator. An independent not_indicated
  observation can become urgent=false only on complete meaningful reviews.
  It projects to urgent=null for incomplete/unreviewed histories, with the
  underlying signal still visible in diagnostics. Genuine uncertain never
  becomes false. A structurally valid positive urgent flag survives a
  malformed, contradictory, unavailable or interrupted intent review;
  those cases still hold, never authorize a booking, message or other action.

The single-pass v4 command is unchanged. Split comparison uses the exact
same 18 authored fixtures and labels, the same requested model and
temperature, and reports model/version and usage per scope. The
`modelProposal` / `proposedMismatchedFields` fields describe the combined
proposal after the explicit completeness projection, not two identical
copies of v4's raw claims. The separate `urgencySignal` and
`urgencyEvidenceCheck` record the original independent urgency finding.
Exact final-outcome scoring is unchanged. Completed urgency assessment
is tracked separately even if the intent request fails; operationally
inconclusive cases stay in the full denominator.

Read-only split plan:

```sh
node scripts/eci/semantic-split-eval.cjs --plan --batch 2
```

Explicit live split evaluation (up to **12 paid requests** per six-case
batch, urgency first then intent, no retry; if the first request fails,
do not start the second; systemic failures halt subsequent cases):

```sh
node scripts/eci/semantic-split-eval.cjs --live-model --batch 2
```

No live patient data, deployment, production runtime changes, real phone
calls, appointment actions or SMS. Batch 2 is a useful difficult
development comparison; it is not an unseen holdout at this point.
If the split experiment does not materially improve the baseline, compare
a stronger approved model or revise the architecture before further
tuning. Any 99% claim requires independent multilingual holdout cases,
real ASR/telephony and workflow evidence, and explicit safety review.

## SMS5F.5 — grounded intent contract (V6, opt-in)

V5 split baseline: batch 1 4/6, batch 2 3/6, batch 3 3/6, overall
10/18 exact (55.56%) instead of V4's 7/18. All 36 scope requests
completed. Reported independent urgency signals matched all 18
development cases (three present and fifteen not_indicated), including
the incomplete urgent case. This is a limited synthetic result, not
clinical validation. V5 reported 27,460 total tokens versus V4's
27,405 (but twice as many requests and potentially different latency).
Five failing cases had missing patient anchors (one also mistook
declined callback for declining the actual request). Three had invalid
partial/unreviewed intent proposals. For those partial cases, the final
safety hold was correct but the proposed intent contract was not.

V6 keeps the exact same independent urgency schema, instructions and
model. The new grounded_intent schema is a root object containing
disjoint nested review variants: insufficient has only its state;
meaningful has a patient anchor and four intent claims. Each supported
claim requires a nonempty patientEvidence list and an assistant
contextEvidence list (which may be empty). Negative/uncertain claims
contain only their state. Runtime validation still confirms exact
original substrings, correct speaker roles, reference limits, and
consistent outcomes; the provider schema is not relied on alone.
No assistant-only evidence can authorize a positive assertion. No
genuine uncertainty becomes absence. Nested anyOf and required object
properties follow the official Structured Outputs guide:
https://developers.openai.com/api/docs/guides/structured-outputs?api-mode=chat

Trusted incomplete histories no longer call the intent classifier in V6.
Instead, deterministically produce reviewed=false and null for the four
other intent claims. The independent urgency request still runs and
must produce valid evidence; provider or grounding failure remains an
inconclusive or failed case. The report explicitly identifies
intentSkippedTrustedIncomplete and the not_required_trusted_incomplete
provider status. A skip is not evidence of improved model inference.
For a complete history, the model must choose meaningful or insufficient;
any invalid/malformed branch holds, and an insufficient decision on a
meaningful fixture fails the expected outcome check. No expected labels
are rewritten. No production use is enabled.

The V4 and V5 modes remain available unchanged. Explicit V6 plan:

```sh
node scripts/eci/semantic-split-eval.cjs --plan-grounded --batch 2
```

Live comparison (six fixed synthetic cases, at most 12 requests for
batch 2; batches 1 and 3 each at most 11 because one is known incomplete):

```sh
node scripts/eci/semantic-split-eval.cjs --live-grounded --batch 2
```

Same model, existing shared validator, no automatic retries, no live
patient data. The V6 schema and semantic performance still require a
genuine provider run; mocked tests neither establish API acceptance
nor measure model reliability.

## SMS5F.6 — controlled model capability benchmark

V6 with gpt-4o-mini produced 3/6 exact matches in batch 2 and 3/6
in batch 1, with no observed urgency errors in those batches. The
architecture and labels remain frozen for this comparison. The official
API deprecations page lists gpt-5-mini as shut down on December 11,
2026, and recommends gpt-6.1-terra. Use that supported successor as
the initial candidate, not an automatic replacement for the baseline.
The original model is also deprecated; separating the scopes lets us
benchmark an urgency successor later in its own controlled experiment.

Only V6 grounded intent may explicitly select the candidate. The urgency
request remains exactly the existing gpt-4o-mini request. The intent
request retains the same endpoint, prompt, normalized synthetic turns and
strict schema; model-specific parameters change to reasoning_effort:low
(no temperature parameter) and a 4,096 completion-token cap to accommodate
reasoning tokens. The existing 14-second transport and 15-second interpreter
deadlines are unchanged; a slower model may time out and that counts as an
operationally inconclusive case, not successful inference. No retries,
aliases outside the fixed allowlist, fallback to another model, or live
patient data. Report requested model/settings by scope, actual reported
model IDs and usage by scope, and reasoning token count if the provider
reports it. Reasoning tokens are included in completion token counts,
not added to the total a second time. The original V4/V5/V6 commands still
use their existing model and request parameters.

Read-only plan (no API key or billable request needed):

```sh
node scripts/eci/semantic-split-eval.cjs --plan-grounded --batch 2 --intent-model gpt-6.1-terra
```

Explicit live synthetic benchmark (up to six urgency and six intent
requests; batch 1 and 3 each skip one trusted incomplete intent):

```sh
node scripts/eci/semantic-split-eval.cjs --live-grounded --batch 2 --intent-model gpt-6.1-terra
```

Compare with the original V6 results before deciding on architecture.
This compares model configurations rather than model weights alone
because the candidate has different reasoning and output settings.
Availability under the user's API project and live schema acceptance
remain unverified until the first real request. A provider error halts
further requests. All tests are synthetic and development-only; no
production calls, deployment, patient care, or independent accuracy
certification are implied.

Official references:
- https://developers.openai.com/api/docs/deprecations
- https://developers.openai.com/api/docs/models/gpt-6.1-terra
- https://developers.openai.com/api/docs/guides/deployment-checklist
- https://developers.openai.com/api/docs/guides/token-counting
