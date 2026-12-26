# SMS5E.4 — direct registration adapter (offline)

This module is intentionally **not wired into index.js or voice-ingress.js**.
It is a development-only component, not an enabled route. No production voice,
lifecycle or SMS behavior has changed.

ElevenLabs documents POST /v1/convai/twilio/register-call with agent_id,
from_number, to_number, direction and optional conversation initiation data.
The response is TwiML for connecting the call to a WebSocket. The CallSid is
not a documented request parameter; don't inject a guessed field or treat a
custom variable as verified provider evidence.

The isolated adapter:
- Defaults disabled, with an explicit single-account, single-ingress,
  single-caller, single-agent scope when enabled. Only invoke
  registerAuthenticatedInbound after validating the actual Twilio webhook
  signature with the exact public URL and form data. It is not itself an HTTP
  endpoint or signature validator.
- Uses the fixed ElevenLabs API endpoint, bounded timeout and response size,
  and refuses HTTP redirects. The body uses only documented fields.
- Accepts a JSON string or XML/text containing a deliberately narrow
  Response/Connect/Stream TwiML shape and approved ElevenLabs secure WebSocket
  host. Unrecognized shapes/attributes/escapes are held rather than returned
  to Twilio. This is a conservative provisional grammar, not a claim about the
  precise live provider response. Tokens in TwiML must not be printed/stored.
- Registers each root CallSid at most once in this local process, including
  concurrent duplicate delivery. Replays return the original outcome. Timeout,
  malformed and ambiguous responses stay unknown; no automatic retry.
  The cache is bounded, not persistent and not suitable for production.
- Compares only independently authenticated post-call metadata using Eden's
  existing exact identity extractor. Matching requires the registered root SID,
  agent, caller and destination, plus valid stream/conversation IDs. Conflicting
  bindings are held. A matched_observation is a diagnostic only, not trusted
  evidence for production booking, missed-call or SMS actions.

## Live test prerequisites (separate phase)

1. Confirm the test agent's TTS output and input audio are mu-law 8000 Hz.
2. Confirm the test-only key actually permits registration. A read-only agent
   inspection key is not proof of this permission. Keep credentials private.
3. Establish a signed, isolated Twilio ingress and signed ElevenLabs post-call
   observation handler before attaching the test number. Scope to the approved
   test caller and restore the original routing and webhook after the test.
4. Before live activation, review rollback, timeout/fallback, privacy and key
   scope; then explicitly authorize a single test call. Compare the actual root
   CallSid with ElevenLabs' authenticated metadata. Never guess using phone
   numbers or time proximity.
5. The register-call route does not provide native ElevenLabs call transfers;
   preserve existing routing until alternatives and deployment safeguards are
   tested. No production routing or workflow changes are part of this commit.

No live calls or provider POSTs are required to run the offline tests:

```sh
node --check missed-call-elevenlabs-register.js
node --test test/missed-call-elevenlabs-register.test.js
```

Official references:
- https://elevenlabs.io/docs/api-reference/integrations/twilio/register-call
- https://elevenlabs.io/docs/eleven-agents/phone-numbers/twilio-integration/register-call
- https://www.twilio.com/docs/voice/twiml/stream
