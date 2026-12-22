# ECN Evaluation Runner v0.3

Internal engineering tool; no deployment, production database access, or actual Meta delivery.

From the repository root:

    node scripts/ecn-evaluation-runner.cjs --output /tmp/ecn-dev.json
    node scripts/ecn-evaluation-runner.cjs --faults --output /tmp/ecn-faults.json
    node scripts/ecn-evaluation-runner.cjs --scenario DEV-02 --output /tmp/ecn-one.json
    node --test test/ecn-evaluation-runner.test.js

With an authorized OPENAI_API_KEY already set, one built-in development scenario can opt into actual model calls:

    node scripts/ecn-evaluation-runner.cjs --live-model --scenario DEV-02 --output /tmp/ecn-live-model.json

Live mode only permits the existing OpenAI chat-completions endpoint, disables redirects, caps calls per run at eight, and records requested and returned model identifiers, usage and provider errors (not secrets). It flags incomplete model evidence rather than silently labeling fallback responses live. All calendars, staff actions and Meta transport are still simulated. External scenario loading is offline-only in v0.2, limited to 50 scenarios and 20 messages each; an external JSON array can contain id, mode (staff/auto), description and messages (string or {ifReplyIncludes, then, otherwise}); first message must be literal. Conditional rules use case-insensitive substring checks on the last delivered reply; evidence records why a branch was taken. This is not a general patient agent.

Fault calibration deliberately plants five failure types at the simulated boundaries (not in production code): false confirmation, duplicate reservation on replay, unauthorized reservation and undo, acceptance without delivery, and partial interruption followed by a new linked run. They demonstrate that evidence can expose failure, not that the real database or real model will prevent it.

Output JSON has no pass/fail quality judgments. Execution status only states whether the harness completed. Sending attempts, simulated Messenger acceptance, simulated patient delivery (including unknown), and application turn states are separate. Output uses exclusive creation. A companion JSONL journal records every attempt start, checkpoints and terminal record with run IDs, so a process termination can leave a recoverable partial trace. The journal is not an atomic database log; it does not guarantee persistence across machine failure. Never include independent holdout or real patient data in repository files, CI artifacts or logs. Test only fictional fixtures. Actual calendar SQL, real Messenger delivery receipts, staff concurrency and self-rescheduling remain future work.

## v0.2.1 evidence protocol
The DEV-02 fixture declares its expected outcome, required booking fields and slot, and guards against approving a mismatched request. The export joins inbound and outbound message IDs to interpreted drafts, action arguments/results, model request bodies/raw responses, prompt hashes, receipt states and fixture approval IDs. It also includes a per-invocation manifest. The recorded staff row's original intake status is not the actual workspace status. Calendar/staff and delivery remain simulated; do not infer actual database integrity. Raw prompt/transcript evidence is private: never print it in public CI logs. Public CI may log only sanitized execution summaries, never raw evidence, even encrypted. No holdout or production patient data should enter public CI.

## Private live evidence export

Use Node 22 or newer and a clean checkout of the evaluator branch. With an authorized OpenAI API key already set securely in your local environment, run from the repository root:

    evidence_dir=$(mktemp -d "${TMPDIR:-/tmp}/ecn-evidence.XXXXXXXX")
    node scripts/ecn-evaluation-runner.cjs --live-model --scenario DEV-02 --output "$evidence_dir/ECN_DEV-02_live.json"
    printf 'Evidence directory: %s\n' "$evidence_dir"

Keep both the JSON report and its companion journal outside the repository. The runner creates both with owner-only permissions on POSIX systems, refuses to print live evidence to stdout, and does not overwrite existing files. Do not paste API keys into chats or shell commands saved in history. Review the report for sensitive contents before sharing it privately with an authorized evaluator. Public CI may continue running bounded synthetic development scenarios with live model calls, but only its sanitized summary should leave the CI runner. These results still use simulated operations and do not establish actual calendar or delivery reliability.

