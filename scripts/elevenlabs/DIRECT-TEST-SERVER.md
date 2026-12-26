# SMS5E.4b — isolated signed direct-registration server

This test server is not part of the production runtime. Starting it requires
explicit opt-in, a dedicated HTTPS tunnel origin and a single approved test
caller, ingress number, account and agent. It listens on 127.0.0.1 only (default
port 8789). It cannot send SMS, write the production database, or modify Twilio
or ElevenLabs configuration.

Endpoints (no queries or alternate paths):
- GET /health: static readiness only; no keys, IDs or configuration.
- POST /direct-test-inbound: Twilio's SDK verifies the full parsed form and
  configured public HTTPS URL. Duplicate/invalid form fields are refused before
  verification. Wrong account/destination are denied. A valid signature with
  an out-of-scope caller is terminated without registering. Valid scoped
  inbound calls use the direct registration adapter; ambiguous/invalid results
  receive fixed safe termination TwiML. No second distinct root call is
  registered in the process; duplicate deliveries share the earlier outcome.
- POST /direct-test-post-call: validates the ElevenLabs HMAC over the original
  bytes with the existing timestamp check. Only scoped post-call events are
  compared against the registration's original root SID. Other callers and
  agents are ignored. Sanitized matched/held observations include only
  diagnostic flags and scoped identifiers (never transcript, phone numbers,
  secrets or raw TwiML). A matched observation is not production evidence.

Configuration for a later approved, supervised live test (do not activate
temporary routing yet):
- EDEN_DIRECT_TEST_ENABLED=true (literal string; otherwise startup refuses)
- EDEN_DIRECT_PUBLIC_URL: HTTPS origin of the dedicated tunnel, no path/query
- TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN: matching test account
- EDEN_DIRECT_AGENT_ID: approved internal agent
- EDEN_DIRECT_CALLER and EDEN_DIRECT_INGRESS: distinct E.164 test numbers
- ELEVENLABS_API_KEY: key with the required registration permission
- EDEN_DIRECT_WEBHOOK_SECRET: separate HMAC signing secret
- PORT: optional nonprivileged loopback port (default 8789)

Never paste keys or raw responses into chat or Git. Use the one-call test process
only. Stopping/restarting loses the in-memory attempt history; do not restart
or reactivate in response to an uncertain registration. Do not expose this
server to patient calls or route a production number through it. Before
activation, independently verify the original routing backup and restoration
script, confirm agent audio settings and webhook configuration, and review
fallback and rollback. Use only a deliberately approved internal call.

Offline test:
```sh
node --check scripts/elevenlabs/direct-test-server.cjs
node --test test/missed-call-elevenlabs-direct-server.test.js
```

The boundary tests use an injected reference validator and mocked provider
transport; a separate test exercises the actual installed Twilio SDK. That SDK
test must run (not skip) before live activation. No live API calls are made by
the tests.

Official security references:
- https://www.twilio.com/docs/usage/webhooks/webhooks-security
- https://elevenlabs.io/docs/eleven-api/resources/webhooks
