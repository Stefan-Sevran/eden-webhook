# SMS5F.11.4 — Cross-turn request continuity (development only)

## Observation and scope

The first controlled spoken memory challenge succeeded at the live voice-agent
level. The separate F11.2 shadow report had a grounded lifecycle and grounded
contact review, a requested SMS with a candidate request link, and a requested
telephone callback with no distinct match. The three interrupted assistant
turns were withheld. All decision previews held, and no execution occurred.
The original provider evidence is intentionally not logged; the precise cause
of the missed match is not known. Do not treat this case as a measured
accuracy improvement or infer the exact raw model evidence from the report.

The frozen F9 request-specific projection requires same-turn containment of
exact current patient evidence. Do not weaken that comparison or rewrite
original tests, scores, urgency, contact/lifecycle folds, or decision policy.

## Experimental sidecar

`eci/request-continuity-review.js` wraps the frozen evidence-span review and
returns `{base, continuity}`. The base output is unchanged. The sidecar is
not a replacement review and must never be passed to the decision planner.
It is not connected to any provider, voice server, dashboard, database,
Messenger consumer, booking or message transport. No credentials or call
identifiers are required. All classifiers are explicitly injected; no
provider client or automatic retry is introduced.

When base evidence and baseline are grounded, safety is checked with no
indicated signal (not clinical clearance), and the only outstanding issue
is unlinked request-specific scope, a separate association classifier may
be invoked **once**. Ambiguous/uncertain or negative unresolved links,
baseline disagreement, upstream hold, incomplete patient history, unavailable
safety, or already scoped preferences do not trigger it. The current
experimental target is a positive unlinked preference and a compatible
pending request. Acceptance of an assistant offer is not upgraded.

The extra classifier receives a patient-only span catalog, current revision
anchors for independently validated requests/preferences, and eligible
preference and compatible request IDs. All original assistant speech is
excluded from this scope. It receives no expected labels, real identity,
routing data, or operational authority. It must propose one answer per
eligible preference or abstain. Each candidate includes:

- Current preference and current compatible request IDs and revisions.
- A contiguous literal patient bridge at or after both current anchors.
- At least two distinct patient turns among request, preference and bridge.
- A distinctive repeated literal topic witness, one within the request
  anchor and one within the bridge (Unicode NFC and lowercase comparison
  only; no fuzzy matching or translation). A competing request whose
  current anchor contains that same topic prevents a candidate.
- No overlapping competing current request/preference evidence; no foreign,
  stale, closed, invalid or incompatible target; no assistant span.

The original span decoder and folded events must both be valid. Missing
current witnesses, broad or ambiguous references, invalid range IDs,
repeated substrings within a turn and malformed responses fail closed.
The single additional invocation has a bounded deadline and response;
there are at most 16 request/preference anchors each and 8 eligible
preferences per review. Only structural statuses, local IDs/revisions
and fixed reason codes leave the sidecar. The transient topic and bridge
references and text are not returned or persisted.

This is **provisional semantic association**, not semantic proof. Literal
topic continuity is necessary for this experiment but not sufficient for
meaning: negation, co-reference, topic changes and intent still require
correct model interpretation. The strict checks may reject valid links.
Pronoun-only or paraphrased references, references dependent on assistant
delivery, and links with no repeated explicit topic stay unresolved in
this version. A request whose topic changes across revisions is not linked
using a superseded anchor. A candidate does not repair the original status,
supersede existing links, authorize contact or suppress urgent review.
The sidecar's candidate_only status concerns eligible proposals only,
not the whole conversation.

## Offline evaluation

```sh
node --test test/missed-call-eci-request-continuity.test.js
```

The tests supply simulated classifier responses: English reconstructed
development example (not the exact call or raw provider output), a Thai
example and Messenger parity, incomplete/safety/upstream skip gates,
uncertainty, already linked and ambiguous scopes, stale or foreign IDs,
wrong or closed targets, competing topic evidence, invalid spans, malformed
results, deadlines, and invocation isolation. They compare the frozen base
output unchanged and verify no transcript text in the returned result.
No paid calls or real data.

Run the existing ECI regression tests including the PGlite-backed booking
and voice-shadow database suites in the complete repository with its normal
dependencies. A scratch environment without PGlite cannot validate those
two database suites.

## Next evidence gate

Use a separately versioned synthetic-only live comparison runner with a
hard budget of four original model calls plus at most one conditional
association call per case. Freeze labels before any run. Include fresh
multilingual explicit repeated topics, true ambiguities, misleading common
topics, negation/corrections, same-turn controls and interrupted speech.
Measure false candidate associations and missed links separately from
original review accuracy, safety and provider availability. Do not claim
a live improvement from these mock tests.

Only if the sidecar demonstrates value should it be evaluated in a
fresh controlled genuine spoken call. Reuse the existing F11.2
interruption-withholding, identity, privacy, one-call/one-review
and restored-routing checks; do not reuse the consumed voice lab or
change the current four-request shadow budget in place. No runtime
integration or operational authorization is part of F11.4.