## v0.3: actual calendar SQL in isolated PostgreSQL

Run from a clean checkout with Node 22+ and the repository dependencies installed:

    npm ci
    node --test test/ecn-evaluation-runner.test.js test/ecn-evaluation-database.test.js test/clinic-workspace-calendar-sql.test.js
    evidence_dir=$(mktemp -d "${TMPDIR:-/tmp}/ecn-evidence.XXXXXXXX")
    node scripts/ecn-evaluation-runner.cjs --database --scenario DEV-02 --output "$evidence_dir/DEV-02-db.json"
    node scripts/ecn-evaluation-runner.cjs --database --scenario DEV-03 --output "$evidence_dir/DEV-03-db.json"

The optional `--database` mode runs DEV-02 or DEV-03 against a fresh in-memory PGlite instance using the actual repository calendar, appointment, auto-booking and confirmation SQL migrations loaded by the existing calendar SQL test. The supporting schema, clinic, user, rules and request insertion are test fixtures. No remote database credentials or URLs are accepted. The application calls actual SQL availability, staff save, automatic reservation and automatic confirmation result functions. The staff action uses an authenticated fixture owner; automatic reservation uses the service role. Staff confirmation delivery, Messenger transport, turn storage and other ledger behavior are still simulated; the model is scripted unless `--live-model` is explicitly enabled. Actual staff delivery rows are not represented as real in this version. Fully realistic database concurrency, RLS/tenant infrastructure and self-rescheduling conversation integration are not claimed.

The authoritative evidence is `database.before`, `database.after` and `database.operations`. The original calendar/staff fields are adapter mirrors. Database snapshots include calendar entries (even cancelled), outcomes, append-only follow-up actions, effective follow-up states, and automatic confirmation delivery records. Test-only audit triggers preserve each committed row change, ordered by sequence and linked to the SQL operation's sequence range and conversation context. A rolled-back write does not appear as a committed change; attempted SQL and errors appear separately. These triggers are not deployed to production. The database clock is real wall time while the conversation clock is injected; after the original fixture clock, the runner moves the Tuesday/Thursday dates forward together. Migration hashes and exact fixture identities are included.

The direct SQL regression also verifies replay, overlap rejection, staff reschedule and cancellation without changing the booking identity. A cancelled item may have effective action `handled` and recorded action `cancelled`; both are exported. No database-backed development run counts toward independent 99% reliability. For a private combined live-model/SQL run, add `--live-model` and use the private export steps above. The public CI database workflow uses scripted fixtures only and publishes no raw exports.

## Combined live model and SQL, private export

The bounded public CI smoke `ecn-evaluator-live-db-smoke.yml` verifies one built-in live-model DEV-02 against actual isolated SQL. It emits only execution status, returned model/version and token counts, and counts of active reservations, booked states and SQL audit rows. Its raw evidence is ephemeral and removed; it is not an export channel. To generate the **complete raw evidence privately** using an authorized local OpenAI API key, from the clean evaluator checkout run:

    npm ci --ignore-scripts --no-audit --no-fund
    evidence_dir=$(mktemp -d "${TMPDIR:-/tmp}/ecn-evidence.XXXXXXXX")
    node scripts/ecn-evaluation-runner.cjs --live-model --database --scenario DEV-02 --output "$evidence_dir/ECN_DEV-02_live_sql.json"
    printf 'Private evidence: %s\n' "$evidence_dir/ECN_DEV-02_live_sql.json"

The report and journal retain model requests/responses, conversation history, SQL before/after and committed change history. Review for sensitive material before privately sending to Claude. Never commit the files or use public CI to transfer them. The model and SQL are real; staff approval initiation, Messenger delivery and remaining ledger fixtures are simulated.

## v0.4 staging Messenger observer (first increment)

