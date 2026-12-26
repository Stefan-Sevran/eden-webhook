# SMS5F.10.2 — Experimental evidence-reference transport

F10.1 live development results: 7/8 conversation cases, 18/22 decision variants, 18/18 variants on correctly interpreted cases. D101-003 held on literal_quote_mismatch in lifecycle review and event evidence. No independent decision failure, unexpected operational candidate, missed expected safety review or authorization. 29 requests, 27,743 reported tokens.

## New isolated transport

Lifecycle and contact classifiers select integer segment IDs instead of reproducing literal quotes. Catalog IDs are local to one normalized conversation, fixed by turn order and deterministic punctuation/line/Thai whitespace boundaries. All text remains present, including unselectable long segments; the adapter recreates only original contiguous substrings (outer whitespace trimmed). Excessive fragmentation, invalid shape, unknown IDs, duplicate turns, future references, assistant-only review anchors or missing event-turn references fail closed. No fuzzy quote repair, new events, or changes to existing validation, identity projection, safety, baseline or decision planner.

Segment boundaries are not semantic boundaries. In particular unpunctuated text, multiple requests within one segment, and repeated substrings can remain ambiguous. A selected valid ID is not proof the selected text supports the asserted event. Existing event validation and request-specific association continue to apply; a new independent evaluation is needed to assess semantic errors and overbroad segment selection. This is a development-only experiment, not a new authority or live action adapter.

## Focused comparison

Two already-seen F10.1 cases, same frozen labels and local policies. Batch 1 D101-003 (Tagalog rescheduling correction, four variants) is a previously failed evidence case; batch 2 D101-007 (Thai separate same-turn callback and information query, two variants) is a previously successful regression control. Four provider calls each; no retries. Only lifecycle/contact transport differs; urgency and baseline retain exact-quote contracts. New provider strictly binds the catalog and schema to the fixed synthetic case; labels and policy/context are never sent. No real patient data, workflow mutation or staff communications.

```sh
node --test test/missed-call-eci-evidence-reference.test.js
node scripts/eci/evidence-reference-eval.cjs --plan --batch 1
node scripts/eci/evidence-reference-eval.cjs --plan --batch 2
```

After explicit approval for paid synthetic evaluation, run once per batch:

```sh
node scripts/eci/evidence-reference-eval.cjs --live-synthetic --batch 1
node scripts/eci/evidence-reference-eval.cjs --live-synthetic --batch 2
```

Report original semantic and decision scores plus reference diagnostic status and resolved count. A pass on the focused retest is not independent evidence of accuracy or generalization. Compare with original F10.1 results without replacing them.
