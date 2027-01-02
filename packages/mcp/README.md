# @inline-chat/mcp

Inline's remote MCP server (Bun), deployed at `https://mcp.inline.chat`. It exposes Inline
tools, a JSON conversation snapshot resource and MCP Events, with OAuth proxied to the API
server. App views (thread UI, message cards, conversation mentions) are disabled
(`APP_VIEWS_ENABLED = false` in `src/server/mcp/server.ts`); their source is kept.

## Endpoints

| Path | Purpose |
| --- | --- |
| `GET\|POST\|DELETE /mcp/v2` | Current MCP endpoint. Use this for new clients. |
| `GET\|POST\|DELETE /mcp` | Deprecated legacy contract; still accepts `chatId \| userId` and older selector shapes. |
| `GET /health` | Health check. |
| `GET /.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource` | OAuth discovery. |
| `/oauth/register`, `/oauth/authorize[/…]`, `/oauth/token`, `/oauth/revoke` (and `/register`, `/authorize`, `/token`, `/revoke`) | Proxied to the API OAuth server (`https://api.inline.chat`; override with `createApp({ oauthProxyBaseUrl })`). |

Both MCP endpoints also accept stateless MCP `2026-07-28` POST requests, including
`server/discover` and `events/list`, `events/subscribe`, `events/unsubscribe`. The Events
catalog, delivery and replay rules are in [server/docs/mcp-events.md](../../server/docs/mcp-events.md).

## Tools

All conversation tools on `/mcp/v2` take a `chatId`, including DMs (a user ID is not a DM chat ID).

| Tool | Access | Purpose |
| --- | --- | --- |
| `account.me` | read | Current authorization, scopes and allowed spaces/DMs/home threads. |
| `account.profile` | read | Connected account `{ id, name?, email?, nickname? }` (`_meta["openai/profile"]`). |
| `spaces.list` | read | Spaces visible to the grant. |
| `people.search` | read | Find people by name, username or ID. |
| `conversations.list` | read | Find or page through chats (`query`, `kind`, `spaceId`, `unreadOnly`, `sort`, `includeSubthreads`, `afterChatId`). |
| `conversations.get` | read | One chat with direct participants and pinned message IDs. |
| `conversations.open` | read | Structured thread payload with recent history and `capabilities.canSend`. |
| `conversations.ask` | read/write | Create a private consultation, send one question and return an Events replay cursor. |
| `conversations.create` | write | New thread in a space or home threads. |
| `conversations.create_subthread` | write | Child thread of a conversation, or a message's reply thread with `parentMessageId`. |
| `messages.list` | read | Newest messages with sender, time and content filters; page with `nextOffsetId`. |
| `messages.get` | read | Up to 100 known message IDs. |
| `messages.context` | read | Window around an anchor message. |
| `messages.search` | read | Search within one chat (no global search). |
| `messages.unread` | read | Unread messages across approved conversations. |
| `messages.send` | write | Send Inline Markdown text. |
| `messages.send_media` | write | Send an uploaded photo, video or document. |
| `messages.send_batch` | write | Send ordered text/media items. |
| `messages.forward` | read/write | Forward up to 100 messages between chats. |
| `files.upload` | write | Upload from base64 or an HTTPS URL; returns a media ID. |
| `files.get` | read | File and media metadata for known message IDs. |

- Scopes: reads need `messages:read`; create, send and upload need `messages:write`; forwarding needs both; `spaces.list` needs `spaces:read`; `people.search` needs `messages:read` and `spaces:read`. Missing scopes return MCP authorization errors.
- A send that links someone who can't see the private thread (`[@Sam](inline://user?id=42)`) is held: nothing is sent, and the error says what to ask the user. `addMentionedUsers: true` adds them first.
- Time bounds are inclusive. `today`, `yesterday` and `YYYY-MM-DD` are UTC days; `2d ago` is rolling; epoch seconds and ISO timestamps are accepted.
- Results carry structured content, a JSON text fallback and canonical URIs: `inline://chat/{chatId}`, `inline://chat/{chatId}/message/{messageId}`, `inline://user/{userId}`.

## Resources

`inline://chat/{chatId}` returns an authorized JSON snapshot of recent text (at most 20
messages or 32 KiB). Reading it does not mark messages read. No `ui://` HTML resources are
registered.

## Auth

Clients authenticate with OAuth against the API server. The MCP server validates access
tokens by introspecting them at `https://api.inline.chat/oauth/introspect` and forwards
Events calls to the API's `/oauth/mcp-events`, both with `MCP_INTERNAL_SHARED_SECRET`, which
must match the API server's value. The MCP server stores no bearer tokens.

## Configuration

| Variable | Description |
| --- | --- |
| `PORT` | HTTP port (default `8791`). |
| `MCP_INTERNAL_SHARED_SECRET` | Shared secret for token introspection and Events. |
| `MCP_RATE_LIMIT_MCP_INIT_MAX`, `MCP_RATE_LIMIT_MCP_INIT_WINDOW_MS` | Initialize rate limit (default 30 per 60 s). |
| `MCP_RATE_LIMIT_MCP_REQUEST_MAX`, `MCP_RATE_LIMIT_MCP_REQUEST_WINDOW_MS` | Request rate limit (default 180 per 60 s). |
| `INLINE_MCP_REVISION` | Revision logged at startup; the Dockerfile sets it from the `SOURCE_COMMIT` build arg. |
| `MCP_UI_RESOURCE_DOMAINS` | Only used by the disabled app views. |

Issuer and API URLs are fixed to `mcp.inline.chat` and `api.inline.chat` in `src/server/config.ts`.
Only the issuer host is allowed, so local requests need a `Host: mcp.inline.chat` header.

## Develop

```sh
bun run --cwd packages/mcp dev         # watch mode on :8791
bun run --cwd packages/mcp typecheck
bun run --cwd packages/mcp lint
bun run --cwd packages/mcp test
bun run check:chatgpt-plugin           # from the root: build and run the compiled contract check
```

`check:chatgpt-plugin` runs `scripts/ci/check-chatgpt-plugin.mjs` over loopback HTTP with
synthetic OAuth and validates tools, resources and errors against the pinned MCP schema in
[scripts/ci/fixtures](../../scripts/ci/fixtures/mcp-2026-07-28/README.md). The `ChatGPT plugin`
workflow runs it in CI. Events persistence and delivery are tested in the server suite.

## Deploy

```sh
docker build -f packages/mcp/Dockerfile -t inline-mcp .   # from the repository root
docker run --rm -p 8791:8791 -e MCP_INTERNAL_SHARED_SECRET inline-mcp
curl -H "Host: mcp.inline.chat" http://127.0.0.1:8791/health
```

Production runs this Dockerfile on the Coolify app `inline mcp`. The app builds a pinned
`git_commit_sha`, so set it to the target commit before `coolify deploy uuid <app-uuid>`,
then confirm the deployment's commit and `/health`. Deploy any API changes it depends on first
(`server-deploy.yml`). Release checks and ChatGPT plugin publishing are in
[plugins/chatgpt/RELEASING.md](../../plugins/chatgpt/RELEASING.md).
