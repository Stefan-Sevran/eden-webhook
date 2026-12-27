# SMS5F.11.2 — Interruption-aware post-call shadow

Development-only, synthetic call transcripts, no patient data, no change to the live phone agent or clinic actions. The original F11 CLI remains the conservative default.

The first genuine F11 spoken call correlated and restored its routing, but F11 classified the full history as incomplete because at least one provider turn was flagged interrupted. It ran only urgency, not Terra. A successful provider call status or a natural-sounding conversation is not proof that every generated word was delivered.

## Experimental projection

- First use the original authenticated binding, provider transcript shape, size, order, count and role checks.
- With explicit operator confirmation of complete synthetic patient history and no flagged patient interruption, run the four existing classifiers on a provisional projection. A flagged agent turn is replaced in its entirety by a static withheld-speech marker. No audible prefix is guessed, no turns are dropped, all patient wording and indices remain intact.
- An operator partial attestation or a flagged patient turn still limits the review to urgency only. Withhold any flagged agent speech even there.
- On the projected input, the internal classifier complete flag permits tentative patient-intent observations only. Report completeHistory=false for an interrupted history, distinguish patientHistoryComplete from reviewInputComplete, and expose only counts and structured observations, not the original transcript or withheld text.
- Tell each classifier that the marker is not dialogue evidence. Independently reject any quote, span endpoint or event location pointing into a withheld turn. Do not normalize or repair these references into accepted evidence. Preserve the existing downstream guards. A bare acknowledgment of a withheld offer is not sufficient for consent or fulfillment.
- For any withheld turn, report a semantic hold and only provisional observations from the existing review, never verified completion. Force partial delivery coverage at the existing decision planner; safety recommendations take precedence. No routine operational/staff candidates, even if the classifier proposes confident request associations. This conservative first variant does not yet independently authorize decisions for otherwise unaffected requests.
- No flagged interruption is not proof of exact audio delivery. This milestone has no per-word playback/ASR verification or real-time memory improvement.

## Controlled test

Use a **fresh** prepared durable direct lab and backup, one authorized caller, fictional synthetic dialogue only. Complete the guided call, verify original Twilio restoration, stop the durable test server, and verify durable correlation. Review the transcript privately in ElevenLabs for complete patient history and absence of personal/real patient content.

```sh
node scripts/elevenlabs/direct-eci-interruption-shadow.cjs --plan "$EDEN_DIRECT_LAB" "$EDEN_DIRECT_BACKUP"

EDEN_DIRECT_ECI_INTERRUPTION_SHADOW_ENABLED=true \
node scripts/elevenlabs/direct-eci-interruption-shadow.cjs --live-synthetic "$EDEN_DIRECT_LAB" "$EDEN_DIRECT_BACKUP"
```

The plan is offline and consumes no requests. The live review keeps F11's explicit confirmation, two original-routing reads, exact conversation identity read, binding checks, private durable one-shot marker, ceilings of one or four model requests, and no automatic retry. The same marker is shared with F11, so neither runner can re-review a lab used by the other. Do not delete or bypass it. If partial or uncertain, choose the partial attestation. Neither path writes to the provider or executes clinic actions.

For the first comparison use an explicit fictional callback request and a separate written reply request, interrupted assistant speech and a clean closing, with expected patient requests recorded before the test. Verify the provider flags, not just ellipses. A model regression still needs separate previously unseen evaluations. Mock tests prove control and transport behavior, not live model accuracy or the audible contents of the call.
