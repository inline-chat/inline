# Inline thread UI for ChatGPT

**Parked: disabled in the hosted MCP service** (`APP_VIEWS_ENABLED = false` in
`packages/mcp/src/server/mcp/server.ts`). Core tools, Events and JSON conversation snapshots
remain available. Known blocker: the real ChatGPT host replays stale `toolOutput` while
sending, rewinding or clearing the thread view. Don't enable it without a fix and real-host
acceptance.

A single React thread view bundled into a self-contained MCP Apps resource (all assets
embedded). No browser account token, direct Inline API connection, workspace sidebar or
persistent message database. `dist/index.js` exports `THREAD_RESOURCE_URI`,
`THREAD_RESOURCE_MIME_TYPE` and `THREAD_RESOURCE_HTML`; build this package before
`packages/mcp`.

```sh
bun run --cwd plugins/chatgpt/ui build
bun run --cwd plugins/chatgpt/ui typecheck
bun run --cwd plugins/chatgpt/ui test
bun run --cwd plugins/chatgpt/ui lint
bun run --cwd plugins/chatgpt/ui preview   # sample data, simulated host
```

## Tool boundary

- `conversations.open({ chatId })`: initial 50-message snapshot (`chat`, `details`,
  `participants`, `messages`, `nextOffsetId`, `capabilities: { canSend }`, optional
  `monitoring: { active, expiresAt }` from a live backend subscription). Also used for
  recent refreshes: every 15 s while visible and on focus.
- `messages.list({ chatId, limit: 50, offsetId })`: earlier history; at most 500 messages loaded.
- `messages.send({ chatId, text, replyToMsgId? })`: only a matching `ok: true` with a valid
  `messageId` clears the draft. Otherwise an unconfirmed-send fence persists so refresh or
  remount can't resend; up to 12 unresolved receipts, then sends block until the user resolves one.
- `ui/update-model-context`: only explicitly selected messages, at most 10 excerpts of
  1,200 characters, when the host advertises it.

## Invariants

- Every tool rechecks grants on the server; no send capability means read-only.
- Message text is escaped; only exact HTTPS links and HTTPS media render. No untrusted HTML
  or remote iframes. No reactions, editing, upload, typing or calls.
- Access denials and OAuth challenges clear messages, thread metadata, drafts and excerpts;
  content returns only after a fresh authorized read. Transient errors keep the last snapshot.
- Remembers at most 12 threads actually opened through the component; never lists all chats.
  Only thread references and unconfirmed drafts go into host widget state.
- If enabled, register the resource with `connectDomains: []`, `frameDomains: []`, and only
  Inline's verified media/avatar HTTPS origins in `resourceDomains`
  (`MCP_UI_RESOURCE_DOMAINS` in `packages/mcp`).

Host APIs: [MCP Apps quickstart](https://developers.openai.com/plugins/build/app-quickstart),
[ChatGPT reference](https://developers.openai.com/plugins/reference).
