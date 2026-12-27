# SMS5F.11 — Controlled post-call AI Phone shadow integration

F10.5 first-run evidence supplied by the operator: 8/8 new synthetic development conversations, 16/16 decision variants, 43 resolved span references, no reported missed urgency, unexpected staff candidates or unsafe authorization, 29 model API requests. These are small, newly authored development tests, not a representative or independently annotated clinical holdout.

## Design

F11 connects a genuinely spoken, **fictional internal test call** to the existing ECI intelligence after the call, not inside the live ElevenLabs media path. The existing durable server and guided Twilio routing/restore remain unmodified. This runner has no HTTP listener, call control, booking, reply, SMS, staff-alert, production database connection or writeback path. It does not change live voice responses, prompts, conversational memory, clinic settings, F10.4 validators, F10.5 fixtures, or other channels.

1. Open only an existing prepared PGlite lab using its private directory and exclusive process lock. Select the exact scoped, verified direct binding (registered root, matching authenticated observation, no sticky contradiction, canonical lifecycle with no AI child leg). Accept no user-supplied conversation ID, tenant or remote database URL.
2. Match the private routing backup to the prepared scope and original Studio baseline. For paid review, verify the exact Twilio number configuration against that backup before and again after transcript retrieval. No routing is mutated. Require the server to have stopped and the operator to confirm restoration.
3. Explicit interactive operator approval is required before the runner retrieves the exact bound ElevenLabs conversation using the existing read-only GET client. Require provider status 'done' and identical root, stream, conversation, agent, caller and called number. Recheck the durable binding before sending and after evaluating. The endpoint is documented at https://elevenlabs.io/docs/api-reference/conversations/get/ . No summary, audio download, tool results, or provider analysis is used.
4. Preserve every supported spoken user/agent message in order, including consecutive same-role turns. Reject malformed/missing/oversized text, unexpected roles, tool-bearing or contextual turns, reported message-count mismatch and nonmonotonic supplied turn times. Provider 'done' describes processing status, not completeness. Only the operator's explicit confirmation of a complete synthetic transcript enables the complete-history branch; an explicit interruption flag forces partial history even with that confirmation. Partial history runs only the independent urgency scope. No signal found is not medical clearance.
5. Use the frozen urgency (gpt-4o-mini), baseline intent (Terra), span lifecycle (Terra) and span contact (Terra) review path. The new transport binds scope/schema/catalog to the normalized, immutable, authorized spoken test snapshot, with no fallback to arbitrary conversation input. At most four model requests, one per scope, no automatic retry. A provider failure halts remaining calls. An exclusive durable marker in the existing private locked lab is written/fsynced before first model request; no removal on failure. It contains only version and claimed state. No transcript or model result is persisted by this runner. A failed/uncertain claimed review requires investigation; do not delete the marker or prepare another lab as an implicit retry.
6. Run the frozen decision planner under three **illustrative synthetic** clinic policy modes (answer-only, staff-confirmed, auto-booking), self-rescheduling off, empty trusted context. No knowledge or booking details are declared verified. Candidates and human-review requirements are recommendations for the operator, not actions. Output contains only bounded structural review/decision data, scope metadata and provider usage; no transcript, quotes, phone number, key, provider ID or raw body. No accuracy score is claimed; compare the audio, transcript and intended actions manually against predeclared test requirements.

## Test and operation

```sh
node --test test/missed-call-eci-voice-shadow.test.js test/missed-call-eci-voice-shadow-db.test.js
```

Mocked regression tests do not contact provider endpoints. The second suite requires the repository's installed PGlite dependency and tests the real private lab, reopen, binding availability and sticky contradiction.

Before any actual call: review the isolated agent's dashboard (no tools or outbound/booking actions, dedicated HMAC transcript webhook, no real clinic data), use the previously approved guided direct-lab procedure and the authorized operator caller only. Review the spoken transcript in ElevenLabs yourself; confirm no real patient, identity, personal number, or other personal/sensitive information was spoken. Provider API response metadata stays local; only the actual spoken text and locally generated turn/word identifiers are transmitted for semantic analysis. Use fictional administrative requests. OpenAI store:false is supplied but does not by itself establish zero provider retention. Do not use this path for real patient transcripts.

After the one call, hang up, verify original routing restored, ensure signed post-call correlation is verified, then stop the durable observer normally. Keep those exact lab and backup names. The existing report must show correlationVerified/sharedLifecycleVerified true and smsDecision skip or other non-send.

Offline after the server is stopped:

```sh
node scripts/elevenlabs/direct-eci-shadow.cjs --plan "$EDEN_DIRECT_LAB" "$EDEN_DIRECT_BACKUP"
```

This plan performs no provider requests, does not consume the review marker and cannot verify the current remote route. It is not approval to place another call.

Only after explicit approval for one paid review, in the original scoped terminal, ensure the dedicated read-capable ElevenLabs API key, Twilio credentials and evaluation OpenAI key are loaded privately, and then:

```sh
EDEN_DIRECT_ECI_SHADOW_ENABLED=true node scripts/elevenlabs/direct-eci-shadow.cjs --live-synthetic "$EDEN_DIRECT_LAB" "$EDEN_DIRECT_BACKUP"
```

Type the requested confirmation only after verifying the test transcript: REVIEW COMPLETE SYNTHETIC or REVIEW PARTIAL SYNTHETIC. Anything else cancels. At most two read-only Twilio GETs, one ElevenLabs conversation GET and four OpenAI classification requests. After the one-shot marker is created, no repeat review of that lab is authorized. A refused or held result is not proof of correct semantics. Do not retry uncertain requests. If the returned transcript has unsupported turns or the runtime does not support one of the private-storage safeguards, it holds without a paid model call. Investigate rather than weakening the safeguards.

## Proposed first separately approved live evaluation

Speak two fictional administrative requests with different contact modes in the same turn, e.g. "Please call me tomorrow about the test invoice and text me later about the test receipt." Then end naturally after a short exchange; do not provide an actual number, name or clinic fact. Predeclared expected behavior if the recorded transcript preserves those requests and no later changes: two pending follow-up requests, a telephone callback for the invoice and SMS reply for the receipt, distinct current-revision candidate links, no clinical urgency signal, only candidate decisions and zero execution authorization. If the agent/caller dialogue changes the requests, compare to the actual complete transcript and record the difference separately; never assert success based only on the planned sentence. Listening and reviewing transcription separately distinguishes speech-recognition from ECI interpretation. A later phase will assess conversational response generation, latency, session memory, independent acceptance and operational integration; F11 does not yet provide those.
