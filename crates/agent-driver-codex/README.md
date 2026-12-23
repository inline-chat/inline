# Inline Codex Agent Driver

Runs `codex app-server` (JSONL over private stdio) for Inline's local coding-agent
bridge. `harness::CodexHarness` implements the bridge's session contract; the crate
also finds the Codex to run (`runtime_discovery`) and supervises its process. It does
not own Inline presentation.

## Instructions and context

- Inline's guide goes in the thread's `developerInstructions` on start, resume and
  fork, so it survives compaction. Codex takes that value *instead of* the person's own
  `developer_instructions`, so the driver reads theirs with `config/read` and sends
  both. Project settings count once Codex trusts the folder, so the first session in a
  new folder has only the person's own.
- User text stays in the turn's `input`. Who sent it, and the conversation around it,
  go in native `additionalContext`: the sender as `application`, quoted conversation as
  `untrusted`. Both are sent with every `turn/start` and `turn/steer`.

## Sessions

- One app-server process per bot. A session ends by unsubscribing, and Codex then
  frees the thread for another client.
- A thread another client holds is reported as held elsewhere. Don't run the same
  session in two Codex clients at once.
- A Codex that stops while starting reports the last line it wrote to stderr.

## Compatibility

- Minimum Codex 0.146.0; no upper bound. Newer methods are gated by a manifest built
  from the schema the installed binary generates (`harness/manifest.rs`).
- Approvals offer the decisions Codex advertises, with Codex's labels.

## Tests

```sh
cargo test -p inline-agent-driver-codex

# Real Codex against a localhost-only model server: no account, no model usage
INLINE_CODEX_CONTEXT_EXECUTABLE=/path/to/codex \
  cargo test -p inline-agent-driver-codex native_context -- --ignored --nocapture

# Every parameter the driver sends exists in the installed Codex
codex app-server generate-json-schema --experimental --out /tmp/codex-schema
INLINE_CODEX_SCHEMA_DIR=/tmp/codex-schema \
  cargo test -p inline-agent-driver-codex request_params -- --ignored
```

Harness compatibility CI (`.github/workflows/harness-compat.yml`) runs the last two on
the latest, alpha and minimum Codex.
