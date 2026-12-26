# SMS5E.7 — integrate direct call identity with shared evidence

Development-only follow-up to SMS5E.6. Direct media registration preserves
the root Call SID; a forwarded PSTN call still has a separate child leg.

## Database integration

Apply the draft `sql/clinic-missed-call-direct-lifecycle.sql` after
`clinic-missed-call-lifecycle.sql`, `clinic-missed-call-direct-identity.sql`,
`clinic-missed-call-booking-links.sql` and `clinic-eci-voice-evidence.sql`.
The normal facts, SMS settings and contact permission/suppression schemas
are also needed for the composed evaluator. If base schemas are rerun,
run this integration last to restore its direct-aware booking/ECI functions.
This is a repository SQL draft, not an applied production migration.

- A direct registration claim now reserves one canonical lifecycle row in
  the same transaction. The linked `direct_identity_id` is the explicit mode
  discriminator; a direct row has no child SID and uses the ingress number
  as its AI destination. Existing PSTN rows have a null direct link.
- The same root and conversation constraints cover both modes, preventing
  dual lifecycle ownership. A short transaction advisory lock coordinates
  direct root versus PSTN child conflicts. Direct observation binds the
  canonical conversation atomically. Existing direct rows are backfilled
  without overwriting existing PSTN ownership; any collision aborts the
  integration transaction.
- The invoker-security verified-direct view exposes a binding only while
  tenant, location, Twilio account, caller, ingress, agent, root, conversation
  and stream agree with the registered, unconflicted direct record.
  There is no browser-role access. The original evidence tables remain
  service-only. Booking and ECI evidence APIs accept a verified direct
  binding or the existing PSTN child binding.
- The shared reader's `directIdentityEnabled` option defaults to false.
  The opt-in reader uses the verified view and rechecks after asynchronous
  evidence retrieval. It uses the existing permission/suppression and
  appointment/semantic adapters. Direct sources query the binding again
  using the scoped identity; no new transcript or caller data is persisted.
- A direct identity is **not** evidence of a missed or answered call, terminal
  root state, completed fallback, consent or a completed appointment.
  Direct call-status facts remain unknown even if legacy PSTN facts exist.
  The unified evaluator can read direct semantic or booking evidence, but
  direct-call SMS cannot be authorized in this phase.

## Operational gate

No change to the production webhook entrypoint, Twilio/ElevenLabs routing,
delivery queue or SMS transport. No provider requests or patient calls are
made by these changes. Direct registration and webhook authentication must
still be explicitly wired to the durable path and verified in staging.
The opt-in reader is not itself a signature verifier. Do not pass untrusted
payload clinic identifiers to these backend adapters.

The PGlite tests validate persistence, unique claims, scoped reads,
schema rerun, cross-mode conflicts, service-role grants and rechecking
identity during evaluation. They do not replace real multi-session Postgres
contention tests or a staged provider integration test. Review the coarse
advisory lock, lifecycle migration and privacy retention before deployment.
