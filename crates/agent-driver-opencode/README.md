# Inline OpenCode Agent Driver

Native OpenCode v2 driver for Inline's local coding-agent bridge. It is one more client
of the user's shared OpenCode service: it speaks the HTTP API, follows the event stream
and serves Inline's tools as a client-hosted MCP server, so an Inline thread and the
owner's terminal drive the same live session.

Requires OpenCode 2.2.0+ (`CORE_FLOOR`). Older v2 releases, or
`INLINE_OPENCODE_DRIVER=acp`, use `inline-agent-driver-acp`.

## Service

- Reuses the healthy service registered at `$XDG_STATE_HOME/opencode/service.json`
  (default `~/.local/state`), with HTTP basic auth when it has a password. Otherwise
  runs `opencode service start` with Inline's secrets removed from the environment.
- Never stops or replaces the service (other clients share it). If the event stream
  keeps failing, it rediscovers the service (it may be on a new port).

## Mapping

| Bridge | OpenCode |
| --- | --- |
| open start / resume / fork | `POST /api/session`, `GET /api/session/{id}`, `POST …/fork {before}` |
| trusted guide | instruction entry `inline` (`<context key="inline">`, survives compaction) |
| turn, steer, queue | `POST …/prompt` with Inline's `msg_` id and `delivery` |
| passive context | `POST …/synthetic {resume: false}` |
| advertised commands | `POST …/command` |
| interrupt / cancel queued | `POST …/interrupt`, `DELETE …/inbox/{id}` |
| model, effort, permissions, mode | `POST …/model`, `PATCH … {permissions}`, `POST …/agent` |
| compact, rename, archive | `POST …/compact`, `PATCH … {title, archived}` |
| undo (rewind) | `POST …/revert/stage {messageID, files}` (commits on the next prompt) |
| approvals, questions | `permission.asked` → `…/permission/{id}/reply`; `form.created` → `…/form/{id}/reply`; an MCP server's question names no session (`global`), so threads working in its folder show it |
| side call (speak gate) | `POST …/generate` |
| stop a sub-agent | `POST /api/session/{child}/interrupt` |
| events | `GET /api/event` (volatile); repaired from `…/log?after=` |
| Inline tools | WebSocket `/api/experimental/client-mcp?name=inline` |

## Invariants

- A turn is one OpenCode execution named after the inbox entry that started it, so a
  prompt's id is its turn's id. Prompts carry `metadata["inline.input"]` for correlation
  after resume. OpenCode admits a prompt id once, so lost sends retry with the same id.
- Sub-agent sessions (`subagent` tool) stream as child work; their approvals are
  answered on the child session.
- Sub-agents run in the background (2.3.0+): the parent's turn can end while the child
  works. Each child report (`synthetic`, `metadata.source = "subagent"`) wakes an idle
  parent into its own turn with no Inline input; reports render as system notes under
  the child and are never withdrawn by an interrupt.
- Client MCP is per folder, so `inline_*` tools also appear in sessions Inline did not
  open there; those calls are refused. In Code Mode they appear as `inline.<tool>`
  inside `execute`.

## Tests

```sh
cargo test -p inline-agent-driver-opencode
```

- Unit tests: event mapper, catalog, SSE decoding, tool server.
- `tests/fake_service.rs`, `tests/fake_paths.rs`: full turns and edge paths against an
  in-process fake of the service API.
- Opt-in, against a real OpenCode at `INLINE_OPENCODE_EXECUTABLE` (required by
  `live_lab` and `service_surface`; `live_opencode` falls back to `opencode` on PATH). Isolate the service with
  `XDG_STATE_HOME`, `XDG_DATA_HOME` and `XDG_CONFIG_HOME`:

```sh
# Live qualification; model from INLINE_OPENCODE_MODEL (provider/id)
INLINE_OPENCODE_LIVE=1 cargo test -p inline-agent-driver-opencode --test live_opencode -- --ignored --nocapture
# Approvals, steer/queue, interrupt, tools, questions, sub-agents, fork, undo, restart
INLINE_OPENCODE_LIVE=1 cargo test -p inline-agent-driver-opencode --test live_lab -- --ignored --nocapture
# No model: version gate, every route in the service's OpenAPI document, session handshake
# (CI runs it on latest and the floor; INLINE_OPENCODE_OPENAPI_OUT saves the document)
INLINE_OPENCODE_SURFACE=1 INLINE_OPENCODE_EXECUTABLE=/path/to/opencode \
  cargo test -p inline-agent-driver-opencode --test service_surface -- --ignored
```
