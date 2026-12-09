# inline-agent-driver-pi

Native [Pi](https://pi.dev) driver for Inline's local coding-agent bridge.

One `pi --mode rpc` process per Inline session, speaking Pi's JSONL RPC
protocol. Sessions are ordinary Pi session files, so a thread started from
Inline opens in Pi's terminal UI with `pi --session <id>`, and sessions
started in the terminal appear in Inline's session browser.

- Inputs: new turns are `prompt`, steers are `steer`, queued messages are
  `follow_up`.
- Inline's tools: a per-session extension registers the bridge's stdio MCP
  server with `pi.registerMcpServer`.
- Extension dialogs (`select`, `confirm`, `input`, `editor`) become Inline
  questions and approvals.
- Pi has no permission system, so sessions always run with full access.

Requires Pi 1.8.0 or later.
