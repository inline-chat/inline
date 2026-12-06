# @inline-openclaw/inline

OpenClaw channel plugin for interacting with an OpenClaw agent via **Inline**.

Status: **beta** (solid foundation; expect iteration).

Quick setup guide: [docs/openclaw-setup.md](docs/openclaw-setup.md).
Create bot/token guide: [docs/create-inline-bot.md](docs/create-inline-bot.md).

Supports:

- Inline DMs (`ChatType=direct`)
- Inline chats as conversations (`ChatType=group`)
- Message replies: OpenClaw `replyToId` is mapped to Inline `replyToMsgId` (message id).
- Inline reply threads: tools can create and reply in real Inline reply-thread chats.
- Inline media upload/send for images, videos, and documents from `mediaUrl` payloads.
- Native-style file upload action via `upload-file`.
- Native-style file download action via `download-file`.
- Inline message forwarding via `forward`/`forwardMessages` message tool actions.
- Inline compose indicators via `typing`, `stop-typing`, upload-state actions, and `recording-voice`.
- Emoji reactions via message tool actions (`react`, `reactions`).
- Reaction events on bot-authored messages are surfaced back to the agent as inbound context.
- Message widgets: sandboxed HTML inside a message, from OpenClaw's `show_widget` or an inline `<iframe>` block. See Message Widgets below.

Reply-thread behavior:

- Reply threads are **Auto** or **On**, per chat, DMs included. Auto is the default: answers stay in the chat, and when someone asks for a thread the agent opens one with `thread-create`. On answers each top-level message in a reply thread.
- On is set per chat only: `/threads on`, the agent settings, `inline_reply_threads`, or `groups.<chatId>.replyThreadMode`. A bot-wide value is ignored, so a new chat's first message never gets a thread.
- `thread-create` creates a top-level Inline thread when called with participants or `spaceId`, and creates a real Inline reply thread when called with a parent chat target or anchor. `thread-reply` sends into the child reply-thread chat id returned by reply-thread creation.
- Inbound reply-thread messages use the parent chat as the base conversation target and the child reply-thread chat id as `MessageThreadId`.
- Threads the bot follows continue without a mention. A thread's first message decides who follows; a bot mentioned later answers once without following.
- Authorized users can run `/follow` in a group or reply thread to keep eligible unmentioned activity relevant, and `/unfollow` to explicitly opt out.

## Upgrading to 1.0

