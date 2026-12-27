# SMS5F.11.5 — Live cross-turn intelligence challenge

Development-only model benchmark for the unmodified F11.4 sidecar. Run
against the fixed synthetic registry, not real patient or call transcripts.
No changes to F11.4, Terra configuration, F11.2 voice shadow, booking decision
planner, provider credentials, production channels or clinic operations.

## Cohorts and budget

| Batch | Cases | Maximum paid requests |
|---|---|---:|
| 1 | Reconstructed English F11.4 comparison, new Thai correction, new English later SMS | 15 |
| 2 | New Tagalog Messenger correction, new Cebuano voice correction, mixed-language ambiguity-only control | 15 |
| 3 | New withdrawal, same-turn control, incomplete urgent signal | 11 |

Nine fixed cases, eight new examples/controls, one previously seen
reconstruction (not the actual call transcript). No independent human/native
speaker or clinical annotation claimed; these are author-labelled development
fixtures, not a gold-standard or representative reliability sample. Voice
cases are written transcripts, not actual ASR tests. The comparison has an
explicit withheld assistant turn, with the F11.2 rejection guard and
instruction applied to the original four scopes; no original interrupted
content is available. The optional association scope sees patient-only units.

Original scopes: gpt-4o-mini urgency and Terra baseline/lifecycle/contact;
Terra optional association only when F11.4 requests it. A complete case has
at most 5 calls; the trusted incomplete case has only the urgency call.
Total ceiling 41 calls across the three separately selected batches.
No retry; each adapter is fixed to an exact synthetic case and scope,
requires explicit enable and a private API key, has a bounded deadline,
response limit, fixed model and schema, and validates reference inputs.
The runner stops the batch on systemic provider/transport failure. The
CLI does not commit outputs, store transcripts or log provider bodies,
keys, evidence spans or offsets. Requests have store:false; this does
not itself override provider data retention policies.

## Frozen scoring

The expected final current request inventory (chronological identity,
kind, state), final current preference inventory (mode/state multiplicity),
and expected scoped links (request identity, mode, state) are fixed in
the registry before live requests. Revision numbers are validated against
the actual current grounded entries, not compared to a single expected
revision count: equivalent event decompositions can produce different
counts. This is a final-intent/association evaluation, not a new lifecycle
transition benchmark. Existing exact revision fixtures remain unchanged.

The base's candidate links are scored separately from the union of base
and new sidecar candidates. No sidecar candidate modifies the base, creates
a request, or becomes an operational action. Link assessment is meaningful
only if the expected request IDs/kinds/states and preference inventory
match. On an upstream mismatch, show unscored candidates explicitly,
not successful or zero-error links. Count false base, false combined and
false added links as multisets. Count missing/recovered links separately.
A wrong proposal remains a failure even if another scope is unavailable.
Report original and combined exact case matches; do not count availability
failures as green. Positive safety signal, missed/unassessed/unexpected
urgency, unexpected candidate, skipped/attempted review and provider usage
remain independent diagnostics.

The mixed two-invoice ambiguity control has no gold upstream inventory:
it scores safety and whether the new sidecar avoids proposing a unique
association. Report it separately; never include it in exact semantic
accuracy denominators. Its base associations are unscored, not endorsed.
The same-turn control expects no extra association call. The incomplete
case expects grounded urgency and no intent or association calls.
A candidate can still be semantically wrong despite structural grounding.

## Run locally

First run offline tests:

```sh
node --test test/missed-call-eci-request-continuity.test.js \
  test/missed-call-eci-request-continuity-eval.test.js
node scripts/eci/request-continuity-eval.cjs --plan --batch 1
```

After reviewing the plan, with the API key already loaded locally:

```sh
node scripts/eci/request-continuity-eval.cjs --live-synthetic --batch 1
```

Review results before proceeding to batches 2 and 3. A failed run has
nonzero exit code and per-case diagnostics; do not automatically repeat
charges or change labels to match outputs. The mocked tests exercise
all three batches, conditional call counts, known recovered links,
wrong/invalid proposals, upstream label mismatches, withheld references,
systemic halt and fixed synthetic scoping. These are simulations, not
evidence that Terra generalizes or reliably understands speech.

If actual evidence is encouraging, a future separately authorized
controlled call can evaluate the new sidecar under existing direct-call
identity, interruption, privacy and routing safeguards. No reuse of the
consumed F11.3 lab or actual call evaluation in F11.5.
