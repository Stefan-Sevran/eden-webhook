# SMS5F.11.6 — Intent dimensionality and measurement refinement

Development-only evaluation. No runtime ECI, model configuration, historical labels, original evaluator, provider permissions, deployment, booking, SMS or clinic workflows change.

## Frozen F11.5 baseline

The three reported batches contained 5/8 exact primary cases (62.5%) and 1/1 narrow ambiguity-only control. 33 actual model requests, 0 conditional association calls. Three primary failures (N115-003, N115-004, N115-007) showed request-kind mismatches with matching states, contact preferences and apparent ordinal link alignment. Original link scoring was unassessed for those mismatches. The control did not establish correctness of its base associations. One positive urgency example matched; this is not clinical validation.

The additive diagnostic reports the original result and base result, and separately compares request-ID structure, state, kind, preferences, and original/conditional link scores. It distinguishes:
- taxonomy-only **structural** disagreement — not semantic equivalence;
- upstream semantic disagreement — adjudication required to establish genuine misunderstanding;
- scored association disagreement vs unscored structural link disagreement;
- provider/evidence unavailability, guardrail violations, safety disagreements and unnecessary association reviews.

The original labels and exact scores remain authoritative for the original suite. Numeric request IDs do not establish topic identity. Historical rows lack raw topic evidence, request revisions, timing and operational decisions; do not infer genuine understanding, harmless taxonomy differences or consequential operational errors from them. Controls stay out of primary accuracy. A subset is explicitly marked incomplete; changed labels and duplicate cases rejected.

Optional diagnostic run on original saved F11.5 terminal output or JSONL (not raw patient data):
```sh
node scripts/eci/request-continuity-diagnostics.cjs batch1.jsonl batch2.jsonl batch3.jsonl
```
Use actual file paths or pipe saved case records into the script with argument `-`. No live request, no regrade.

## Why taxonomy can matter

```sh
node scripts/eci/request-continuity-isolated-eval.cjs --policy-check
```

The offline counterfactual preserves identical evidence and SMS preference but changes the controlled request kind. In all three clinic booking modes, `follow_up` yields prepare_follow_up_reply, `information` yields consult_clinic_knowledge, and `other` yields clarify_request. This measures **decision sensitivity**, not which kind is correct for a historical case, nor whether a real-world action occurred. Actual operational correctness requires an independently labeled decision and execution test. Future intent-dimensionality work should separate objective, subject, contact modality, state, timing and correction history before changing production taxonomy. No taxonomy is changed in this release.

## Targeted association challenge

The fifth Terra classifier is the only paid scope. Controlled upstream evidence is fixed synthetic literal patient spans passed through the unchanged urgency/baseline/lifecycle/contact folds and frozen base review; they are not model outputs, do not test their accuracy, and are not ground truth for arbitrary conversations. The input to the fifth scope contains only the actual patient span catalog, anchors and eligible current revisions produced by the existing sidecar; no expected labels, assistant text or live patient data. Every fixture and its gate are checked offline before payment. Exact immutable input contract, one request per eligible case, fixed model/endpoint, no retries, bounded response, store:false. No arbitrary file input.

| Batch | Case | Target |
| --- | --- | --- |
| 1 | I116-001 | Two independent later contact preferences, reverse request order (2 recoverable links) |
| 1 | I116-002 | Thai literal topic, 2 competing requests (1 recoverable link) |
| 1 | I116-003 | Unspecified January vs February statement (abstain) |
| 1 | I116-004 | Mixed Tagalog/English Messenger (1 recoverable link) |
| 2 | I116-005 | Negation + pronoun-only other request; abstain under conservative literal-topic contract |
| 2 | I116-006 | Already scoped same-turn link; no fifth call |
| 2 | I116-007 | Trusted incomplete history; no fifth call |
| 2 | I116-008 | Controlled positive safety signal; no fifth call |

All examples are development synthetic fixtures, not a blind independent holdout. The Thai/mixed labels should receive native review before clinical or external use. I116-005 deliberately exercises a limitation of the literal-topic experiment: a human may resolve “other request” by elimination, but the sidecar must not.

```sh
node --test test/missed-call-eci-continuity-measurement.test.js
node scripts/eci/request-continuity-isolated-eval.cjs --plan --batch 1
node scripts/eci/request-continuity-isolated-eval.cjs --plan --batch 2
```

Preflight: 8 cases, 5 eligible, at most 4 + 1 paid requests. Once separately authorized:
```sh
node scripts/eci/request-continuity-isolated-eval.cjs --live-synthetic --batch 1
node scripts/eci/request-continuity-isolated-eval.cjs --live-synthetic --batch 2
```

Report raw target accuracy independently of accepted evidence-grounded candidate accuracy; false links and missed links are counted separately. A wrong raw candidate rejected by grounding does not count as a correct model abstention. A literal but semantically wrong accepted candidate remains a failure even when the read-only planner is protected. Malformed responses are not correct abstentions; provider outages are inconclusive, not zero errors. A system failure halts paid calls; offline controls may continue. Count and report recovery of the four expected links, both abstentions, and all three gate controls separately. Report pure planner preview outcomes under all booking modes against fixed expectations (no promotion of sidecar into base, no execution authorization). The planner's successful protection does not prove the recovered link is safe to deploy. No raw model response, transcript, span texts or credentials logged. Do not compare this five-call isolated score directly to F11.5 end-to-end exact-match accuracy.

Next: inspect real isolated results before modifying the sidecar or underlying taxonomy. If the association layer performs well, design new spoken challenges; do not treat synthetic scores or a single good call as 99% production accuracy.
