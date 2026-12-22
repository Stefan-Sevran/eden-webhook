# ECN Evaluation Runner v0.1

Internal engineering tool, not a clinic workspace feature. Launch from the repository root:

    node scripts/ecn-evaluation-runner.cjs /tmp/ecn-development-evidence.json
    node --test test/ecn-evaluation-runner.test.js

Omit the output argument to write JSON to stdout. The specified file must not already exist.

The runner invokes the existing Messenger handler with a fixed test clock (12 January 2027, 10 AM Manila), fresh synthetic identities and an in-memory ledger, scripted model replies and simulated Meta responses. It never contacts external services. Staff approval, calendar reservation and send acceptance are test doubles: this verifies evidence wiring, not actual database constraints, actual Meta delivery, live-model quality or clinical safety. Self-rescheduling, conditional dialogue and external scenario import are deferred.

JSON includes all attempted runs, fixture configuration and code fingerprint, inbound attempts and message IDs, simulated delivered transcript, separate send attempts, confirmation status, calendar and staff snapshots/change history, fault conditions and warnings/errors. It deliberately omits quality verdicts; execution status describes harness completion only. Local tests validate the evidence plumbing separately. Avoid interpreting them as a 99% score.

Keep evidence exports local, not committed. Do not put independent scenarios or real patient data in this repository. Later execution of sealed evaluator scenarios requires separately controlled input and raw evidence export, with no internal verdict supplied to the evaluator. For future live runs use a dedicated test-only tenant and explicit authorization, not the production calendar or real contact details.
