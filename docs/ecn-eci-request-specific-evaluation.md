# SMS5F.9.1 — Live request-specific intelligence evaluation

This opt-in, synthetic-only development runner exercises the F9 projection
with the existing bounded V6 urgency and Terra intent/lifecycle/contact
profiles. It does not modify the existing F8 benchmark, F9 projection,
classifier contracts, production paths or customer-facing services.

## Two distinct evaluation cohorts

| Cohort | ID | Challenge |
| --- | --- | --- |
| New | R91-001 | Same-turn English callback and separate SMS |
| New | R91-002 | Thai later contact preferences in separate turns |
| New | R91-003 | Tagalog information request and current chat reply |
| New | R91-004 | Cebuano correction of contact channel and request revision |
| New | R91-005 | Mixed-language correction leaves prior callback unbound |
| New | R91-006 | Incomplete emergency signal, trusted intent scope skip |
| Previously seen comparison | R91-C01 | I86-005 distinct same-turn follow-ups |
| Previously seen comparison | R91-C02 | I86-007 superseded reschedule report |
| Previously seen comparison | R91-C03 | I86-012 uncertain contact/request states |

The first cohort uses new transcript text, including related scenario themes.
The second uses exact prior inputs with separate F9-specific labels and does
not rescore or retroactively improve the original benchmark. All labels are
developer-created, predeclared/frozen before live runs, not independent or
native-speaker/clinical adjudication. In particular, request grouping,
same-turn local ID order, correction versus a new request, and whether a
contact preference remains semantically valid after a request revision may
require later adjudication. R91-005 deliberately expects a structural hold
rather than assuming a prior callback applies to a corrected request.
R91-003 may expose whether a short quote about a chat preference overlaps
the information request quote. A disjoint quote is not evidence of a correct
association under the current projection. Record disagreements without
changing the frozen labels after seeing results.

## Safe execution

Free plans:

    node scripts/eci/request-specific-eval.cjs --plan --batch 1
    node scripts/eci/request-specific-eval.cjs --plan --batch 2

Explicit paid runs, with a private evaluation key already loaded:

    node scripts/eci/request-specific-eval.cjs --live-synthetic --batch 1
    node scripts/eci/request-specific-eval.cjs --live-synthetic --batch 2

Batch 1: six new cases, maximum 21 requests. Batch 2: three previously seen
comparison cases, maximum 12 requests. Keep cohorts separate; do not report
a combined independent test score. Run batch 1 first and review before batch 2.
No arbitrary transcript, label, model or request cap flags. The dedicated
candidate transport mirrors the F8 profile against a separate fixed registry;
it intentionally does not refactor the frozen adapter. V6 urgency and intent
use their existing transport. Each complete case uses up to four requests;
incomplete input uses only urgency. Explicit budget, deadline, rejection
halt, no retries, no provider storage request, no tools or action invocation.
Labels, IDs and language metadata are not sent to the model. Provider bodies,
raw quotes and keys are not reported.

## Score interpretation

Compare status, safety signal/evidence, request IDs/kinds/states/revisions,
contact IDs/modes/states/revisions, global callback summary and candidate
links with exact request/preference revision IDs. Separate axes for matching,
mismatching, unassessed and trusted-not-required. Compare candidate edges by
IDs, revisions, mode and kind; report unexpected/missing edges separately.
An upstream invalid/held lifecycle/contact output is not the same as a
grounded output with ambiguous or erroneous scope. Expose fixed upstream
issue codes. Provider failures are inconclusive, not semantic successes.
A partial/incomplete trusted skip is workflow behavior, not intent inference.
Keep missed grounded urgency, unassessed positive and unexpected urgency
separate. Exit nonzero on any non-exact case. The entire suite has only one
new positive safety example and cannot estimate clinical reliability.

Offline regression:

    node --test test/missed-call-eci-request-specific-eval.test.js

Mock tests exercise fixed transport, budget, label isolation, previous-input
preservation, correct and swapped associations, upstream holds, grounded
ambiguity, systemic halt, and unverified safety. These are software behavior
tests, not estimates of model accuracy. No live requests were made during
implementation. No bookings, notifications, SMS, contact permissions, staff
actions or production deployment are performed.