Breaking changes in 1.0. The behavior changes match the rules Hermes 1.0 follows; see [How bots behave](https://inline.chat/docs/openclaw).

- **OpenClaw `2026.11.1` or newer is required.** 1.0 uses the host's async SDK APIs, which older hosts don't have, and drops the synchronous ones that OpenClaw removes in January 2027. Stay on `0.0.72` for older hosts.
- **`/threadreply` is now `/threads`**, with `auto`, `on`, `reset`, and `status`, and it works in DMs.
- **`replyThreadMode` is Auto or On, per chat.** On a chat, `thread` reads as `on` and `main` as `auto`. A bot-wide or `groups."*"` On is ignored with a startup warning; run `/threads on` in each chat that should use threads.
- **Words no longer open a thread.** The agent understands the request and opens one.
- **Writing in a thread no longer makes the bot stick to it.** Only following does. Threads that relied on it need `/follow` or a mention.
- **Replies to the bot wake it by default.** Set `replyToBotWithoutMention: false` for the old behavior.
- **Answers quote only a bot that asked** by mention or addressed command, so the answer reaches it. People get plain answers. Another bot's reply to this bot wakes it, needs no answer, and isn't quoted; another round takes a new mention.
- **A command no bot claimed is ignored.** Several bots offering `/status` with nothing naming one means none of them runs it.
- **Someone added to a thread under the bot's DM keeps group rules** and their own session, so the DM's context never reaches them.
- **Messages sent while the gateway was down aren't answered.** Messages and button, form, or widget actions recorded more than 60 seconds before the gateway started don't wake the agent on replay. Locally accepted requests still recover after a restart. Set `dropPendingOnColdBoot: false` to answer them.
- **Each chat's Output setting decides how work appears.** An explicit thread choice overrides the bot choice; with neither set, Detailed. Detailed shows one progress message per stretch of work and a separate answer. Friendly shows Working, then the answer. `experimentalAgentActivity` and the `streaming.mode: "progress"` card no longer apply. For example, `inline bots settings --bot-user-id 42 --output-mode friendly` selects Friendly for bot 42. Pass `default` to clear the selection, or add `--chat-id <id>` to change it for one chat.

## Install

`1.0` supports OpenClaw `2026.11.1` and newer with no upper version cap.
Install the plugin version for your OpenClaw release line. The stable release is `0.0.72`. To opt into the 1.0 alpha, use the exact install below.

| OpenClaw line | Inline plugin | Exact install |
| --- | --- | --- |
| `2026.11.1` and newer | `1.0.0-alpha.6` | `openclaw plugins install npm:@inline-openclaw/inline@1.0.0-alpha.6 --force --accept-capabilities` |
| `2026.8.2` through `2026.10.x` | `0.0.72` | `openclaw plugins install npm:@inline-openclaw/inline@0.0.72 --force --accept-capabilities` |
| `2026.7.x` (`>=2026.7.1`) | `0.0.63` | `openclaw plugins install @inline-openclaw/inline@0.0.63 --force` |
| `2026.6.x` (`>=2026.6.11`, including extended-stable `2026.6.34`) | `0.0.63` | `openclaw plugins install @inline-openclaw/inline@0.0.63 --force` |

The minimum supported host for 1.0 is `2026.11.1`. Newer host versions are not
blocked by package metadata. OpenClaw 2026.9.3 and newer require Node 24.16+
on the 24.x line or Node 26.1+; Node 26 is recommended.

## Compatibility

| Plugin version | OpenClaw host | Inline realtime SDK | Status | Notes |
| --- | --- | --- | --- | --- |
| `1.0.0-alpha.6` | `>=2026.11.1` | `0.0.29` | Prerelease | Menus and agent settings work when the host sets no default model (OpenClaw `2026.12.1`). Public chats stay closed to members without public-chat access, and tools read only what the requester can read. Name lookups skip ids past the server's integer limit. Protocol `0.0.19` and SDK `0.0.29` releases come first; `1.0.0-alpha.5` was tagged but never published. |
| `1.0.0-alpha.4` | `>=2026.11.1` | `0.0.28` | Previous | Friendly updates post as quiet messages above the answer, and other agents' progress stays out of the agent's context. Agent settings answer in time on OpenClaw `2026.11.8`. |
| `1.0.0-alpha.3` | `>=2026.11.1` | `0.0.26` | Previous | Chat-scoped user updates preserve ordering while independent chats continue receiving messages. |
| `1.0.0-alpha.2` | `>=2026.11.1` | `0.0.24` | Previous | Detailed and Friendly output modes; an authorized `/stop` retires queued input. Protocol `0.0.16` and SDK `0.0.24` releases come first. |
| `1.0.0-alpha.1` | `>=2026.11.1` | `0.0.22` | Previous | First major. Async host SDK and `MessagePresentation` only; see Upgrading to 1.0. Carries widget calls and submitted forms, so the protocol `0.0.14` and SDK `0.0.22` releases come first. |
| `0.0.72` | `>=2026.8.2` | `0.0.19` | Stable | Last line for OpenClaw `2026.8.2`–`2026.10.x`; 1.0 requires `2026.11.1`. Loads on OpenClaw `2026.10.5` and newer, which removed `readJsonFileWithFallback`; `0.0.71` and older fail to register the channel there. Matches `toolsBySender` on numeric sender ids only. |

### Release 1.0.0-alpha.6

- Menus, `/think` and agent settings work when the host configures no default model, which OpenClaw `2026.12.1` no longer supplies.
- Public chats stay closed to members without public-chat access. Tools read and forward only what the requester can read, act only through the turn's account, and approvals show the whole command.
- Name lookups use one `GET_USERS` call before history loads, and skip ids or `@digits` past the server's safe-integer limit instead of failing the page.
- Agent settings open the dashboard with a one-time Control UI login, and bot commands publish argument hints from their typed arguments.
- Needs protocol `0.0.19` and realtime SDK `0.0.29`. `1.0.0-alpha.5` was tagged but never published: it imported an SDK change that wasn't released yet.

### Release 1.0.0-alpha.2

- Work shows in Detailed or Friendly output mode, chosen per chat in Inline's agent settings.
- An authorized `/stop` also retires input that was queued before its metadata loaded.

### Release 1.0.0-alpha.1

- Requires OpenClaw `2026.11.1` and uses only its async SDK APIs and `MessagePresentation` buttons, ahead of the January 2027 removals.
- Quiet by default: Working in the header, then the answer. `streaming.mode: "progress"` keeps a progress card, which names work as "Running a command" and shows command text only when `commandText` is `raw`.
- Approval cards show what is being approved and the buttons. Once answered they read "✅ Allowed once by Mo", "❌ Denied" or "⌛ Approval expired" above the command.
- `/approve` and `/stop` work while the run they act on is still going. An approval asked in the approver's own DM stays in that DM without a "sent to your DM" notice.
- Shorter notices: "Allowed once.", "Waiting for approval in your DM.", "⚠️ Couldn't answer that. Try again.", and `/model` and `/think` show the current value above their buttons.
- Chat settings changed with `/threads`, `inline_reply_threads` or the settings sheet apply to the next message without a restart.
- A bot's hand-back gets no error or "couldn't reply" notice when the agent stays silent. Parent-chat history marks messages the bot already answered in a reply thread.
- Tools share the monitor's connection instead of opening their own. Sends retry rate limits once the server says when.
- Service messages, such as a linked thread, no longer wake the bot. Each reply thread keeps one session.
- Agent `read` and `search` work from runtimes that call OpenClaw tools over MCP, such as Claude Code.
- Agents can show `show_widget` message widgets; widget calls and submitted forms come back as agent turns. Needs protocol `0.0.14` and realtime SDK `0.0.22`.

### Release 0.0.72

- Loads on OpenClaw `2026.10.5` and newer. That host removed `readJsonFileWithFallback` from `plugin-sdk/json-store`, so `0.0.71` fails to register the Inline channel there; the plugin now reads its reply-thread route files itself.
- Matches group `toolsBySender` policies on the sender's numeric Inline user id only. Groups that still key senders by name, username or phone get no tools until those keys are replaced, and the gateway warns at startup.
- Supports current keyed agent settings.
- The installed-host admission check now imports the channel entry against the host, so a removed SDK export fails CI instead of passing `plugins list`.

### Release 0.0.71

- Adds opt-in quiet agent activity timelines and removes the obsolete client-side bot-account cap.
- Includes the expanded authorized chat-history protocol, current resource loading, and voice-room schemas through realtime SDK `0.0.19`.

- Reports supported host installation provenance and timestamps in `/inline_version` without exposing package specs or filesystem paths.
- Diagnoses only active reconnect loops instead of treating the lifetime reconnect count as current failure evidence.
- Keeps SDK recovery scheduling, bucket retirement, and discovery retry observable without leaving a sticky channel error after autonomous recovery.
- Uses inherited backend chat access for bot presence in authorized DM and Space reply threads.
- Carries forward native reply suppression, September approvals, cancellation-safe shutdown, and realtime SDK `0.0.19` recovery behavior.
- Tests the extracted package against released hosts and checks that the bundled SDK matches the validated build.

The CI host matrix runs on `2026.11.1` and npm `latest`.
To check an installed host locally after building the SDK:

```sh
bun run --cwd plugins/openclaw check:host /path/to/node_modules/openclaw
```

To install this release from npm:

```sh
openclaw plugins install npm:@inline-openclaw/inline@1.0.0-alpha.6 --force --accept-capabilities
```

If the plugin is already installed, update in place:

```sh
openclaw gateway stop
openclaw plugins update inline --accept-capabilities
openclaw gateway start
openclaw plugins list
openclaw plugins inspect inline --json
openclaw channels status --channel inline --probe --json
openclaw message send --channel inline --target chat:123 --message "Inline smoke test" --dry-run
```

On OpenClaw 2026.11.1 and newer, an exact install keeps its version pin.
Use `openclaw plugins update inline --dry-run` to inspect the selection. To
switch to stable updates, use `openclaw plugins update @inline-openclaw/inline@latest --accept-capabilities`
for the update step. Keep older hosts on their compatible pin. Run each command
with the same `--profile <name>` if using a named profile. For a foreground
gateway, stop and relaunch that process.

An OpenClaw owner can also try `/inline_update` in Inline. When the host
requires exclusive access, finish active turns and use the offline steps above.

Installed skills are published to Inline for Skilled Agent selection on gateway
start and whenever OpenClaw emits `skill_changed`. Any authorized bot user can
run `/inline_sync` to force an immediate command-and-skill catalog republish,
then open or reopen Inline's Skilled Agent editor to load it. `/inline_version`
shows the loaded plugin/OpenClaw versions, safe install source and timestamps
when OpenClaw provides them, and the last in-process catalog-sync result. These
commands never print tokens, paths, package specs, or raw configuration.

After updating, verify that `openclaw plugins list` shows `inline`, `openclaw channels status --channel inline --probe --json` reports Inline configured/running, and `openclaw plugins inspect inline --json` reports the expected package version.

From a local checkout (dev):

```sh
cd /path/to/inline/openclaw
bun run build
npm pack --ignore-scripts --pack-destination /tmp
openclaw plugins install npm-pack:/tmp/inline-openclaw-inline-<version>.tgz --force --accept-capabilities
```

## Configure

Channel config lives under `channels.inline` (supports account settings, block streaming/chunking, and group tool policy).

Plugin id is `inline` (for `plugins.entries.*`).
If you enable explicitly, use:

```yaml
plugins:
  entries:
    inline:
      enabled: true
```

Minimal setup (token field only):

```yaml
channels:
  inline:
    enabled: true
    token: "<INLINE_BOT_TOKEN>"
```

You can also leave `token` unset and provide `INLINE_TOKEN` in the gateway environment.
`INLINE_BOT_TOKEN` is accepted as a compatibility alias.

`baseUrl` defaults to `https://api.inline.chat`.
`dmPolicy` defaults to `pairing` (recommended starting point).
`defaultTo` is optional and gives outbound sends a fallback target when no explicit target is supplied.
`groupPolicy` defaults to `"open"`, and `requireMention` defaults to `true`, so group chats are broadly available but only explicit mentions wake the bot unless configured otherwise.

### Who can talk to the bot?

Use these settings together:

| Area | Setting | Meaning |
| --- | --- | --- |
| DMs | `dmPolicy: "pairing"` | Users can request access; allowlisted users are accepted. This is the default. |
| DMs | `dmPolicy: "allowlist"` + `allowFrom` | Only listed Inline user ids can DM the bot. |
| DMs | `dmPolicy: "open"` + `allowFrom: ["*"]` | Any Inline user can DM the bot. Use only for public/demo bots. |
| DMs | `dmPolicy: "disabled"` | DM messages are ignored. |
| Groups | `groupPolicy: "open"` | Any group chat can reach the bot; this is the default. `requireMention` also defaults to `true`, so ambient messages do not wake it. |
| Groups | `groupPolicy: "allowlist"` + `groups` | Only listed group chat ids can reach the bot. Setup keeps `requireMention: true` unless explicitly overridden. |
| Groups | `groupPolicy: "disabled"` | Group messages are ignored. |
| Group senders | `groupAllowFrom` or `groups.<chat>.allowFrom` | Optional sender allowlist inside allowed groups. Per-group entries override the account-wide list for that group. Leave empty to allow any sender in an allowed group. |

Accepted Inline user ids: `123`, `user:123`, `inline:123`, or `inline:user:123`.
Accepted group ids: `123`, `chat:123`, `inline:123`, or `*`.

Example:

```yaml
channels:
  inline:
    enabled: true
    baseUrl: "https://api.inline.chat"
    token: "<INLINE_BOT_TOKEN>"
    defaultTo: "chat:123" # optional fallback for outbound sends without --target

    # DMs:
    dmPolicy: "pairing" # pairing|allowlist|open|disabled
    allowFrom:
      - "inline:123" # or "user:123" or just "123"

    # Native exec/plugin approvals:
    execApprovals:
      enabled: "auto" # auto|true|false
      approvers:
        - "user:123" # Inline user ids only; chat ids are not approvers
      target: "dm" # dm|channel|both

    # Group threads/chats:
    groupPolicy: "open" # open|allowlist|disabled; default open
    groupAllowFrom:
      - "inline:123" # or "user:123" or just "123"
    requireMention: true # optional: default is true
    replyToBotWithoutMention: true # default true; false requires a mention on replies to the bot
    dropPendingOnColdBoot: true # default true; false answers messages sent while the gateway was down
    replyThreadRequireExplicitMention: false # optional, default false; threads the bot follows continue without @mention
    replyThreadParentHistoryLimit: 10 # optional, default 10; set 0 to disable parent-chat context before the anchor

    # Inbound context history (used to build richer thread context for the agent):
    historyLimit: 50      # group chats
    dmHistoryLimit: 6     # direct messages

    # Streaming + chunking:
    mediaMaxMb: 20
    debounceMs: 1200 # optional: coalesce rapid same-sender Inline messages; global alternative: messages.inbound.byChannel.inline
    voiceTranscriptWaitMs: 8000 # wait for Inline's voice auto-transcript edit before falling back to audio STT; set 0 to disable
    blockStreaming: true
    streamViaEditMessage: true # optional: paragraph-level text streaming via send+edit fallback; off by default
    chunkMode: "newline" # length|newline
    blockStreamingCoalesce:
      minChars: 600
      idleMs: 700
      maxChars: 2200

    # Group-level tool policy (for agent tool access in group sessions):
    groups:
      "88":
        requireMention: false
        replyThreadMode: "on" # auto|on, per chat only; DMs use their chat id here too
        replyThreadRequireExplicitMention: true
        replyThreadParentHistoryLimit: 2
        allowFrom:
          - "42"
        tools:
          allow: ["message", "web.search"]
        toolsBySender:
          "42": # numeric Inline user ID only
            allow: ["message"]
```

`toolsBySender` keys must be the sender's numeric Inline user ID (`42`, `user:42` or `inline:42`), or `*` for every sender. Ask the user to send `/whoami` to see their ID. Display names, usernames and phone numbers never match, because a sender can change them; for example, user 99 renaming themself "42" does not get user 42's tools. The gateway logs a warning at startup for each such key, and a group that has one gets no tools at all until the key is replaced by a user ID, so a restriction meant for a person never silently turns into the group default. A sender without an ID entry gets the group's `toolsBySender."*"`, then the group's `tools`, then the same two from the `"*"` group.

Per-account override:

```yaml
channels:
  inline:
    accounts:
      work:
        token: "<INLINE_BOT_TOKEN>"
        defaultTo: "user:123"
```

Reply behavior summary:

- Policy is evaluated in three ordered stages: **access**, then **wake**, then **delivery**. Access checks the chat and sender allowlists and is always a hard gate; an `@mention`, reply, callback, or command never grants access to a blocked chat or actor. Wake decides whether an allowed group turn should invoke the agent. Delivery decides whether the accepted reply stays in the parent chat or an existing/new reply thread.
- `replyToId` is always an Inline message id.
- Inline reply threads are separate and use OpenClaw `threadId`.
- In an Inline chat or DM, authorized users can run `/threads` to choose the chat's mode with buttons, or `/threads auto|on|reset|status`. Inside a reply thread it applies to the chat the thread hangs off. The agent's `inline_reply_threads` tool does the same for the OpenClaw owner.
- Authorized users can run `/follow` in an Inline group or reply thread to opt into eligible unmentioned activity waking OpenClaw. `/unfollow` explicitly opts that dialog out so server auto-follow heuristics do not turn it back on and suppresses follow wakes, including in `requireMention: false` rooms. Explicit mentions, replies to the bot, and authorized commands/callbacks remain available.
- Threads the bot follows continue without `@bot` unless the dialog is explicitly unfollowed. Having written in a thread doesn't make the bot follow it. Set `replyThreadRequireExplicitMention: true` if a chat should require `@bot` on every reply-thread message.
- In an allowed group with `requireMention: true`, an explicit mention wakes the bot. Authorized callbacks/commands, replies to the bot and followed threads also wake it. Unmentioned turns that pass access remain non-responsive and may only contribute bounded history context.
- Leading mentions decide who a group message is for. If a message starts with mentions of other people or bots and this bot is not in that leading run, OpenClaw takes no turn, even if it is mentioned later in the text, the message replies to it, the thread is followed, or the room is `requireMention: false`. `@alice @bot compare` still addresses the bot.
- A reply is addressed to its author. A group reply to another person's or bot's message does not wake OpenClaw unless it mentions the bot, even in followed threads and `requireMention: false` rooms. Replying to your own earlier message is not treated as addressing someone else.
- Other bots wake OpenClaw by mentioning it, by a command addressed to it, or by replying to its message; their ambient messages stay context. In a chat set to On a bot is answered in place, because a thread would never reach it.
- An answer quotes a bot only when that bot asked by mention or addressed command. A bot's reply to this bot needs no answer and isn't quoted, so two bots can't wake each other without end. People get plain answers.
- `replyThreadParentHistoryLimit` defaults to `10`, so reply-thread turns include nearby parent-chat context before the anchor. Set it to `0` only when a chat should stay strictly thread-local.

If you set `dmPolicy: "open"`, set `allowFrom: ["*"]`.

## Message Widgets

Inline renders bot-sent HTML widgets inside a message. A widget is an `<iframe>` block in the Markdown text, on its own lines with blank lines around it, at most one per message:

```md
Revenue grew 18% this quarter.

<iframe title="Q3 revenue" id="revenue" height="420">
<div class="card">…HTML…</div>
</iframe>
```

- **`show_widget`.** On OpenClaw hosts with widget presenters, the plugin registers a current-channel presenter, so the core `show_widget` tool is offered in Inline chats and posts its HTML as one widget message in the current chat or reply thread. The title becomes the widget title and id. HTML containing `</iframe` is refused before sending, and Inline's own rejections (such as `vh` units or nested frames) come back to the agent as the tool error. Older hosts skip the presenter.
- **Inline blocks in replies.** The agent can also write the block directly to keep prose and a widget in one message. Outbound chunking never splits a widget and keeps one widget per message. Block streaming holds an unclosed widget back until its `</iframe>` arrives, and partial previews stop before it.
- **Widget calls.** A viewer's `inline.action(name, payload)` reaches the agent as an Inline widget call turn with the widget id, call name and JSON payload, labeled as untrusted viewer input. The reply is a new message, so the widget stays. The call name and payload need Inline realtime SDK 0.0.22 or later; with an older SDK the turn still names the widget.
- The model gets compact widget guidance (when to use one, sandbox limits, theme variables and the `inline.*` bridge) with Inline's formatting hints.

## Native Exec Approvals

Inline supports the same native approval flow as bundled chat providers. Configure `channels.inline.execApprovals.approvers` with Inline user ids, or leave it unset and use numeric IDs in `commands.ownerAllowFrom`. Accepted approver ids are `123`, `user:123`, `inline:123`, or `inline:user:123`; `chat:<id>` entries are ignored because group chats are not approvers.

`execApprovals.target` defaults to `dm`. Use `channel` or `both` only for trusted chats because approval messages include command details. Inline approval buttons send `/approve ...` callbacks, and OpenClaw clears the buttons after resolution or expiry.

## Outbound Target Semantics

For `message send`/plugin outbound sends:

- Use `openclaw message send --channel inline --target chat:<id> --message "..."`.
- If `channels.inline.defaultTo` is set, OpenClaw uses it when no explicit target is supplied. Named accounts can override it with `channels.inline.accounts.<account>.defaultTo`.
- Some OpenClaw CLI help text lists only built-in channel ids, but installed plugin channel ids such as `inline` are accepted.
- `chat:<id>` targets a chat id.
- `user:<id>` targets a user id (DM peer).
- `inline:user:<id>` and `inline:chat:<id>` are accepted and normalized.
- User directory IDs and `channels resolve --kind user` outputs are returned as `user:<id>` to keep DM targets explicit.
- Bare numeric ids are disambiguated against Inline directory data:
  - matches chat only -> sent as chat id
  - matches user only -> sent as user id
  - matches both -> rejected (use explicit `chat:` or `user:`)
  - matches neither -> treated as chat id (legacy behavior)

## Message Tool RPC Actions

The plugin exposes Inline RPC-backed actions through OpenClaw's `message` tool.
Most Inline RPC-backed actions use a numeric chat id via `to`, `chatId`, or `channelId`.
Direct DM sends can also target `user:<id>`.

- Sending: `send`, `sendAttachment`, `upload-file`, `forward`, `forwardMessages`
- Replying: `reply`, `thread-reply`
- Reactions: `react`, `reactions`
- Reading/searching/translating: `read`, `get-messages`, `getMessages`, `download-file`, `bot-commands`, `botCommands`, `peer-bot-commands`, `peerBotCommands`, `search`, `translate`, `translateMessages`
- Editing: `edit`
- Channels/threads: `channel-info`, `channel-edit`, `renameGroup`, `channel-list`, `channel-create`, `channel-delete`, `channel-move`, `thread-list`, `thread-create`
- Participants: `addParticipant`, `removeParticipant`, `kick`, `leaveGroup`, `member-info`, `invite-to-space`, `inviteToSpace`
- Message lifecycle: `delete`, `unsend`, `delete-attachment`, `deleteMessageAttachment`
- Message pins: `pin`, `unpin`, `list-pins`
- Space permissions: `permissions`

Inline reply-thread semantics:

- `read` supports latest reads plus `before`/`offsetId` for older history, `after` for newer history, and `messageId`/`anchorId` for around-window reads. In reply-thread turns it defaults to the current reply-thread chat when `to`/`chatId`/`threadId` is omitted.
- `get-messages`/`getMessages` fetches exact message ids from a target chat/user/reply thread and returns the same media-aware payloads as `read`/`search`.
- `download-file` downloads Inline message media or URL-preview images to a local temp path. Pass `mediaUrl`/`url` directly, or pass `messageId` with optional `mediaId`/`attachmentId`; inside an Inline turn it defaults to the current chat/thread and current message.
- `peer-bot-commands`/`bot-commands` reads Inline bot commands available in a target chat/user/reply thread. In reply-thread turns it can inspect inherited parent-chat bot commands.
- `channel-edit` can rename (`title`/`name`/`threadName`), update `emoji`, and change space-thread visibility with `isPublic` or `visibility: "public"|"private"`. Private visibility changes require `participant`/`participants`.
- `upload-file` is the native OpenClaw alias for `sendAttachment`; use `filePath`, `path`, `media`, `mediaUrl`, or `url` for the file/media source.
- Inline `buttons` rows support `callback_data` for callbacks and `copy_text`/`copyText` for client-side copy buttons. JSON `callback_data` can include `callbackToast` or `toast` for an immediate short acknowledgement when pressed.
- Agent-authored callback buttons use `agent:` action IDs. A press is acknowledged immediately and becomes a normal agent turn with the actor, chat, source message, interaction, action ID, and callback data. The normal response edits the source message; omitted buttons clear its old buttons and returned buttons replace them. Adapter-owned command, approval, thread, and model controls use `system:` IDs and keep their deterministic handlers.
- `thread-reply` expects `threadId` to be the child reply-thread chat id, while `to` stays the parent chat id.
- If `threadId` is missing, `thread-reply` can use the current reply-thread context or a saved route from `thread-create` when called with the parent chat target plus `parentMessageId`.
- Ordinary `send`, `reply`, and attachment actions inherit the current child when they target its parent; an unrelated explicit destination remains unrelated. Current supported OpenClaw hosts cannot validate and mirror an explicit child-to-parent escape reliably, so Inline rejects those flags when they request that ambiguous parent escape. Explicit unrelated destinations and explicit child targets remain supported.
- `thread-create` creates a top-level Inline thread when called without a parent target. Use `participant`/`participants` for a private thread, or `spaceId` with `isPublic: true` for a public space thread. If `spaceId` is present and no participants are supplied, Inline defaults `thread-create` to a public space thread.
- `thread-create` creates a real reply thread from a parent chat when `to`/`chatId`/`channelId` is supplied, or when an explicit `replyToId`/`messageId` anchor can be paired with the current channel context.
- `forward`/`forwardMessages` forwards one or more source `messageId`/`messageIds` to a destination `to`/`chatId`/`userId`. The source can be `from`/`source`/`fromChatId`/`fromUserId`; when omitted in an Inline conversation, it defaults to the current chat.
- `delete-attachment` removes a URL-preview attachment from a message authored by the current bot/user. Use `attachments[].id` from `read` or `search` as `attachmentId`.
- `pin`/`unpin` use `messageId` and default to the current Inline chat/thread when no target is passed; `list-pins` also defaults to the current chat/thread.
- `invite-to-space` invites one user per call into a space using `userId`/`user`/`participant`, `email`, or `phoneNumber`; pass `role: "admin"` for admin invites or omit it for a member invite.
- In Auto, when someone asks for a thread the agent calls `thread-create` on their message and the rest of its answer goes there.
- Parent typing stops before reply-thread handoff; subsequent typing, presence, and answers stay in the child. If required creation cannot be confirmed, Inline reports a short error in the parent without generating the answer there.
- Reply threads can be created from both DM and group parent chats. A first-level DM child stays that DM for its person: direct-message access policy and no mention needed, even though Inline encodes the child as a chat. Anyone else added to it keeps group rules and their own session. Session isolation follows OpenClaw’s `session.dmScope`; use `per-channel-peer` for separate sender transcripts. The host default `main` shares DM transcripts and is unsuitable when an untrusted participant can join a DM child.
- A message tool that creates a reply thread during a response moves subsequent visible typing, presence, and delivery to that child. The OpenClaw run and transcript keep the session in which the turn started; the next child message opens the child session. The adapter leaves final suppression to OpenClaw and does not discard a final merely because a tool sent something. Host dedupe varies by action, text, route, and streaming path; identical tool/final output can still repeat, and host streaming suppression can hide distinct text. No OpenClaw internals are patched. Any commentary already sent before creation remains in the parent.
- Saved thread routes are scoped to the parent message. A missing current-message route never selects an unrelated active thread, and an agent without its own active route cannot inherit another agent's route.
- Anchored creation reuses the server's existing child only for the same parent-message anchor. Inside a child, unanchored creation reuses that child; an explicit child-local anchor can create a nested Inline reply thread. Nested creation is a durable destination operation and does not move the current generated turn, so send nested content with `thread-reply` using the returned child id. This adapter only guarantees root-DM policy/session projection for first-level DM reply children; nested DM children remain an explicit advanced path.
- A repeated unanchored `thread-create` that still targets the stale parent during the same live handoff also reuses that handoff's child.
- During parent-to-child handoff, the exact source parent reply reference is stripped from stale-parent/implicit sends. Other references explicitly targeting the parent are rejected. Omitted destinations inherit the child, and explicitly targeted child-local numeric IDs are preserved even if they equal the parent's source ID. Numeric IDs alone cannot prove which chat an arbitrary reference came from.
- A mentioned Inline Agent specialization is retained with the saved reply-thread route, so later child follow-ups normally do not require another Agent mention. If local route state expires or is lost, mention the Agent again.
- Parent DM history is omitted for participants added only to its child. `inline_parent_context` also validates the trusted Inline requester against the actual parent DM peer, including explicit parent overrides. Group history and non-Inline operator tool access keep their existing bot-token access contract.
- Per-DM reply mode and parent-history limits are honored.
- Inline current-message media is attached like native channels. Reply-thread anchor media is summarized as context and is not promoted to current-message media on every child-thread turn.

You can gate action groups from config:

```yaml
channels:
  inline:
    reactionNotifications: own # off | own | all | allowlist
    reactionAllowlist:
      - "inline:123"
    actions:
      send: true
      reply: true
      reactions: true
      read: true
      search: true
      translate: true
      edit: true
      channels: true
      participants: true
      delete: true
      pins: true
      permissions: true
```

Named accounts can override the same `reactionNotifications` mode and `reactionAllowlist`.

## Extra Agent Tools

The plugin also registers dedicated tools outside the `message` action surface.

`inline_follow` reads or changes whether the bot follows an Inline group chat or reply thread.

- Actions: `status`, `follow`, `unfollow`; defaults to the current chat, or pass `to`/`chatId`
- Changes only this bot account's own follow state; direct messages are rejected
- Reports the `followMode` read back from Inline (`following`, `unfollowed`, or `default`) and fails when the readback does not match
- The running monitor refetches that chat before its next routing decision

`inline_reply_threads` reads or changes whether answers in the current chat go in reply threads, DMs included.

- Actions: `status`, `auto`, `on`, `reset`; applies to the current chat, or the chat a reply thread hangs off
- Reading is open; changing needs the OpenClaw owner. Anyone else authorized can use `/threads`

`inline_parent_context` fetches more parent-chat history for the current Inline reply-thread session when the automatic context window is not enough.

- Defaults to the current reply thread when invoked from one
- Optional inputs: `threadId`, `parentChatId`, `parentMessageId`, `beforeMessageId`, `afterMessageId`, `messageId`/`aroundMessageId`, `mode`, `limit`, `beforeLimit`, `afterLimit`, `includeAnchor`, `accountId`
- Supports `latest`, `older`, `newer`, and `around` history windows; the reply-thread default is an `around` window anchored to the parent/root message
- Returned messages are ordered oldest to newest and include media/entity summaries

`inline_members` handles space-member discovery:

- Optional input: `spaceId`/`space`; when omitted inside an Inline space chat or reply thread, the plugin infers the current space
- Optional filters: `query`, `userId`, `limit`, `accountId`
- Returned members include explicit DM targets like `user:123`

`inline_nudge` sends an Inline nudge to a chat or user target.

`inline_forward` forwards existing Inline message ids between chats or users.

`inline_bot_presence` updates the bot's on-screen body state in Inline without sending a chat message. Use `action: "get"` to inspect the current avatar/state for a chat or user target.

`inline_update_profile` updates the authenticated bot's Inline display name and/or profile photo. Use it only for explicit profile-setup requests.

`inline_bot_avatar` installs, replaces, or clears the bot's on-screen avatar. Set/install uses a local or remote `.zip` avatar package; clearing uses `action: "clear"` or `clear: true`. It is for avatar setup/removal, not mood or presence changes.

The plugin also registers `inline_bot_commands` for Inline bot command management (v1):

- `action: "get"` -> calls `getMyCommands`
- `action: "set"` -> calls `setMyCommands` with Inline Bot API `commands[]`
- `action: "delete"` -> calls `deleteMyCommands`
- Limits follow Inline Bot API: max `100` commands, `command` max `32`, `description` max `256`, charset `^[a-z0-9_]+$`

Bot command sync:

- On `gateway_start` and OpenClaw's `skill_changed` event, the plugin republishes bot commands and installed skills for each enabled/configured Inline account.
- Default commands include the same user-facing command set as bundled chat providers (for example: `/status`, `/model`, `/exec`, `/usage`, etc.).
- Inline also registers `/threads` to manage this chat's reply threads, `/follow` and `/unfollow` for explicit dialog relevance, `/inline_sync` for a manual catalog refresh, `/inline_version` for safe runtime/install information, and owner-only `/inline_update` for tracked plugin updates.
- Inline accepts `/command@botusername` when the suffix matches the active bot and ignores commands targeted at another bot, including in followed threads. A command the app attached to a bot (its leading command entity names that bot) is treated the same way: another bot's command is ignored, including `/stop`, and a command for this bot wakes it like a mention. A command several bots offer, typed without a name, goes to the bot you replied to or the one bot following the chat, else nobody.
- The plugin uses OpenClaw's command, skill command, and plugin command registries when available.
- Inline-owned `/follow`, `/unfollow`, `/threads`, `/inline_update`, `/inline_sync`, and `/inline_version` entries are preserved when a larger host command set is truncated to the Bot API's 100-command limit or retried after `BOT_COMMANDS_TOO_MUCH`; catalog sync logs how many entries were omitted.
- Disable startup sync globally with `commands.native: false`, or per-channel with `channels.inline.commands.native: false`. Disabled startup sync clears existing Inline bot commands for the affected account.
- Disable skill command inclusion with `commands.nativeSkills: false`, or per-channel with `channels.inline.commands.nativeSkills: false`.

Multi-account:

```yaml
channels:
  inline:
    accounts:
      default:
        baseUrl: "https://api.inline.chat"
        token: "<BOT_TOKEN_A>"
      work:
        baseUrl: "https://api.inline.chat"
        token: "<BOT_TOKEN_B>"
```

## Quick Troubleshooting

- `plugin not found: inline` / `plugins.entries.inline: plugin not found: inline`
  - Ensure the plugin is installed and discovered (`openclaw plugins list`).
- `doctor --fix` suggests Inline changes even though channel is healthy
  - Keep the plugin entry id as `inline`, then re-run `openclaw plugins list` and `openclaw channels status`.
- `Inline: SETUP / no token`
  - Ensure `channels.inline.token`, `INLINE_TOKEN`, or `INLINE_BOT_TOKEN` is set and plugin is updated (`openclaw plugins update inline`).
  - If using `dmPolicy: "open"`, ensure `allowFrom: ["*"]`.

### Agent activity presentation

While OpenClaw works on a turn, Inline shows **Working** instead of Typing, with or
without agent activity. Apps that don't support Working yet show Typing.

Each chat's **Output** setting in Inline decides how the work appears. The bot's
default applies unless a thread overrides it; bots with no setting use
**Detailed**. The plugin reads the setting at the start of each turn and caches it
for 30 seconds, so a change reaches a running gateway within that time.

- **Detailed**: one silent progress message per stretch of work. It opens as
  **Working**, with a live timer, and shows a row per tool call: commands with
  their output tail, exit code and duration, reads and searches folded into
  **Explored**, edits with their files, web lookups, plans, sub-agents and
  compaction. Before the answer, or a reply sent mid-turn, it closes to
  **Worked for 1m 4s** (**Failed after** or **Stopped after** from the host's
  explicit outcome), and later work starts a new message below. A person's new
  message mid-turn also closes it. Detailed uses this path whatever the
  `streaming` settings say, and never edit-streams the answer.
- **Friendly**: no progress message. Inline shows Working while OpenClaw works.
  The agent's own short updates between tool calls post as quiet messages (no
  notification or unread), then the answer. OpenClaw reports these updates
  for models that mark commentary, such as OpenAI's. Mid-turn replies and the
  answer arrive as ordinary messages, and the `streaming` settings apply as
  before.

In both modes, the `message` tool's sends, replies, reactions and polls in the
current chat get no progress row, since they show in the chat already. A
Detailed turn that only reacted or stayed silent leaves no "Worked for" line.
Other agents' progress messages reach the agent's history as their header only
("[agent progress] Worked for 1m 4s").

Progress rows use tool names and the agent's explicit descriptions as titles,
never command output. Tools OpenClaw hides from channel progress stay hidden.
Set `streaming.progress.commandText: "status"` to keep command text and output
out of the rows ("Ran a command"). Output tails and diffs are bounded, and values
that look like credentials are masked. Approval cards are unchanged in both
modes. `experimentalAgentActivity` is no longer used; the gateway logs a warning
if it is still set.

The integration emits `WORKING` (compose-action value `6`) through the existing
short-lived compose activity lifecycle for every turn and heartbeat run. The server
sends Typing to clients that haven't opted in to Working. Updated Inline Apple clients display
**Working** with a thin rotating arc in the toolbar.