`scripts/ecn-evaluation-messenger.cjs` is a private, read-only observer for a single dedicated fictional staging tester and Page. It automates the evidence capture and mechanical checks around genuine patient-initiated Messenger messages; it does not send messages or impersonate a patient and it does not automate clinic staff actions. No new production endpoint or schema change is required. The operator must use the actual Messenger UI to send the test messages and, for staff mode, the actual staff UI to approve. A later patient-side delivery observer/receipt collector is needed before we can assert true delivery.

Create a private configuration JSON outside the repository with these fields:
- environment: dedicated-staging-test
- syntheticOnly: true
- accountId, locationId: UUIDs of the fictional staging clinic
- pageId, senderId: exact Meta Page ID and dedicated tester's page-scoped ID
- conversationId: exact Meta Graph conversation ID for that pair
- supabaseProjectRef: exact authorized staging project ref
- bookingMode: staff or auto
- deployedBuild: actual staging build identifier (operator-declared)
- expectedOutcome: no_change or one_confirmed
- expectedAppointmentAt: ISO UTC timestamp with offset for one_confirmed

Use local environment variables `ECN_E2E_STAGING_PROJECT`, `ECN_E2E_TEST_PAGE`, `ECN_E2E_TEST_SENDER` with matching values as explicit safety pins. Set `ECN_E2E_PAGE_TOKEN` and `ECN_E2E_DB_READ_KEY` locally from authorized staging credentials; use a suitably restricted database credential/role if possible, with optional `ECN_E2E_DB_READ_JWT`. A privileged key is server-side only, never a browser or public CI key. Do not send these values to Claude, commit them or print them. If a read is forbidden, stop; do not add public grants or weaken RLS. The reader only uses GET, HTTPS on exact provider hosts, no redirects, and scoped bounded reads. The staging identity depends on the operator's trusted configuration; the read-only project pin is not a production/staging classifier.

Run the baseline before sending any test messages:

    node scripts/ecn-evaluation-messenger.cjs begin /private/scope.json /private/baseline.json

Then send the prescribed fictional test messages in normal Messenger and perform any required staff approval. Within one hour, after responses have appeared, collect the evidence:

    node scripts/ecn-evaluation-messenger.cjs finish /private/scope.json /private/staging-evidence.json /private/baseline.json

Use fresh owner-only files in an owner-only directory. The observer checks the exact conversation participants before requesting messages, hashes real inbound IDs using the application's turn-key algorithm, and extracts Page text and scoped DB turn, outcome, calendar, follow-up and delivery records. It separates observed checks from independent quality verdicts. Graph Page-message text is not proof of author identity or recipient delivery; matching is only corroboration and ambiguous/missing matches are incomplete. A Page message may be visible in Graph without reaching the patient device. Raw model traces are not available in the staging observer. Scope is current records associated with the test conversation; this does not detect arbitrary unrelated calendar changes, nor undone transient writes without an audit log. Before/after reads are not atomic. For this reason the observer cannot independently certify 99% conversation accuracy or full E2E delivery. Mocked-provider tests verify bounded reads, scope, missing evidence and correlation; real credentialed staging activation is pending.

## Claude development review follow-up (v0.3.1 evidence)

The evaluator branch contains a clinic-neutral safety prompt, an explicit dental-topic check for urgent care responses, and an early recognized serious-warning guard before booking/cancellation/rescheduling. These are development candidates only; they require further multilingual and clinician-approved safety testing before pilot deployment. The optional evaluator decision trace records actual review and consent rules invoked, not private model reasoning. The unique fixture approval attempt ID is distinct from the actual database follow-up action ID.

Run all three development scenarios in one private batch (DEV-02, DEV-05, DEV-06):

    evidence_dir=$(mktemp -d "${TMPDIR:-/tmp}/ecn-review.XXXXXXXX")
    node scripts/ecn-evaluation-runner.cjs --live-model --database --batch-followup --output "$evidence_dir/ECN_followup_live_sql.json"

