# SMS5F.8.3 — Patient intent lifecycle (development only)

V6 currently answers six aggregate questions about an entire conversation.
That interface cannot represent a fulfilled information request alongside an
unfulfilled booking, or distinguish a booking preference correction from
a second booking. This candidate tracks distinct requests through chronological
events. It is an explicitly injected, bounded semantic extractor plus a
deterministic event validator/reducer, not a new production integration.

Kinds: information, booking, reschedule, cancellation, immediate staff help,
later follow-up (contact modality unspecified), and other. Clinical safety is
a separate dimension, not an administrative request inferred from symptoms.

| Lifecycle state | Interpretation |
|---|---|
| pending | Patient request exists; work is not yet fulfilled |
| awaiting_confirmation | Operational request awaiting a decision or action |
| awaiting_verification | Dialogue claims completion; authoritative verification is still required |
| answered | Information request has a grounded answer proposal |
| withdrawn | Explicit withdrawal proposal for that request |
| uncertain | Request state cannot be determined |

Corrections and explicit reopenings update a revision; earlier assistant
context cannot support a subsequent answer or reported completion of a corrected
request. Independent requests remain separate even if they originate in the
same patient turn. No duplicate request IDs, kind changes or silent transition
from a terminal state back to an active one are accepted. An explicit reopening
of an answered or withdrawn request is allowed. A declined option should not
be extracted as withdrawal of the request. Requests for unknown types remain
conservatively pending/uncertain or withdrawn; fulfillment of other kinds is
not established by this candidate.

The injected classifier proposes chronological events and exact original
patient/assistant evidence. The reducer validates structure, turn chronology,
role, revision bounds and state transitions; it does **not** prove that the
model's semantic judgment is correct, that every request was identified, or
that a quote actually supports its assigned meaning. No transcript excerpts
are returned. A structurally grounded result is not an authoritative booking,
cancellation, consent, identity, safety clearance, staff notification, or
permission to contact anyone. Unreviewable, malformed, oversized, incomplete
or unavailable inputs hold without exposing partial request observations.
Trusted incomplete input skips the classifier.

The module supports the existing V6 voice and Messenger context shapes; web
chat, extra staff/system roles, and live provider transport are not yet wired.
No V6 prompt, schema, evaluation fixture, safety review or existing runtime
caller changes. The new extractor would use one bounded request per complete
review once explicitly connected to a model; no live requests are performed
here. The next contact-preference layer must distinguish a phone callback from
unspecified follow-up before any notification policy is considered.

Example: a patient requests Monday, corrects to Tuesday, and separately asks
the price. The booking stays awaiting confirmation at revision 2, while the
price inquiry can be answered. There is no second booking and no automatic
staff escalation implied by these observations.

Offline regression:
```sh
node --test test/missed-call-eci-intent-lifecycle.test.js
```

Future evaluation: independent multilingual unseen transcripts, multiple
requests and corrections, pending/withdrawn/verified-action distinctions,
false and missed requests, grounding failures and uncertainty. Keep frozen
F7 labels and score unchanged. Clinical escalation remains an independent
review policy. Any booking or communication must still pass authoritative
backend, clinic-mode and consent gates; do not automatically map every
pending request or review flag to a notification.
