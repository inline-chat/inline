# Inline ACP Agent Driver

Agent Client Protocol (stable v1) driver for Inline's local coding-agent bridge.
OpenCode, Claude (`claude-agent-acp`), Amp (`amp-acp`), Antigravity (`agy acp`) and Grok Build
(`grok agent stdio`) are
launch descriptors of
this one driver (`src/support.rs`), not separate crates.

## Routing

- Bridge v2: Amp, Antigravity, Grok Build, and OpenCode 2.0–2.1 (or any v2 with `INLINE_OPENCODE_DRIVER=acp`),
  run through `IsolatedAcpHarness`. OpenCode 2.2+ uses `inline-agent-driver-opencode`;
  Claude uses `inline-agent-driver-claude`.
- The legacy v1 bridge spawns this driver via `spawn_acp_driver`.
- OpenCode needs major version 2 (`opencode acp`; the `opencode2` alias is also
  discovered). v1 installs get migration guidance; unknown majors fail clearly.
- Amp installs that predate the current pinned adapter stay on bridge v1 until
  `inline setup amp` updates them.
- Antigravity needs `agy` 1.5.0+ (ACP and `session/resume` arrived together;
  `src/antigravity.rs`). Its ACP server is native, so there is no adapter pin.
- Grok Build needs `grok` 2.0.0+ with ACP `session/resume` (`src/grok.rs`). Native
  ACP server; `grok whoami` exits 0 when signed out, so setup reads its output.

## Behavior and invariants

- Negotiates ACP v1 explicitly; maps streaming, permissions, session resume/load and
  model/reasoning config into the provider-neutral bridge contract.
- Form elicitation: only bounded single/multi-select fields (plus Claude's marked
  optional custom answers) map to Inline questions. Free-text and other forms fail
  closed; URL elicitation is not advertised.
- Durable resume is per provider (`durable_session_resume`): on for OpenCode, Amp, Antigravity and Grok Build,
  off for Claude (its adapter can wedge on resume, so Inline starts a fresh session per
  epoch). New sessions go through one prewarm task per folder because the Claude
  adapter can acknowledge `session/new` before it is ready.
- One private ACP process per session on the isolated route: OpenCode scopes supplied
  MCP servers per directory, so sharing a process would share tool registrations.
  Releasing a session stops only its process. Amp keeps durable identity in a private
  `amp-sessions` directory supplied by the process host.
- Claude and Amp adapters are installed from Inline-owned pins (exact npm integrity /
  source-revision bundle plus a full dependency lock). Install fails closed on any
  manifest, lock, byte or integrity mismatch; Amp's optional native CLI packages are
  rejected so the verified host `amp` cannot be shadowed.
- Inline tools use ACP's stdio MCP transport: the agent launches the Inline executable
  as a minimal MCP child that reaches an epoch-local loopback proxy with a random
  per-session capability. The child gets no Inline or bot credentials.

## Tests

```sh
cargo test -p inline-agent-driver-acp
```

Opt-in live tests (`--ignored --nocapture`):

```sh
# OpenCode v2; INLINE_ACP_OPENCODE_BIN / INLINE_ACP_OPENCODE_MODEL override,
# INLINE_ACP_PROCESS_HOST_BIN adds the production process host.
cargo test -p inline-agent-driver-acp --test live_opencode -- --ignored --nocapture

INLINE_ACP_CLAUDE_BIN=/path/to/claude-agent-acp/dist/index.js \
  cargo test -p inline-agent-driver-acp --test live_claude -- --ignored --nocapture

INLINE_ACP_AMP_BIN=/path/to/installed/amp-agent-acp \
INLINE_ACP_AMP_CLI=/path/to/amp \
INLINE_ACP_PROCESS_HOST_BIN=/path/to/inline-agent-process-host \
INLINE_ACP_WITH_HOST_TOOLS=1 \
  cargo test -p inline-agent-driver-acp --test live_amp -- --ignored --nocapture

# Amp on bridge v2 (same INLINE_ACP_AMP_* and INLINE_ACP_PROCESS_HOST_BIN)
cargo test -p inline-agent-driver-acp --test live_amp_v2 -- --ignored --nocapture
```

Two concurrent scratch sessions with session-bound Inline tools through the real
agent and MCP child (OpenCode by default, `INLINE_ACP_TEST_PROVIDER=amp` for Amp):

```sh
cargo run -p inline-agent-driver-acp --example acp_tools
```
