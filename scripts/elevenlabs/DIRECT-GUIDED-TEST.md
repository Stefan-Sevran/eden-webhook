# SMS5E.4d — guided temporary routing

Only for an explicitly approved internal test number and the unattached Eden
Voice Lab agent. No SMS, database writes, patient calls, production deploys or
ElevenLabs configuration writes are performed.

Use a freshly captured direct preflight backup after publishing the lab's
dedicated HMAC post-call webhook. Transcript event only; exclude transcript
content in the provider UI. Ensure no phone/WhatsApp number is attached to the
agent. Confirm the correct webhook target in the dashboard; the local API
snapshot proves an override ID is present, not that a particular URL is active.
Review that the API key loaded in the already running one-call server can
register calls; the read-only preflight does not prove write/registration
permission. See the direct test server instructions for environment variables.

In the same terminal environment as the running server:

```sh
node scripts/elevenlabs/direct-guided-test.cjs plan DIRECT_BACKUP_FILENAME
```

Plan checks the exact backup scope, Studio baseline, agent configuration,
unattached lab agent, voice capability, audio compatibility, transcript-only
webhook override, caller identity format, HTTPS quick tunnel health and both
unsigned 403s. It cannot prove the tunnel receives genuine signed events.
Plan never modifies Twilio or registers a call.

After explicit live-test approval, start the interactive command:

```sh
node scripts/elevenlabs/direct-guided-test.cjs run DIRECT_BACKUP_FILENAME
```

Type the exact prompted activation phrase only when ready for one call, and
only dial when temporary routing is verified. Hang up and press ENTER. The
script attempts restoration on Enter, timeout (120 seconds from verified
activation), handled errors and handled signals. It uses a private exclusive
attempt marker to prevent reactivation with the same backup. The caller
should not try a second call or restart the one-call server on uncertainty.

The only three Twilio fields modified are VoiceUrl, VoiceFallbackUrl and
StatusCallback. The latter two are temporarily unset to avoid invocation
of the legacy Studio flow during the experiment; this makes the isolated
number unavailable on a failed primary route until rollback. The original
methods, application/trunk, caller ID lookup, receive mode and SMS settings
are not modified. Independent GET readback is required before dialing and
after restoring. Stop on unexpected configuration drift: the script will not
overwrite an unrelated change, even during restoration.

If the process crashes, the laptop sleeps, credentials expire, the network
fails, a provider update is ambiguous or readback fails, automatic restoration
cannot be guaranteed. Keep the original baseline and tunnel origin accessible.
Do not close the tunnel or test server until routing is verified and the
signed post-call observation has arrived or timed out. Emergency recovery:

```sh
node scripts/elevenlabs/direct-guided-test.cjs restore DIRECT_BACKUP_FILENAME
```

This checks the number and only restores a matching/partially applied known
test route. It requires Twilio credentials and the same scoped environment
(including the original tunnel origin), but not a reachable tunnel or
ElevenLabs GET. If there is unexpected drift or REST access fails, restore
the original configuration manually in Twilio using the private backup.
Never perform other console configuration changes during the experiment:
Twilio's read and update are separate requests, not an atomic compare-and-swap.

After restoration, inspect the one-call server's sanitized registration and
post-call log. A routing restoration pass does not prove call correlation.
Remove/disable the temporary lab-only webhook before shutting down the
tunnel; do not alter the original agent or workspace default. Verify original
Twilio routing and lab state as appropriate.

Official Twilio reference:
https://www.twilio.com/docs/phone-numbers/api/incomingphonenumber-resource
