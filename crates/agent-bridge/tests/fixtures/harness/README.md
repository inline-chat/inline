# Session contract fixtures

Mappings between a harness's native wire and the bridge v2 session contract
(`inline_agent_bridge::harness`), one directory per provider (`claude/`, `codex/`).

- `tests/harness_fixtures.rs` decodes every file into contract types and checks it
  re-encodes to the same JSON, so a contract change that breaks a fixture fails CI.
- Each driver also runs its own mapper over its provider's files
  (`src/harness/fixture_tests.rs` in `agent-driver-claude` and `agent-driver-codex`).

## File shape

```json
{
  "provider": "claude",
  "harness": "claude-code 2.1.292",
  "recorded": false,
  "source": "where the native shapes come from",
  "description": "what the file covers",
  "deliveries": [{ "name": "...", "input": Input, "native": [frame, ...] }],
  "ops": [{ "name": "...", "op": Op, "native": [frame, ...] }],
  "steps": [{ "name": "...", "native": frame, "events": [Event, ...] }],
  "responses": [{ "name": "...", "interaction": "id", "decision_native": {...}?, "response": InteractionResponse, "native": frame }]
}
```

- `deliveries` / `ops`: an `Input` or `Op` and the frames the driver writes for it.
- `steps`: one native frame from the harness and the contract events the driver
  emits for it, in order. Steps run in file order (the driver keeps item and turn state).
- `responses`: an answer to an interaction opened by an earlier step and the frame
  the driver writes. Optional `after_step` (apply right after that step), `by`
  (answering Inline user) and `events` (what the answer emits).
- `"<any>"` in a native frame matches any value (driver-generated request ids).
- `recorded: false`: frames are specified from SDK types and lab notes, not captured
  from a live CLI. All current fixtures are unrecorded.

## Claude conventions

- Input ids are UUIDs (Claude's `uuid`; the contract echoes it).
- A turn's id is the `uuid` of the user message whose lifecycle opened it.
- Text and thinking items are `<message.id>:<content index>`; tool items use the
  `tool_use` id. The final answer is the turn's last assistant text (`result.result`).
- Tools: `Bash` → `command`; `Edit`/`Write`/`MultiEdit`/`NotebookEdit` → `file_change`;
  `TodoWrite` → `plan`; `Task`/`Agent` → `child`; anything else → `tool` with Claude's name.
- Gotcha: Claude 2.1.292 sends lifecycle frames as top-level
  `{"type": "command_lifecycle"}`; the fixtures still use `system/command_lifecycle`
  until recorded frames replace them.