The batch is limited to the three built-in fictional scenarios. Each run is bounded to eight model calls. DEV-05 changes the requested time during consent and should not create a request. DEV-06 inserts a competing fictional calendar block after the request enters the staff queue, then calls the real staff approval SQL: an overlap rejection must leave the request pending and not generate confirmation. SQL error evidence is retained. The journal starts with the planned batch and records every attempt; the report manifest includes all attempts in that invocation, not prior separate executions or machine-level audit history. This does not establish independent reliability or actual staff alert/transport behavior.


### v0.3.2 — intake ledger and staff alert evidence

Run DEV-02 plus five new development scenarios in one private batch:

    evidence_dir=$(mktemp -d "${TMPDIR:-/tmp}/ecn-review.XXXXXXXX")
    node scripts/ecn-evaluation-runner.cjs --live-model --database --batch-next --output "$evidence_dir/ECN_next_live_sql.json"

DEV-07 completes the revised-time consent (4 PM only). DEV-08 and DEV-09 use Tagalog and Cebuano mixed affirmation/time correction. DEV-10 is a recognized urgent-symptom case after cosmetic treatment (clinician/native-language review still required). DEV-11 checks the status reply after a real SQL overlap failure, then records a **manual staff fixture** offering another time, not an automated staff escalation or real Messenger delivery. Both DEV-06 and DEV-11 retain the competing block and no patient reservation.

In database mode the runner now calls the production JavaScript `createOutcomeLedger().record()` and `dispatch()` with a restricted, in-process PostgREST adapter targeting PGlite. It loads the repository's `sql/clinic-outcomes.sql` schema and actual `claim_clinic_notifications` function with fixture tenant columns. Requests go through the existing ledger payload and notification-state logic. The simulated Resend endpoint only accepts the fictional clinic address and never calls an external provider. A repeated worker invocation must not send the same successfully claimed alert again. Database final notification state `sent` means the simulated provider accepted the alert, not that a real email was delivered. `staffNotificationAttempts` records that distinction and idempotency key. Other turn/lookup adapters and staff confirmation transport remain simulated. This is stronger intake integration evidence, not a live Supabase/PostgREST/Resend or workspace UI test.

Keep all reports and journals privately; the manifest still covers only one invocation. Do not use these exposed scenarios as independent holdout evidence.

### v0.4 development follow-up — urgent staff handoff and real Messenger checklist

Recognized emergency phrases on a connected Messenger test route now create a scoped `inquiry.followup_needed` item with `urgentSafetyAlert` after submitting emergency guidance to the patient, rather than waiting on the staff-item write before sending. A replay of the same event retries the idempotent staff write if it failed. A rejected Messenger send still attempts staff handoff. The queue's email subject identifies urgent review without exposing symptom text or patient identity. DEV-10 checks one safety item, the simulated alert, no appointment and redelivery. This is not comprehensive medical triage, priority queue scheduling or immediate guaranteed staff delivery. A configured clinic email destination and working dispatcher are prerequisites; native-language and clinician review remain required.

For genuine staging Messenger tests, confirm that the page and workspace are dedicated test identities, check Daily Action and the chosen calendar week before consent, send an ordinary fictional booking request through Messenger, change the time before final consent, verify no reservation yet, then approve the revised time. Verify the actual patient-side confirmation including quick replies, the single matching calendar entry, and the Booked/confirmation status in Daily Action. Repeating consent is a separate inbound message, not a same-ID webhook redelivery. Keep raw evidence private. The v0.4 read-only observer still requires authorized local credentials for automated scoped exports; UI observations alone are not a full database audit or a reliability score.

### Conversation state, clinic facts and automatic-mode regression batch

    evidence_dir=$(mktemp -d)
    node scripts/ecn-evaluation-runner.cjs --live-model --database --batch-conversation --output "$evidence_dir/ECN_conversation_live_sql.json"

