# SMS5F.1 — channel-neutral conversational outcome interpretation

Development-only foundation for connecting AI Messenger and AI Phone to
Eden Common Intelligence (ECI). No production Messenger edit, deployment,
live model request, API credentials, transcript ingestion, or provider
configuration change in this step.

## What is shared

The existing Messenger implementation in clinic-messenger.js already
contains useful conversational principles: answer the actual question;
interpret short responses against the actual preceding question; honor
corrections and code-switching; distinguish a rejected time from a rejected
visit; avoid inventing clinic facts, availability or confirmed bookings;
ask/hold on uncertainty; and screen urgent clinical concerns separately
from ordinary scheduling intent. Its model-assisted classifiers use
constrained structured results and validate evidence against the input.

`eci/conversation-outcome-interpreter.js` carries these principles into a
single post-conversation semantic interface. It builds on the existing
`eci/semantic-outcome.js` validator, not a second recovery policy. This
does not copy Messenger's language-specific regular expressions or use them
to establish consent. Messenger still uses its current production workflow;
moving its runtime to the shared interface requires a separately tested
migration. Website chat can later normalize its own turns to the same
contract.

## Input (server-only)

- Messenger: `{channel:"messenger", complete:true, exchanges:[{message,reply}]}`
- Voice: `{channel:"voice", complete:true, turns:[{role:"user"|"agent",message}]}`

These are adapter input shapes, not trusted provider webhook formats. The
voice adapter must independently authenticate the provider and establish
the exact tenant, caller, conversation and lifecycle binding before use.
The Messenger adapter must independently resolve its tenant/thread. The
existing bounded recent Messenger history is not proof of a complete
conversation. Use `complete:false` for a known incomplete exchange; never
invent missing turns or mark truncated history complete. A final unanswered
Messenger message is represented by reply:null. Unknown formats, absent
patient turns and over-budget text hold without calling a classifier.
The normalized model input is identical for equivalent exchanges in either
channel. Extra input metadata is not copied to the model request.

## Model boundary and result

Call `createConversationOutcomeInterpreter({classify})`, explicitly
injecting a classifier. The classifier receives *only* the shared system
instructions, response schema, normalized ordered conversation data and
an abort signal; no identifiers or provider credentials are passed in
that request. Raw conversation text itself can contain private data. Use
synthetic examples in development. Before sending actual patient text
to any model, separately approve authorized processing, privacy and
retention, data minimization and the appropriate service configuration.
There is no default model, remote API call, retry or automatic external
action. The model call is bounded by a timeout.

The model returns six claims with boolean/null values and literal short
evidence quotes linked to numbered turns:

- reviewed
- resolved
- urgent
- outstandingIntent
- declined
- callbackRequested

Exact fields, types, existing turn IDs, literal evidence quotes and patient
anchors for positive claims are checked in memory. A false claim can use
empty evidence when the complete reviewed conversation supports absence;
any supplied quote must match exactly. A false claim cannot turn incomplete
or unreviewed context into a validated result. Null denotes uncertainty and
requires empty evidence. An opt-in synthetic diagnostics callback exposes
only the six proposed scalar values or fixed invalid/missing markers and
per-claim evidence codes; it never returns the actual quotes.
Contradictions are checked against the existing ECI validator. An incomplete
or invalid review produces only a hold, with a valid positive urgent flag
preserved for review. The returned outcome contains only fixed fields,
version, safe issue codes and turn numbers, never the transcript or quotes.
A validated result is *structurally grounded*, not proof of semantic
correctness; exact quotes can still be misinterpreted. No result
establishes authoritative booking, permission, call termination, consent,
or authority to act. The existing decision machinery must independently
verify those facts. Do not persist a model output as verified provider or
appointment evidence.

## Regression / next gates

```sh
node --test test/missed-call-eci-conversation-interpreter.test.js
```

Synthetic English, Thai, Tagalog, Cebuano and code-switched fixtures use a
mocked classifier to verify the shared boundary and fail-closed behavior.
They are not a live multilingual model benchmark, a clinical safety
validation, or a measure of 99% accuracy.

Next: a bounded model adapter and synthetic blind evaluation runner
(including corrections, unresolved requests, interruptions, refusal,
pending/confirmed booking distinction, multilingual ambiguity and urgency).
Then connect only verified direct-call conversations to this interpreter
and persistent ECI evidence under explicit staging opt-in. Preserve the
no-SMS default and all independent booking/contact/terminal-state gates.
Live conversational response/booking tools for AI Phone and the Messenger
migration are subsequent steps, not delivered by this post-call contract.
