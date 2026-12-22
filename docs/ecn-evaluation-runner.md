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
