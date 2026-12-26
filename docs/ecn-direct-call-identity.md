# SMS5E.6 — durable direct-call correlation foundation

The isolated December 26 direct registration test observed an authenticated
Twilio root Call SID and an independently authenticated ElevenLabs post-call
payload with the exact same Call SID, plus an agent, stream and conversation
identity. The operator heard the lab greeting, and the guided test restored
the original Twilio route. The historical log is operator-provided evidence;
it is not independently reverified here. No transcript, real identifiers or
credentials are part of this change.

Unlike the PSTN-forwarded route, direct media streaming has **no separate
AI dial leg**. Do not make the root SID pretend to be a child SID.

## Isolated foundation

- `sql/clinic-missed-call-direct-identity.sql` is a draft additive schema, not
  an applied migration. It is intentionally separate from the PSTN lifecycle.
- `createDirectIdentityStore` is disabled by default. Before enabling it, a
  trusted backend must authenticate the Twilio request and separately verify
  the ElevenLabs signature, resolve the tenant/location/provider account from
  trusted routing configuration, and check the permitted caller.
- Claim a root atomically **before** attempting registration. Only the first
  claim is returned. A claimed, rejected, unknown or registered root is never
  authorized to register again. A crash or uncertain DB write is a hold,
  not a retry; completion can only use the original scoped claim ID.
- Store only identifiers, state and timestamps, never TwiML, transcripts,
  audio, provider keys or full payloads. Caller numbers are personal data;
  access is restricted to the server role. Retention/cleanup must be decided
  before any production use.
- The signed post-call observation must have a registered root and the
  matching tenant, location, Twilio account, caller, destination and agent.
  Unique stream and conversation IDs bind atomically. Exact replays are
  harmless. Contradictions are sticky; collisions invalidate the claimant
  and any affected prior binding in the same tenant/location/provider scope.
  Another tenant's row is neither modified nor disclosed.
- A short transaction advisory lock serializes binding across the new store.
  It performs no network calls; review contention and other writers before
  production. The tests exercise PGlite, not distributed provider traffic.

## Not yet wired

This step does not modify the lab server, guided routing controller, existing
PSTN lifecycle, production webhooks, SMS decision reader, queues, or any
deployed database. The adapter is not itself a signature verifier or transport.
Cross-mode root/conversation uniqueness and trusted lifecycle association
must be enforced before combining the direct and PSTN paths. Persisted
identity correlation alone does not establish an answered human call,
booking status, missed-call eligibility, consent or successful two-way dialogue.

The guided test's `correlationVerified:false` is deliberate: it has no
independent durable evidence reader. It must not be flipped based on
historical console logs. The next milestone should wire an authenticated
direct-event path to the store and verify the binding, then join explicitly
to the shared evidence reader while preserving all fail-closed SMS gates.
