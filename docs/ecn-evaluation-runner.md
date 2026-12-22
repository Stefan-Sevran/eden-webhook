# ECN Evaluation Runner v0.2

Internal engineering tool; no deployment, real calendar access, or actual Meta delivery.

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
