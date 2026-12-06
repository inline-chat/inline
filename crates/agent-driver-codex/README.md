# Inline Codex Agent Driver

Structured integration with `codex app-server` (JSONL over private stdio) for Inline's
local coding-agent bridge. Owns process supervision, protocol compatibility and event
normalization, not Inline presentation. `CodexAppServerDriver` serves the legacy v1
bridge (the sections below describe it); `harness::CodexHarness` implements the bridge
v2 session contract over the same peer and protocol.

## Instructions and context

- User text stays in turn `input`. The stable delivery guide is set with
  `with_application_instructions`; the driver appends it to the workspace's effective
  developer instructions via thread-local config on start/resume, so it survives
  compaction and leaves existing instructions intact.
- Sender metadata and conversation excerpts go in native `additionalContext` with kind
  `untrusted`, refreshed on every input (Codex dedupes by value even after compaction),
  for both `turn/start` and `turn/steer`.
- Without a configured guide, per-input instructions use kind `application`; those do
  not survive mid-turn compaction.

## Sessions

- `CodexSessionConnection` (observation-only) shares the driver's JSON-RPC reader. It
  attaches before `thread/resume` and treats that response as the snapshot boundary;
  gaps, slow consumers or disconnects close the observer and need a new snapshot
  (Codex has no replay cursor).
- Approvals, questions and tool calls on an attached thread are claimed but left
  unanswered; shared mutations are disabled. It stays out of product capabilities.
- Sequential continuation uses private stdio: selecting a session hydrates a bounded
  snapshot; `/resume` runs `thread/resume` and syncs history before accepting prompts.
  A provider active-writer rejection shows as **active elsewhere**. Idle `/stop` or
  `/close` ends Inline's epoch so another Codex client can resume.
- Do not run the same session concurrently in another Codex client.

## Compatibility

- Minimum Codex 0.146.0; no upper bound or exact-version allowlist.
- Launch probes only bounded read-only list/read shapes. History prefers summary turn
  pages plus item pages, falls back to full turn pages, then legacy full reads.
- Additive fields/enums are tolerated; unknown session states are not adoptable and
  incompatible operations fail closed.

## Tests

```sh
cargo test -p inline-agent-driver-codex

# Real Codex, two model turns (authenticated Codex required)
INLINE_CODEX_SMOKE_EXECUTABLE=/path/to/codex \
  cargo test -p inline-agent-driver-codex --test release_smoke -- --ignored --nocapture

# Native context survives compaction (real Codex against a localhost-only provider)
INLINE_CODEX_CONTEXT_EXECUTABLE=/path/to/codex \
  cargo test -p inline-agent-driver-codex native_context -- --ignored --nocapture
```
