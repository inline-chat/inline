# Inline MCP Events

The API owns durable event subscriptions (`src/modules/mcpEvents/`) and delivers changes from Inline's update journals plus a separate encrypted reaction log. The MCP service (`packages/mcp`) authenticates each request and proxies `events/list`, `events/subscribe` and `events/unsubscribe` to the internal `POST /oauth/mcp-events` (MCP shared secret + the caller's OAuth access token). It stores no subscription state. Stateless MCP `2026-07-28` clients can call these without an HTTP session; legacy Streamable HTTP sessions still work.

## Contract

- Delivery mode: webhook only. Selectors take an authorized `chatId` or `spaceId` (decimal strings). `message.created`/`message.updated` accept `excludeSelf: true`. Nothing grants access beyond the current OAuth grant.
- Response: `id`, `cursor`, `truncated`, `refreshBefore` (ISO). Renew with the same event/arguments/callback before `refreshBefore`.
- Lease: default 5 min; `ttlMs: null` or larger values cap at 1 day. Per grant: 64 active, 1,024 retained identities. Expired identities are kept 24 h, then purged.
- No cursor: an existing identity keeps its acknowledged position; a new one starts at the tail. Cursors are bound to grant, selector and journal bucket.
- Unsubscribe: same event, arguments and callback URL, `delivery: { "mode": "webhook", "url": "..." }`, no secret. Idempotent (`{}` if absent). Unsubscribe, expiry, revocation or lost access stops delivery.

```json
{
  "method": "events/subscribe",
  "params": {
    "name": "message.created",
    "arguments": { "chatId": "123", "excludeSelf": true },
    "delivery": { "mode": "webhook", "url": "https://host.example.com/inline-callback", "secret": "whsec_<base64-signing-key>" },
    "cursor": "<opaque-replay-cursor>",
    "ttlMs": 300000
  }
}
```

## Catalog

18 events, plus 2 reaction events when `MCP_REACTION_EVENTS_ENABLED=true` (`src/modules/mcpEvents/catalog.ts`):

- Messages: `message.created`, `message.updated`, `message.deleted`, `message.attachments.updated`, `message.history.cleared`, `message.acknowledgement.updated`.
- Chats: `chat.created`, `chat.updated`, `chat.visibility.updated`, `chat.moved`, `chat.participants.updated`, `chat.pins.updated`.
- Reactions: `reaction.added`, `reaction.removed`.
- Personal: `dialog.updated` (connected user's state for one chat).
- Spaces: `space.members.updated`, `space.profile.updated`, `space.settings.updated`, `space.history.cleared`.
- `inline.update`: all journaled chat or space changes for one resource (excludes reactions).

Not covered: typing, presence. Deletion or lost access stops delivery without a terminal callback. `chat.created` follows the journal's `newChat` marker, which also fires on refreshes, so it does not prove a new chat.

## Delivery

- Headers: Standard Webhooks (`webhook-id`, `webhook-timestamp`, `webhook-signature`) plus `x-mcp-subscription-id`. Subscribing requires a signed challenge echo. Targets must be public HTTPS; the resolved address is pinned, redirects refused.
- Body: `eventId`, `name`, `timestamp`, opaque `cursor`, reference-only `data` (e.g. `{ "kind": "newMessage", "chatId": "123", "messageId": "456" }`). No message text or credentials; read current state with `messages.context`.
- 2xx advances the watermark (after a fresh authorization check). 410/413 drop that occurrence. Other failures retry with backoff (honoring `Retry-After` on 429/503), up to 12 attempts; renewal reactivates an exhausted identity and keeps the pending occurrence and its backoff.
- Signing-key rotation accepts the previous key for 1 minute.
- At-least-once. Consumers dedupe `eventId` and keep their last cursor.
- Workers claim with `SKIP LOCKED`, leases and generation fences, so any API process can deliver. A retention gap pauses the subscription; renewal returns `truncated: true` with a fresh cursor, and the consumer must re-read current state.
- MCP-only internal methods: `events/cursor` (capture a watermark before asking a question) and `events/status` (active monitoring for a thread).

## Reaction events

- Arguments: `{ chatId, messageId?, emoji?, excludeSelf? }`. `emoji` matches exactly (variation selectors, skin tone). Requires `messages:read` and chat access.
- `data`: `{ "kind": "reaction" | "reactionDeleted", chatId, messageId, userId, emoji }`. Timestamps are the transition time.
- Capture (`src/db/models/mcpReactionEvents.ts`): every real add/remove increments `chats.mcp_reaction_seq` and appends an encrypted row in the same transaction, regardless of subscriptions or the flag. Duplicate adds and absent removes don't advance it. Every reaction writer must go through this path, including legacy HTTP.
- Ordering is per chat only; reaction cursors and message cursors are not interchangeable.
- Retention 24 h; cleanup deletes up to 1,000 rows per minute, so backlog can extend it. Gaps pause delivery as above.
- Clearing history or deleting an account does not emit per-reaction removals; chat deletion cascades the log.
- Disabling the flag hides the events, blocks new registrations and fences in-flight callbacks. Before deploying any writer without capture, disable the flag everywhere and retire reaction subscriptions afterwards.

## Consultation flow (MCP tools)

- `conversations.ask` creates a private thread, captures a `message.created` cursor before sending one question, and returns subscription arguments + cursor. `questionStatus` is `sent`, `not_sent` or `unknown`; never auto-retry `unknown`.
- If the host can't pass a cursor: subscribe first, then one `messages.context` read anchored at the question `messageId` (`before: 0`, `after: 50`, `includeAnchor: false`, `content: all`) to catch earlier replies. Dedupe by message ID and event ID. Do not poll.
- `conversations.open` returns recent history, participants and subscription status as data. The `inline://chat/{chatId}` JSON resource is enabled; HTML app views are disabled.
- `events/status` reflects the grant and thread, not which ChatGPT task owns the subscription.

## Validation and release

- Build `packages/protocol`, `packages/oauth-core`, `packages/sdk`, then `packages/mcp`. Run the server PostgreSQL tests for `src/modules/mcpEvents` and the core MCP suite.
- Deploy the API (migration and worker) first, then the matching MCP image. Real host continuation needs signed-in acceptance testing; see OpenAI's [MCP Events documentation](https://developers.openai.com/plugins/build/mcp-events).
