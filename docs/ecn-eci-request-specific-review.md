# SMS5F.9 — Request-specific intelligence (development foundation)

The frozen F8.5/F8.6 suite reported 16/18 exact case matches. Batch 2
I86-005 preserved two unresolved requests, but the original contact fold
held (no contact preferences were validated). The original association
logic also treats multiple requests sharing a patient turn as ambiguous.
These are two distinct limitations. This change explores the latter and
does not claim to repair the former or raise the original benchmark score.

## Opt-in candidate projection

`eci/request-specific-review.js` wraps the existing integrated review
with the same four explicitly injected classifiers and bounded deadlines.
The two new opt-in prompt suffixes request short, distinctive quotes for
individual requests and preferences. The original prompts, schemas,
transport and frozen evaluator files are unchanged. No extra model scope,
provider client, retry, storage or production consumer is introduced.

The wrapper uses a stable normalized snapshot per call. The exact serialized
lifecycle and contact responses are first validated by their existing folds;
only grounded scopes contribute to the projection. Literal patient quotes
are mapped to transient character ranges; a repeated quote, missing range
or partial overlap is not used to exclude a competitor. Only patient evidence
on/after the latest revision is considered. A candidate requires a unique
compatible active request with a containment match and no competing uncertain
or overlapping candidate. Multiple plausible candidates remain ambiguous;
no match remains unlinked. This is structural evidence, not semantic proof.

Each request retains its local ID, revision, kind, state and tentative
contact preferences (each with its own ID, revision, mode and state).
Explicit negative and uncertain preferences remain observations, not a
global opt-out or permission. Answered/withdrawn requests remain in the
projection, but are not current contact targets. The existing compatibility
constraint still requires a follow_up for phone callbacks and a staff_help
for immediate staff contact; the ability to tie a follow_up to a specific
booking object is future work. AI-now and other unsupported modes are
retained as not_scoped. No arbitrary identity or channel inference.

The full original integrated review is included unchanged for each invocation,
including unresolved legacy links, safety signal, global callback conflict and
lifecycle/contact validation issues. The additional candidate-only status
may resolve a legacy same-turn association hold when the evidence supports it;
it never cancels a safety signal or any other issue. Unlinked negative
preferences can hold even when there is no current administrative request:
this is a diagnostic hold, not a staff notification. The result has no
booking/contact authority or staff routing effect.

Raw provider responses, exact quotes and character offsets remain transient
within the invocation; the projection returns only structural observations.
No cross-session memory or verified operational identity is introduced.
A failed upstream contact fold remains held; the projection cannot recover
unsupported preferences. Two requests with identical or overly broad evidence
may still remain indistinguishable.

## Offline regression

    node --test test/missed-call-eci-request-specific.test.js

Tests exercise same-turn distinction, ambiguity, repeated text, partial
overlap, disjoint and incompatible evidence, revision invalidation, channel
correction, contrasting preferences, withdrawn/answered requests, independent
safety, contact rejection, incomplete input, Messenger and concurrent reviews.
All provider responses are simulations, not real semantic accuracy evidence.
No patient data or paid model calls are used.

Next: create a separate bounded synthetic live harness against independently
pre-labelled new cases and a frozen comparison set; distinguish upstream
contact rejection from association failures. Preserve original scores and
do not connect the candidate projection to customer-facing channels until
semantic, operational and safety validation is complete.