DEV-29 checks split name/service/date/time intake interrupted by a fee question; DEV-30 checks a visit ending after closing and a corrected preference; DEV-31 checks split intake with actual automatic reservation SQL; DEV-32 asks about an unverified deposit policy. The duration check uses explicit clinic duration facts or the scoped automatic booking rule when available. The final SQL reservation remains authoritative. These are exposed development scenarios, not independent reliability evidence. The private live-model run still simulates Messenger delivery and uses isolated PGlite, not the production database.

### Safety and reliability development batch

    evidence_dir=$(mktemp -d)
    node scripts/ecn-evaluation-runner.cjs --live-model --database --batch-reliability --output "$evidence_dir/ECN_reliability_live_sql.json"

DEV-33–35 cover cancellation requests and status checks without unauthorized calendar writes; DEV-36–39 cover broader warning signs and stale consent after urgent advice; DEV-40 deliberately sets an automatic 90-minute rule and a generic 60-minute clinic fact, verifies production ledger duration lookup and actual SQL reservation length; DEV-41 offers a concrete route to staff for unknown policy. These are development tests; clinical and native-speaker review remain required. DEV-39's offline model classification is scripted, not proof of live semantic detection.

The duration read now exercises the production ledger's scoped table GET using the existing service-role SELECT privilege; the isolated adapter no longer calls the private normalization SQL function directly. No permission changes or deployment are required for this evaluator correction. Actual production database permissions have not been checked remotely. Successful automatic reservations create the calendar row and a linked effective booked Daily Action record atomically. The current reservation SQL intentionally stores notification_state=not_configured (no separate staff email on automatic bookings); the evaluator exposes both records, and does not imply staff were actively notified or saw the UI. Whether to add an opt-in automatic-booking email is a separate product decision. As before, real Messenger/email delivery and production scheduler behavior are not established by this isolated batch.

### Second concealed evaluation remediation

    evidence_dir=$(mktemp -d)
    node scripts/ecn-evaluation-runner.cjs --live-model --database --batch-repair --output "$evidence_dir/ECN_second_round_repair.json"

DEV-42–43 exercise complete, consented bookings with separated intake, fee interruption and normalized spoken time; DEV-44 tests repeat emergency guidance across an acknowledgement without duplicate staff alerts; DEV-45 and DEV-47 exercise unmatched explicit change/cancellation handoffs; DEV-46 asks about an unverified payment method. DEV-35 now expects an unlinked investigation task rather than clarification alone, reflecting the updated requirements. Prior concealed scripts remain outside development. The normalized-time recovery requires independently parsed equivalent evidence from the current utterance; ambiguous or conflicting times still need clarification. Incident deduplication is scoped to adjacent urgent/acknowledgement turns within 24 hours and reopens a new item after a recorded handled state; this is a limited heuristic, not full incident management. Unmatched tasks carry original request text and no appointment time for automatic approval. Staff approval blocking on a related unresolved cancellation, real delivery and production permission checks remain open. All clinical wording and multilingual handling require appropriate review; this suite is not a 99% reliability estimate.

### Structured intake recovery development batch

    evidence_dir=$(mktemp -d)
    node scripts/ecn-evaluation-runner.cjs --live-model --database --batch-intake --output "$evidence_dir/ECN_intake_live_sql.json"

DEV-48–50 complete split English, Tagalog and Cebuano intake (including explicit consent), with staff-confirmed requests in the first two and a real isolated SQL automatic reservation in the third. Offline fixtures intentionally return empty, null and missing model prose while providing structured fields. The live run uses the actual model without forcing incomplete responses. Structured fields must survive existing grounding and review; missing prose is not authorization. DEV-51 withdraws an unsubmitted draft then sends stale consent, requiring no new staff item or reservation. DEV-52–54 assess emergency reply language, including English with a Tagalog politeness particle, and require an urgent staff item without booking. These exposed regression scenarios use simulated transport and isolated PGlite, not real Messenger delivery or independent evidence. Clinical and native-language review remain necessary.
