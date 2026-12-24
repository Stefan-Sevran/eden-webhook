# Revenue Rescue — R5.5 genuine Stripe webhook validation

**Result: PASS (local sandbox only).** December 24, 2026, 15:45:57 ICT (08:45:57 UTC).

## Scope and evidence

Operator-provided terminal transcripts, not independently collected telemetry. A fresh fictional clinic settlement for PHP 9,000.00 (900000 minor units) was prepared, drafted, finalized and paid through Stripe's hosted test payment page. Draft creation reported duplicate replay blocked. Finalization reported open status and automatic advancement disabled; the finalization script enforces 14-day invoice terms at draft creation via the existing draft flow.

The local webhook sandbox initialized its in-memory PGlite fixture as open before payment. Stripe CLI authenticated with a test API key and forwarded invoice.paid to the local HTTP endpoint. The following sanitized excerpts establish the successful delivery:

```text
PASS genuine Stripe test draft: PHP 9000.00; duplicate replay blocked; no finalization or email.
PASS sandbox invoice finalized: PHP 9000.00; status open; automatic advancement disabled.
Sandbox listening on 127.0.0.1:4242; local fixture starts open
2026-12-24 15:45:57 --> invoice.paid [event ID omitted]
2026-12-24 15:45:57 <-- [200] POST http://127.0.0.1:4242/webhook [event ID omitted]
Reconciliation: paid
[{"status":"paid","currency":"PHP","amount_minor":"900000"}]
```

The handler verifies the raw signed event, test mode, invoice identity, currency, amount and settlement/customer association before the payment store changes the matching open row to paid. No manual paid-state update was reported.

## Earlier attempts

Two earlier test invoices were paid successfully at Stripe but genuine local delivery was not established. The first CLI session targeted a different sandbox; the second listener terminated with an expired OAuth token (HTTP 401). These attempts are not webhook passes. Direct test-key authentication resolved the observed connectivity blocker for the final run.

## Reproduction

Use scripts/rescue-stripe-sandbox.mjs, scripts/rescue-stripe-finalize-sandbox.mjs and scripts/rescue-stripe-webhook-sandbox.mjs. Start Stripe CLI with a test key supplied securely through the environment, listen for invoice.paid and forward to the local endpoint. Supply the matching listener signing secret securely to the local server. Confirm the fixture is open and listener connected before paying a fresh hosted test invoice. Verify HTTP 200, reconciliation paid, and GET /status paid. Never paste keys or signing secrets into logs or documentation.

## Limitations and next gate

- In-memory local fixture, reconstructed from Stripe invoice metadata; not persistent production clinic data.
- Genuine test-mode transport verified; no live charges, payouts or Mercury settlement verified.
- Genuine duplicate webhook delivery not exercised in this run; prior automated tests cover replay and overlapping delivery.
- Production routing, persistent database integration, durable event/audit records, out-of-band payment policy, refunds/disputes, recovery and live-mode controls remain pending.
- Local signing secret appeared in operator transcripts; treat as exposed and do not reuse in production. No credentials, hosted payment URLs or Stripe object identifiers are retained in this document.

R5.6 documents the milestone. R6 should begin with persistent storage and secure backend integration, without enabling live payments.
