# SMS5F.8.6 — Expanded intelligence challenge (development only)

The original F8.5 batch remains unchanged. Its reported first live run matched
5 of 6 cases exactly (21 requests, 19,908 reported tokens). The Thai callback
case differed on pending versus awaiting_confirmation; keep that result as
reported rather than retroactively adjusting labels.

Two pre-labelled synthetic batches extend the same integrated evaluator,
without changing V6, Terra, safety review, lifecycle rules, contact rules,
provider profiles, association logic or scoring.

| Batch | ID | Focus |
| --- | --- | --- |
| 2 | I86-001 | Cebuano information request answered |
| 2 | I86-002 | Explicit Cebuano callback |
| 2 | I86-003 | Thai cancellation claim without operational proof |
| 2 | I86-004 | Tagalog withdrawal of booking |
| 2 | I86-005 | Code-switched independent follow-ups, same-turn contact ambiguity |
| 2 | I86-006 | Incomplete audio transcript, no observable urgency signal |
| 3 | I86-007 | Correction supersedes reported rescheduling completion |
| 3 | I86-008 | Cebuano booking withdrawal with separate answered information request |
| 3 | I86-009 | Thai SMS preference instead of telephone |
| 3 | I86-010 | Tagalog current-channel reply preference |
| 3 | I86-011 | Explicit emergency with no administrative request or callback |
| 3 | I86-012 | Code-switched uncertainty about a previously requested callback |

These labels are developer-authored, frozen before testing and not independent
or clinically/native-speaker adjudicated. In particular, grouping multiple
requests sharing a turn, interpreting pending versus awaiting confirmation,
and uncertainty about a previously requested callback can warrant later
adjudication. Record any ambiguity separately without editing the frozen
benchmark after viewing model results. These are transcript-level synthetic
development tests, not speech recognition, clinical safety or real booking
accuracy measurements. The original F7 independent holdout is unaffected.
Safety non-indication is not medical clearance.

Free offline plans:

    node scripts/eci/integrated-eval.cjs --plan --batch 2
    node scripts/eci/integrated-eval.cjs --plan --batch 3

Explicit paid synthetic runs, with private evaluation API key already loaded:

    node scripts/eci/integrated-eval.cjs --live-synthetic --batch 2
    node scripts/eci/integrated-eval.cjs --live-synthetic --batch 3

Each is six conversations; request caps are 21 and 24 respectively. Review
batch 2 before deciding to run batch 3. Same model scopes, strict transport
bounds, systemic-failure halt and result redaction as F8.5. Keep observations
by safety, evidence, request lifecycle, preference, callback, links and
overall status, with unassessed axes and trusted incomplete skips separate.
No provider request is made by the plan or offline regression tests. Neither
suite executes production bookings, sends messages or notifies staff.

    node --test test/missed-call-eci-expanded.test.js test/missed-call-eci-integrated.test.js

The mock tests verify software mechanics using prearranged responses; they
do not predict live semantic accuracy. Next evaluate the frozen live cases,
then use the discrepancy types to guide generalizable improvements rather
than adding case-specific exceptions.
