# SMS5F.11.7 — Multidimensional patient intent architecture

## Evidence motivating this step

F11.5's original exact result remains 5/8 primary cases (62.5%) and one narrow control. F11.6's user-executed isolated synthetic challenge was 5/5 live model cases plus 3/3 offline controls, four expected associations recovered, two correct abstentions, no false or missing links, all 24 policy-only previews matched; five API calls and 6,144 reported tokens. The isolated upstream was controlled, not an end-to-end accuracy measurement. No real patient outcomes, speech recognition, clinical reliability, or runtime actions were evaluated.

The F11.6 counterfactual demonstrated that a legacy kind distinction changes the frozen planner's next action. Do not reinterpret the original taxonomy labels or treat the three earlier kind-only structural alignments as semantic equivalence.

## Objective

Separate independent dimensions of a patient request rather than encoding its substance and delivery into one mutually exclusive kind. This is a **new development-only sidecar**, not a production replacement for the lifecycle/contact/decision layers. The existing V6, evidence-span, continuity, urgency and decision contracts remain unchanged.

| Dimension | Representation |
| --- | --- |
| Identity / lifecycle | Existing request ID, current revision, legacy kind, state |
| Objective | Independent bounded enum: obtain_information, obtain_document, arrange_appointment, change_appointment, cancel_appointment, resolve_administrative_issue, reach_human, other |
| Subject | Original patient evidence reference; no free-text reconstruction or canonical clinic service ID |
| Service timing | Literal current-revision patient timing reference for the underlying visit/service/action, not a delivery clock |
| Delivery | Existing current-revision explicit contact preference and validated association provenance (base_candidate or continuity_candidate) |
| Delivery timing | Literal evidence inside the associated current preference's explicit patient witness, independently for each preference |
| Revision history | Provenance of each dimension; earlier objective/subject evidence is historical, not an asserted current fact |

E.g. “Please arrange a dental cleaning on Monday, and send me the invoice by SMS tomorrow” is two requests. The first is appointment objective + cleaning subject + service timing Monday. The second is document objective + invoice subject + SMS + delivery timing tomorrow. No appointment date is inferred from the SMS delivery time. A later correction can establish a new service time while earlier topic evidence remains historical. In this initial conservative version, a historical subject or objective is not automatically carried forward as a current value. A full current reaffirmation can establish the value again. No date/timezone normalization, patient identity inference, document fulfillment, slot validation or consent.

## Contract

`eci/multidimensional-intent-review.js` exports:
- `MULTIDIMENSIONAL_INTENT_VERSION`
- `multidimensionalIntentSchema()`
- `createMultidimensionalIntentReview({classifyUrgency,classifyBaselineIntent,classifyLifecycle,classifyContact,classifyAssociation,classifyDimensions,timeoutMs})`

Explicit dependency injection only. It invokes the frozen F11.4 reviewer, capturing the exact upstream span responses in memory and using only those accepted by the existing decoder/fold. Returns `{base,continuity,dimensions}` with the first two verbatim. Do not persist span catalogs/IDs as durable facts: reference IDs are local to this normalized conversation and runtime segmentation. No raw patient/assistant text is returned by this sidecar.

A single optional dimension classifier runs when complete, safe in the supplied history (not medical clearance), grounded lifecycle/contact/baseline, no baseline disagreement, and at least one eligible active request with bounded anchors. Unresolved contact scope alone does not prevent studying an objective/subject, but only existing associated current requested modes can be examined for delivery timing. Unassociated requested preferences remain separate and cause a dimension hold. A held base remains held; a provisional continuity candidate remains provisional. Terminal requests are excluded and never reopened. Uncertain/positive/unavailable safety, incomplete input, unsupported upstream, no active requests, or over-budget anchors skip/hold without a dimension request. No automatic retry.

Only patient span catalog, request revision anchors and scoped preference anchors/metadata enter the dimension scope. Assistant words, raw external facts, keys, hidden labels and authorization are excluded. Patient text is untrusted data. The classifier may return observed (literal unit-range reference; objective also a bounded label), not_stated or uncertain. The local validator independently checks exact shape, current request/preference IDs, row uniqueness, role, range boundaries, literal uniqueness, revision, containment in a corresponding anchor, competing request/preference overlap, and timing overlap. Service timing cannot borrow an overlapping contact witness even if the model omitted the delivery time. Assistant-only offers do not establish patient timing. Old preference revisions cannot supply current delivery times.

Returned field states: current_candidate, historical_candidate (objective/subject only), not_stated, uncertain, unresolved. "Not stated" is a model observation, not proof of absence. Field-level grounding failures remain separate from valid fields; malformed row inventories reject the whole dimension response. Any uncertain/rejected/historical field or missing current objective/subject causes sidecar hold. A structural witness is NOT semantic proof of its objective/subject/time interpretation. E.g. an actual literal date or negated topic is not necessarily a correctly interpreted timing or subject. A broad or incomplete upstream anchor may force abstention. The deliberate restrictiveness should be measured before any relaxation, not repaired by language keyword rules.

`executionAuthorized=false` always. Do not call the existing planner with dimensions as if they were a request-specific review. The planner continues to consume only the frozen base. No new provider adapter, live benchmark, production invocation, deployment, or device action is included.

## Testing

```sh
node --test test/missed-call-eci-multidimensional-intent.test.js
node --test test/missed-call-eci*.test.js
```

Tests inject known synthetic classifiers, not model-generated outputs. They exercise multi-request examples, corrections and revision provenance, independent service/delivery times, cross-turn and same-turn association, Thai/Messenger, taxonomy separation, stale/foreign/colliding evidence, negative/unknown cases, assistant offer acceptance, withdrawn requests, complete/partial and safety/baseline gates, malformed/oversized/duplicate responses, timeout and concurrent isolation, original review immutability and unchanged policy previews.

## Recommended next: F11.8 isolated live dimension challenge

Freeze fresh synthetic labels for objective, exact subject identity/evidence, service timing role, per-preference delivery timing, historical/current status, and correct uncertainty. Independently measure raw semantic proposals vs structurally accepted evidence; score each dimension separately and exact per-request/conversation combinations. Include cases with semantically wrong but literally valid evidence, multiple service/time combinations, revisions, two preferences, clinical signal/partial gating, and multilingual code-switches with later native review. Keep synthetic-only controlled upstream first; conditional additional scope bounded by a separately authorized paid request budget. Compare planner decisions as policy-only previews rather than claiming operational success. Later add a separately tested field-level continuity/renewal mechanism for carrying unchanged dimensions safely across revisions. Do not promote this sidecar or migrate the frozen taxonomy before that evidence.
