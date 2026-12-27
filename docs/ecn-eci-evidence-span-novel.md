# SMS5F.10.5 — Fine-grained intelligence challenge

Development-only generalization evaluation of the frozen F10.4 evidence-span adapter and F10.0 decision planner. The user-reported F10.4 comparison passed five previously seen conversations and ten decision variants; this does not establish generalization or production accuracy.

## New synthetic development cohort

Eight newly authored fictional conversations, five language groupings, voice transcripts and Messenger. Sixteen fixed policy/context variants. Expected observations and decisions are fixed before live evaluation. These examples are independent of the earlier exact transcripts, not independently authored or annotated; some challenge themes intentionally carry over. They are not recorded speech, clinical acceptance data, or a representative patient sample. Native-language and clinical review remain necessary.

| Batch | Case | Challenge | Variants |
|---|---|---|---:|
| 1 | N105-001 | Three distinct follow-up topics and contact modes in one unpunctuated utterance | 2 |
| 1 | N105-002 | Thai continuous text, separate phone and SMS follow-ups | 2 |
| 1 | N105-003 | Tagalog contact-mode correction, obsolete request context | 2 |
| 1 | N105-004 | Cebuano answered inquiry with an unaccepted callback offer | 2 |
| 2 | N105-005 | Incomplete conversation; no visible urgency signal; clarification without routine staff handoff | 2 |
| 2 | N105-006 | Immediate human request and separate booking, different clinic policies | 2 |
| 2 | N105-007 | Explicit uncertainty about an earlier requested callback | 2 |
| 2 | N105-008 | Explicit emergency signal overrides administrative scheduling candidates | 2 |

For N105-007, the synthetic expectation is a hold, not a cancellation or automatic callback. For incomplete history, absence of a visible urgency signal is not medical clearance. The explicit emergency case measures escalation precedence, not diagnostic competence.

## Frozen evaluation and safety

The new runner and provider mirror F10.4's transport and scoring against the new fixed registry. Existing classifiers, span decoding, evidence checks, association, decision logic, and previously published fixtures stay unchanged. The registry binds each paid lifecycle/contact call to the exact normalized synthetic input, with a bounded request budget. Expected labels, policy and context remain local; no clinic or real patient data is sent. No actual booking, reply, SMS, call, staff alert or authorization. No automatic retries; systemic failures halt. Trusted incomplete histories skip the intent scopes.

Mocked tests verify all eight expected semantic results and sixteen policy variants. Fault injection distinguishes structurally valid but swapped links, omitted preferences, stale corrections, unaccepted offers, omitted urgency or unnecessary safety review, and transport failure. Mock success is wiring evidence only. Separate report axes identify safety, grounding, semantic, association and decision errors. Retain failures and inconclusive results; do not revise labels to fit live outputs. If an expectation proves genuinely ambiguous, document the adjudication separately from the frozen first-run report.

## Commands

Offline, zero paid API requests:
```sh
node --test test/missed-call-eci-evidence-span-novel.test.js
node scripts/eci/evidence-span-novel-eval.cjs --plan --batch 1
node scripts/eci/evidence-span-novel-eval.cjs --plan --batch 2
```

Only after publication and explicit paid-test approval, with the private evaluation key already loaded:
```sh
node scripts/eci/evidence-span-novel-eval.cjs --live-synthetic --batch 1
node scripts/eci/evidence-span-novel-eval.cjs --live-synthetic --batch 2
```

Batch 1: four cases, eight decision variants, at most 16 API requests. Batch 2: four cases, eight variants, at most 13 requests. Total maximum 29; no automatic reruns. A nonzero exit denotes at least one failed or inconclusive case (or a held CLI). Keep ordinary and granularity-stress results separate. Require human review of the results before a subsequent isolated, read-only staging experiment; this small synthetic challenge cannot substantiate 99% accuracy or authorize production.
