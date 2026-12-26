# SMS5E.4c — read-only preparation and rollback comparison

Run on the Mac from the repository root, before changing either provider.
The preflight makes only GET requests to the fixed Twilio and ElevenLabs API
origins; no calls, messages, webhook changes or registration requests.

Required environment:
- TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN for the approved test number's account
- EDEN_DIRECT_INGRESS: exact E.164 internal test number
- EDEN_DIRECT_AGENT_ID: exact internal ElevenLabs agent
- ELEVENLABS_API_KEY: agent read permission
- TWILIO_TEST_NUMBER_SID: optional exact PN SID; otherwise discover by exact
  number under the specified account, then re-fetch that specific PN resource

```sh
node scripts/elevenlabs/direct-preflight.cjs prepare
node scripts/elevenlabs/direct-preflight.cjs verify DIRECT_BACKUP_FILENAME
```

Prepare confirms the exact account/number/PN scope and saves selected voice
routing settings (including the original primary, fallback and status callback
URLs and methods, application/trunk, receive mode and caller ID lookup) to a
unique owner-only file in ~/.eden-direct-test-backups. It also saves a fresh
agent GET snapshot using the existing private agent snapshot toolkit. Both
files are confidential; do not upload or share them. These are captured
configuration records, not automatically restorable provider PATCH/POST
payloads. No restoration write command exists in this module.

The technical gate expects the internal number's previously restored Studio
routing: all three URLs point to the same account-scoped Studio Flow, all
methods POST, neither an application nor a trunk overrides it, and voice
reception/capability enabled with caller-ID lookup disabled. A different
configuration is held for review, even if it might be valid elsewhere.
No specific production or test phone numbers/accounts are embedded in source.

The gateway also requires the agent's ASR input and TTS output to be
ulaw_8000. An incompatible or unknown format is a hold, not an automatic edit.
Agent-level webhook override presence and transcription event configuration
are reported without revealing webhook IDs. Inherited settings, effective
webhook assignment, agent publishing state and registration permission still
need manual verification. The technical gate is never live-test approval.

Verify fetches the original PN and agent again (with the same configured
scope) and compares the captured routing fields and selected agent configuration
sections, not version IDs or volatile metadata. It prints only changed field
names or section names. Run once before activation to prove the backup can be
read and matches current configuration; after rollback use the same backup to
check restoration. It cannot prove an inherited workspace webhook or external
resource was restored. Verify in the relevant provider dashboards.

Before any live test: confirm the number and agent remain internal only,
review effective webhook and audio format, ensure key permits registration,
prepare an independently reviewed rollback action and verify the dedicated
tunnel/authentication. Explicitly authorize one call; do not restart the
one-call test server after an uncertain registration. Always restore and
verify both providers before stopping the test infrastructure.

Offline:
```sh
node --test test/missed-call-elevenlabs-preflight.test.js
```
