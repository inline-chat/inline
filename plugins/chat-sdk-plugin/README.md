# Inline Chat SDK plugin

`@inline-chat/chat-sdk` connects [Vercel Chat SDK](https://chat-sdk.dev/) to the
[Inline Bot API](https://inline.chat/docs/bot-api). Requires Node.js 20+ or Bun and
Chat SDK 4.40+. Releases are prereleases on the `alpha` tag.

## Install and use

```sh
bun add @inline-chat/chat-sdk@alpha chat @chat-adapter/state-redis
```

```ts
import { Chat } from "chat"
import { createRedisState } from "@chat-adapter/state-redis"
import { createInlineAdapter } from "@inline-chat/chat-sdk"

export const inline = createInlineAdapter({
  token: process.env.INLINE_BOT_TOKEN!,
  webhookSecret: process.env.INLINE_WEBHOOK_SECRET!,
})

export const bot = new Chat({
  userName: "helper",
  adapters: { inline },
  state: createRedisState(), // reads REDIS_URL
  dedupeTtlMs: 7 * 24 * 60 * 60 * 1000, // Inline retries failed deliveries
  fallbackStreamingPlaceholderText: null, // start streams with real text instead of "..."
})

bot.onNewMention(async (thread) => {
  await thread.subscribe()
  await thread.post("I'm listening.")
})
bot.onSubscribedMessage(async (thread, message) => thread.post(`You said: ${message.text}`))
bot.onDirectMessage(async (thread, message) => thread.post(`You said: ${message.text}`))
```

Webhook route (Next.js on Vercel, `app/api/webhooks/inline/route.ts`):

```ts
import { waitUntil } from "@vercel/functions"
import { bot } from "../../../../lib/bot"

export const POST = (request: Request) => bot.webhooks.inline(request, { waitUntil })
```

Register the endpoint once during deployment setup (the adapter never does this itself):

```ts
const res = await inline.client.setWebhook({
  url: "https://your-app.example/api/webhooks/inline",
  secret_token: process.env.INLINE_WEBHOOK_SECRET!,
  message_trigger: "all", // needed for subscribed follow-ups without a fresh mention
  allowed_updates: ["message", "edited_message", "message_action", "message_reaction"],
})
if (!res.ok) throw new Error(res.description)
```

- Use durable shared state (Redis) in production, one namespace per bot; memory state is for tests.
- Without `waitUntil` the handler awaits processing; Inline times out webhook delivery after 10 seconds.
- Keep the bot token and webhook secret server-side.

## Configuration

| Option | Required | Description |
| --- | --- | --- |
| `token` | Yes | Inline bot token. |
| `webhookSecret` | Yes | 1–256 bytes; must match `setWebhook.secret_token`. Requests without a matching `x-inline-bot-api-secret-token` header get 401. |
| `baseUrl` | No | Bot API base URL override. |
| `fetch` | No | Custom `fetch` implementation. |

The package reads no environment variables. The example uses `INLINE_BOT_TOKEN`,
`INLINE_WEBHOOK_SECRET` and `REDIS_URL` (for `@chat-adapter/state-redis`).

## Features

| Capability | Support |
| --- | --- |
| Mentions, subscribed follow-ups, DMs | Yes. Start DMs with `bot.thread(await inline.openDM(userId))`, not `bot.openDM`. |
| Slash commands | `onSlashCommand`; `/cmd@your_bot` supported, commands for other bots ignored. Register the menu with `inline.client.setMyCommands`. |
| Send, reply (quote), edit, delete, typing | Yes |
| Streaming | Chat SDK post/edit fallback |
| History, thread/channel info | Both directions, including `thread.allMessages` and `getParticipants()`; long threads take several requests |
| Reactions | Send/remove and added/removed events (opt in via `allowed_updates`) |
| Cards | Markdown text, tables, images, fields, sections, dividers, callback buttons (`onAction`), link buttons, `primary` and `danger` styles. Unsupported controls show their label as text; link buttons that do not fit become Markdown links |
| Files | Outbound `files`, and `attachments` that carry `data`: JPEG and PNG as photos, the rest as documents; inbound photo/video/document/voice with `fetchData()` |
| Markdown | Strings, `{ markdown }` and `{ ast }` use Inline Markdown; `{ raw }` sends literal text. `messageToMarkdown(message.raw)` reconstructs Inline Markdown from an incoming message. |
| Errors | Bot API failures throw `InlineApiError` (`code`, `description`); 429 throws Chat SDK `RateLimitError` with `retryAfterMs` |

- Thread IDs are `inline:chat:<chatId>` or `inline:user:<userId>`; message IDs append the native ID (`inline:chat:123:7`). Treat them as opaque.
- Each Inline conversation, including a native reply thread, is its own Chat SDK thread and channel.
- Slash commands, actions and reactions are deduplicated in shared state for seven days. This is duplicate suppression, not exactly-once delivery.
- `inline.client` exposes the typed Bot API client for anything else, such as native reply threads.

## Limitations

- No modals, advanced card controls, scheduled messages or native ephemeral messages.
- One file per message: further files follow as separate messages. If one of those fails, the rest are not sent and the failure is logged, not thrown. Editing cannot replace attachments.
- No chat discovery: the adapter works with known IDs and conversations delivered in updates, subject to bot access rules.
- The adapter does not register webhooks, set commands, poll or retry sends. It does retry failed edits.

## Development

From the repository root after `bun install`:

```sh
bun run --cwd plugins/chat-sdk-plugin typecheck
bun run --cwd plugins/chat-sdk-plugin lint
bun run --cwd plugins/chat-sdk-plugin test
bun run --cwd plugins/chat-sdk-plugin build
```

Tests run the real Chat SDK with memory state against a mock Bot API.
