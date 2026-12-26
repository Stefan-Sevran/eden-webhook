# Eden voice development toolkit (read-only)

Run from the repository root using Node's built-in fetch (Node 20+).
Load a dedicated restricted ElevenLabs API key into the local shell as
`ELEVENLABS_API_KEY`. Prefer an Agents read-only permission and, only when needed,
Conversations read permission. Never enter the secret into a command argument,
commit it, paste it into chat, or include it in a diagnostic screenshot.

```sh
node scripts/elevenlabs/inspect.cjs agent AGENT_ID
node scripts/elevenlabs/inspect.cjs snapshot AGENT_ID
node scripts/elevenlabs/inspect.cjs compare BEFORE_FILENAME AFTER_FILENAME
node scripts/elevenlabs/inspect.cjs conversation CONVERSATION_ID EXPECTED_AGENT_ID
```

- `agent`: confirms the returned agent ID, reports branch/version IDs and known
  configuration sections without exposing the agent prompt or settings.
- `snapshot`: explicitly saves the complete agent GET response to a unique
  0600 file inside `~/.eden-elevenlabs-snapshots` (0700). The snapshot can contain
  confidential prompts, endpoint settings, phone numbers or other private
  configuration. Do not upload, share, copy into the repository or sync this
  directory. It is an inspection snapshot, not a guaranteed restorable PATCH
  payload, and does not back up recordings, conversations or external resources.
- `compare`: accepts the filenames returned by the snapshot command, not
  arbitrary paths. Compares the same agent offline and reports changed top-level
  sections, including metadata and version changes; nested values are never
  printed. Object key ordering is ignored; array ordering is retained. Compare
  the returned branch/version IDs before interpreting changes.
- `conversation`: retrieves the selected conversation and requires its agent
  ID to match the explicitly provided expected agent. It uses Eden's existing
  inbound Twilio identity validator and prints only selected IDs/status. The
  raw API response may include a transcript; the toolkit does not print or
  persist it, callers' phone numbers, or audio. Use only authorized internal
  test conversations. A valid metadata shape is not proof of the root call
  linkage, a signed webhook, or permission to send SMS.

Two GET endpoints are supported; the origin is fixed, redirects are refused,
responses are bounded and timed out, and provider error bodies are not printed.
There are no mutation commands, deployment hooks, SMS sends, or test calls.

Offline tests:

```sh
node --check scripts/elevenlabs/inspect.cjs
node --test test/elevenlabs-toolkit.test.js
```

Official API references:
- https://elevenlabs.io/docs/api-reference/agents/get
- https://elevenlabs.io/docs/api-reference/conversations/get
