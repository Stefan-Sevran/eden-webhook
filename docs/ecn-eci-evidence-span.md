# SMS5F.10.4 — Fine-grained evidence intelligence

Development-only comparison. F10.3 live results were 7/8 semantics and 16/17 decision variants (7/7 ordinary cases, 16/16 variants on correctly interpreted cases). R103-008, the punctuation-free stress case, identified two follow-up requests but observed only a telephone preference and an ambiguous link covering both requests. The SMS preference was missing. The planner safely held; no unexpected operational/staff candidate or execution authorization. No unsafe authorization, omitted grounded urgency or unexpected staff candidate across the two F10.3 batches.

## Isolated span transport

- Lifecycle/contact models select an inclusive pair of local unit IDs (`startId,endId`) instead of one punctuation-based segment ID or literal quotes. This permits separate references within a single unpunctuated utterance. Unicode word boundaries from the local ICU implementation are used with a fixed locale and checked against grapheme boundaries. They are not semantic boundaries. All original whitespace, punctuation and text remain visible; only nonwhitespace units within size bounds receive IDs.
- The pair must refer to real ordered units in the same turn. Decode the exact contiguous source substring including intervening text; never infer missing words, insert punctuation, translate, approximate, or ask the model to generate offsets. Original roles, turn ordering, maximum quote length (600 UTF-8 bytes), distinct-turn evidence and event-turn anchoring remain mandatory. The catalog and source are bounded; incomplete histories still skip these classifiers.
- Repeated literal ranges are rejected: the unchanged downstream quote-only projector cannot retain occurrence identity, so selecting an ID pair does not bypass this limitation. Use unique contextual evidence or hold. Overbroad or partially overlapping evidence retains original ambiguity/hold behavior.
- The generic instructions ask the model to preserve all explicitly expressed independent modalities and topic-specific spans, including when punctuation is absent. Both the representation and this general instruction change; a live improvement would not isolate their individual effects.
- Existing F10.2/F10.3 modules, fixture labels, safety and baseline classifiers, request validator, association logic and decision planner remain unchanged. The new wrapper reconstructs exact quotes for the original frozen validators. The provider sends only the registered synthetic catalog to the lifecycle/contact scopes, with the same model and transport profile as F10.3. Neither case IDs, scores, policy nor operational context are sent to the provider.
- Structural grounding is not proof of semantic support. Incorrect or omitted intent/preferences, overly broad or repeated spans, ICU word-boundary differences and ambiguous meaning can still fail. This experiment neither grants execution authority nor changes booking, staff, SMS, or production functionality.

## Focused comparison

These are previously seen cases, not new independent acceptance evidence. Fixed original F10.3 inputs and labels.

| Batch | Cases | Policy variants | Maximum API requests |
|---|---|---:|---:|
| 1 | R103-008: punctuation-free two requests / two contact modes | 1 | 4 |
| 2 | R103-002 (Thai scoped follow-ups), R103-003 (Tagalog corrections), R103-005 (incomplete urgent safety), R103-007 (Cebuano accepted callback) | 9 | 13 |

Mocked responses demonstrate the original stress-case labels can now be satisfied structurally and all four controls retain expected decisions. Fault tests cover unknown/reversed/cross-turn/future ranges, repeated text, excessive size, grapheme safety, malformed evidence, broad/partial overlap, omitted SMS, unregistered and incomplete transport inputs, and systemic rejection. These are wiring and fail-closed tests; no real model result has been established by the mocks.

Offline:
```sh
node --test test/missed-call-eci-evidence-span.test.js
node scripts/eci/evidence-span-eval.cjs --plan --batch 1
node scripts/eci/evidence-span-eval.cjs --plan --batch 2
```

With explicit paid-test approval and the private evaluation key loaded:
```sh
node scripts/eci/evidence-span-eval.cjs --live-synthetic --batch 1
node scripts/eci/evidence-span-eval.cjs --live-synthetic --batch 2
```

At most 17 requests total, no automatic retries, systemic failure halts. Report exact semantic and decision results, reference rejections, missed or spurious contacts, wrong/missing associations, and safety/authorization separately. A focused retest pass would justify an independent novel challenge, not a 99% accuracy claim or production activation.
