# SMS5E.8 — authenticated durable direct-call lab

The separate durable CLI uses the existing signed HTTP boundary and ElevenLabs registration transport, plus the SMS5E.6 direct identity store and SMS5E.7 canonical lifecycle view. It does **not** change index.js, production routing, production database, existing voice services, or enable any SMS/booking/worker path.

## Safety boundary

- Only an explicitly prepared, private, embedded PostgreSQL (PGlite) database on the local machine is supported by the CLI. It contains a synthetic test clinic/location; no production connection or patient database is used.
- The configured Twilio account, exclusive test ingress, test caller, isolated ElevenLabs agent and exact public origin must match the prepared scope. Incoming signed events cannot supply tenant IDs.
- One distinct root per prepared database, including across server restarts. A database claim must succeed **before** the provider registration request. Only a confirmed registered state permits validated stream TwiML. No automatic registration retry, even after an uncertain API result or database write.
- Valid signed post-call metadata can establish the root/stream/conversation relationship only against a confirmed registration. Conflicts invalidate trust. Post-call database failures return HTTP 503. Wrong scope or missing evidence cannot establish a match.
- The caller/ingress numbers and provider identifiers are retained in private local data. Transcript, audio, provider credentials and returned stream-session TwiML are not written to the identity store. Console events are reduced metadata only. The report contains no phone numbers, credentials or identifiers.
- Local storage is under ~/.eden-voice-lab/ with private permissions. A process lock excludes simultaneous openers. Stop normally (Ctrl-C or SIGTERM) to close the DB; an unexpected exit leaves the lock in place. Do not delete the lock or prepare a new database as an implicit retry of an uncertain test. Investigate first.
- No post-call transcript or audio is needed for identity correlation. Use only synthetic internal calls. Keep the dedicated agent's HMAC webhook separate from production.

## Offline tests

```sh
node --test test/missed-call-elevenlabs-durable-server.test.js
```

The tests sign real HTTP requests using the installed Twilio SDK and ElevenLabs HMAC format, mock the provider registration transport, exercise local database persistence and restart the observer. They do not contact either provider or create billable calls.

## Commands for a separately approved live lab session

Do not activate Twilio routing or place a call merely because the offline regression passes. A fresh guided preflight and verified rollback are still required. Keep the dedicated webhook, exact named tunnel and isolated test number; never use a live clinic number. Set existing scoped shell variables without exposing credentials or storing them in Git:

- TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN
- EDEN_DIRECT_AGENT_ID, EDEN_DIRECT_INGRESS, EDEN_DIRECT_CALLER
- EDEN_DIRECT_PUBLIC_URL (approved named lab origin or dedicated quick tunnel)
- ELEVENLABS_API_KEY, EDEN_DIRECT_WEBHOOK_SECRET

1. Prepare a single lab run. Save the returned lab name, not a path.

   ```sh
   node scripts/elevenlabs/direct-durable-test-server.cjs prepare
   ```

2. When the prior observer is stopped and a separate live test has been approved, serve that same lab on the loopback port for the configured tunnel. Replace LAB_NAME with the returned value.

   ```sh
   EDEN_DIRECT_TEST_ENABLED=true EDEN_DIRECT_DURABLE_LAB_ENABLED=true PORT=8789 \
     node scripts/elevenlabs/direct-durable-test-server.cjs serve LAB_NAME
   ```

   Health remains /health; webhook endpoints remain /direct-test-inbound and /direct-test-post-call. The legacy guided test still handles temporary routing and verified rollback, and does not itself certify correlation.

3. Once original routing is verified restored and the signed post-call event has arrived, stop the server cleanly. Read the same local database using the same scope:

   ```sh
   node scripts/elevenlabs/direct-durable-test-server.cjs report LAB_NAME
   ```

   A successful isolated report requires one registered attempt, no identity conflict, correlationVerified and sharedLifecycleVerified both true, no AI child leg, and a non-send SMS preview. There is deliberately no appointment, conversation-outcome, contact-permission or SMS-enabling evidence in the synthetic tenant. Report mode is read-only with respect to identity/decision records, and does not start an HTTP listener.

A missing/held result is not a successful correlation. Keep the lab and investigate; do not re-register the root. Genuine durable live verification and production rollout are separate milestones.
