# @inline-openclaw/inline

OpenClaw channel plugin that connects an OpenClaw agent to **Inline** DMs, chats and reply threads through an Inline bot token. Status: **beta**.

- Setup guide: [docs/openclaw-setup.md](docs/openclaw-setup.md)
- Create a bot and token: [docs/create-inline-bot.md](docs/create-inline-bot.md)
- How bots behave in Inline: [inline.chat/docs/openclaw](https://inline.chat/docs/openclaw)

## Requirements

- Plugin `1.0` needs OpenClaw `2026.11.1` or newer (no upper cap). Older hosts stay on `0.0.72`.
- OpenClaw 2026.9.3 and newer need Node 24.16+ on the 24.x line, or Node 26.1+ (recommended).

## Install

| OpenClaw line | Inline plugin | Exact install |
| --- | --- | --- |
| `2026.11.1` and newer | `1.0.0-alpha.6` | `openclaw plugins install npm:@inline-openclaw/inline@1.0.0-alpha.6 --force --accept-capabilities` |
| `2026.8.2` through `2026.10.x` | `0.0.72` | `openclaw plugins install npm:@inline-openclaw/inline@0.0.72 --force --accept-capabilities` |
| `2026.6.11` through `2026.7.x` | `0.0.63` | `openclaw plugins install @inline-openclaw/inline@0.0.63 --force` |

`0.0.72` is the current stable release; `1.0.0-alpha.6` is the 1.0 prerelease.

Update an existing install, then verify:

```sh
openclaw gateway stop
openclaw plugins update inline --accept-capabilities
openclaw gateway start
openclaw plugins inspect inline --json
openclaw channels status --channel inline --probe --json
```

- An exact install keeps its version pin. Preview with `openclaw plugins update inline --dry-run`; move a `1.0` install to the newest `1.0` build with `openclaw plugins update @inline-openclaw/inline@alpha --accept-capabilities`. `@latest` is the older `0.0.x` line and would downgrade it.
- Pass the same `--profile <name>` to every command when using a named profile.
- An OpenClaw owner can also run `/inline_update` in Inline.

From a local checkout:

```sh
cd plugins/openclaw
bun run build
npm pack --ignore-scripts --pack-destination /tmp
openclaw plugins install npm-pack:/tmp/inline-openclaw-inline-<version>.tgz --force --accept-capabilities
```

## Compatibility

| Plugin version | OpenClaw host | Inline realtime SDK | Status | Notes |
| --- | --- | --- | --- | --- |
| `1.0.0-alpha.6` | `>=2026.11.1` | `0.0.29` | Prerelease | Menus and agent settings work when the host sets no default model (OpenClaw `2026.12.1`). Public chats stay closed to members without public-chat access, and tools read only what the requester can read. Name lookups skip ids past the server's integer limit. Protocol `0.0.19` and SDK `0.0.29` releases come first; `1.0.0-alpha.5` was tagged but never published. |
| `1.0.0-alpha.4` | `>=2026.11.1` | `0.0.28` | Previous | Friendly updates post as quiet messages above the answer, and other agents' progress stays out of the agent's context. Agent settings answer in time on OpenClaw `2026.11.8`. |
| `1.0.0-alpha.3` | `>=2026.11.1` | `0.0.26` | Previous | Chat-scoped user updates preserve ordering while independent chats continue receiving messages. |
| `1.0.0-alpha.2` | `>=2026.11.1` | `0.0.24` | Previous | Detailed and Friendly output modes; an authorized `/stop` retires queued input. Protocol `0.0.16` and SDK `0.0.24` releases come first. |
| `1.0.0-alpha.1` | `>=2026.11.1` | `0.0.22` | Previous | First major. Async host SDK and `MessagePresentation` only; see Upgrading to 1.0. Carries widget calls and submitted forms, so the protocol `0.0.14` and SDK `0.0.22` releases come first. |
| `0.0.72` | `>=2026.8.2` | `0.0.19` | Stable | Last line for OpenClaw `2026.8.2`–`2026.10.x`; 1.0 requires `2026.11.1`. Loads on OpenClaw `2026.10.5` and newer, which removed `readJsonFileWithFallback`; `0.0.71` and older fail to register the channel there. Matches `toolsBySender` on numeric sender ids only. |

Check an installed host locally: `bun run --cwd plugins/openclaw check:host /path/to/node_modules/openclaw`.

## Upgrading to 1.0

- Requires OpenClaw `2026.11.1`+.
- `/threadreply` is now `/threads` (`auto`, `on`, `reset`, `status`) and works in DMs.
- `replyThreadMode` is `auto` or `on`, per chat only (`thread` reads as `on`, `main` as `auto`). A bot-wide or `groups."*"` On is ignored with a startup warning.
- Words no longer open a thread, and writing in a thread no longer makes the bot follow it. Use `/follow` or a mention.
- Replies to the bot wake it (`replyToBotWithoutMention: false` restores the old behavior).
- Messages sent while the gateway was down are not answered (`dropPendingOnColdBoot: false` answers them).
- Each chat's Output setting replaces `experimentalAgentActivity` and the `streaming.mode: "progress"` card.

## Configure

Plugin id is `inline` (`plugins.entries.inline.enabled: true`). Channel config lives under `channels.inline`; named accounts under `channels.inline.accounts.<id>` accept the same keys.

```yaml
channels:
  inline:
    enabled: true
    token: "<INLINE_BOT_TOKEN>"
```

Instead of `token`, set `INLINE_TOKEN` (or the alias `INLINE_BOT_TOKEN`) in the gateway environment; env tokens apply to the default account only. `tokenFile` and secret references are also accepted.

`groupPolicy` defaults to `"open"`, and `requireMention` defaults to `true`, so any group can reach the bot but only explicit mentions, replies, commands and followed threads wake it.

### Access

| Setting | Values | Default | Meaning |
| --- | --- | --- | --- |
| `dmPolicy` | `pairing`, `allowlist`, `open`, `disabled` | `pairing` | Who can DM the bot. `open` requires `allowFrom: ["*"]`. |
| `allowFrom` | user ids | | DM allowlist. |
| `groupPolicy` | `open`, `allowlist`, `disabled` | `open` | Which group chats can reach the bot; `allowlist` uses `groups`. |
| `groupAllowFrom` | user ids | | Sender allowlist inside allowed groups; `groups.<chatId>.allowFrom` overrides it per chat. |
| `groups.<chatId>` | object | | Per-chat `requireMention`, `replyThreadMode`, `replyThreadRequireExplicitMention`, `replyThreadParentHistoryLimit`, `allowFrom`, `systemPrompt`, `tools`, `toolsBySender`. `*` matches every chat. |

User ids: `123`, `user:123`, `inline:123` or `inline:user:123`. Chat ids: `123`, `chat:123`, `inline:123` or `*`.

`toolsBySender` keys must be numeric user ids (or `*`); names, usernames and phone numbers never match, and a group with such a key gets no tools until it is fixed. Users can send `/whoami` to see their id.

### Behavior and delivery

| Key | Default | Meaning |
| --- | --- | --- |
| `baseUrl` | `https://api.inline.chat` | Inline API. |
| `defaultTo` | | Fallback target for outbound sends without `--target`. |
| `requireMention` | `true` | Require a mention to wake the bot in groups. |
| `replyToBotWithoutMention` | `true` | Replies to the bot wake it. |
| `dropPendingOnColdBoot` | `true` | Skip messages recorded more than 60 s before the gateway started. |
| `replyThreadMode` | `auto` | Per chat only (`groups.<chatId>`, `/threads`, or the `inline_reply_threads` tool). |
| `replyThreadRequireExplicitMention` | `false` | Require `@bot` on every reply-thread message. |
| `replyThreadParentHistoryLimit` | `10` | Parent-chat messages included in reply-thread turns; `0` disables. |
| `historyLimit` / `dmHistoryLimit` | `50` / `6` | Inbound context history for groups / DMs. |
| `mediaMaxMb` | `300` | Media size cap. |
| `debounceMs` | | Coalesce rapid messages from the same sender. |
| `voiceTranscriptWaitMs` | `8000` | Wait for Inline's voice transcript before audio STT (max `60000`; `0` disables). |
| `reactionNotifications` | `own` | `off`, `own`, `all` or `allowlist` (with `reactionAllowlist`). |
| `actions.<group>` | enabled | Gate message-tool actions: `send`, `reply`, `reactions`, `read`, `search`, `translate`, `edit`, `channels`, `participants`, `delete`, `pins`, `permissions`. |
| `commands.native` / `commands.nativeSkills` | host default | `false` stops syncing bot commands / skill commands to Inline. |
| `execApprovals` | | Native approvals: `enabled` (`auto`, `true`, `false`), `approvers` (user ids; falls back to numeric `commands.ownerAllowFrom`), `target` (`dm` default, `channel`, `both`). |
| `streaming`, `blockStreaming`, `blockStreamingCoalesce`, `chunkMode`, `textChunkLimit`, `streamViaEditMessage` | | Standard OpenClaw streaming and chunking. |

## Features

- DMs and group chats, message replies (`replyToId` is an Inline message id), and Inline reply threads (OpenClaw `threadId`).
- Media send and download, forwarding, reactions (reactions on the bot's messages come back as context), typing and upload indicators.
- **Reply threads.** Auto (default) answers in the chat and opens a thread when someone asks for one; On answers each top-level message in a thread. Threads the bot follows continue without a mention; `/follow` and `/unfollow` control following.
- **Wake rules.** Access (allowlists) is always checked first. In groups, mentions, replies to the bot, addressed commands and followed threads wake it. Messages that start by mentioning someone else, and replies to other people, don't. Other bots wake it only by mention, addressed command or reply.
- **Output.** Each chat's Output setting in Inline picks Detailed (default: a progress message per stretch of work, then the answer) or Friendly (Working indicator, quiet updates, then the answer). Changes apply within 30 seconds. `streaming.progress.commandText: "status"` hides command text in progress rows.
- **Message widgets.** Sandboxed HTML via OpenClaw's `show_widget` or an `<iframe title="…" id="…" height="420">` block on its own lines, one per message. Viewer `inline.action(name, payload)` calls return as agent turns.
- **Native exec approvals** with buttons, sent to approvers' DMs by default.
- **Bot commands and skills** sync to Inline on gateway start and on `skill_changed`.

### Commands

| Command | Purpose |
| --- | --- |
| `/threads` | Set this chat's reply-thread mode (`auto`, `on`, `reset`, `status`). |
| `/follow`, `/unfollow` | Opt a group or reply thread in or out of unmentioned activity. |
| `/inline_sync` | Republish commands and skills now. |
| `/inline_version` | Show plugin and host versions and last sync result. |
| `/inline_update` | Owner-only plugin update. |

`/command@botusername` targets one bot; commands addressed to another bot are ignored.

### Message tool actions

| Group | Actions |
| --- | --- |
| Send | `send`, `sendAttachment`, `upload-file`, `forward`, `forwardMessages`, `reply`, `thread-reply` |
| Read | `read`, `get-messages`, `search`, `translate`, `download-file`, `bot-commands`, `peer-bot-commands` |
| Edit and delete | `edit`, `delete`, `unsend`, `delete-attachment`, `pin`, `unpin`, `list-pins`, `react`, `reactions` |
| Chats | `channel-info`, `channel-edit`, `renameGroup`, `channel-list`, `channel-create`, `channel-delete`, `channel-move`, `thread-list`, `thread-create` |
| Members | `addParticipant`, `removeParticipant`, `kick`, `leaveGroup`, `member-info`, `invite-to-space`, `permissions` |

`thread-create` with a parent chat or message anchor creates a reply thread; with `participants` or `spaceId` it creates a top-level thread. `thread-reply` takes the parent as `to` and the child chat id as `threadId`.

### Agent tools

`inline_agents`, `inline_members`, `inline_parent_context`, `inline_follow`, `inline_reply_threads`, `inline_forward`, `inline_nudge`, `inline_bot_presence`, `inline_bot_commands`, `inline_bot_avatar`, `inline_update_profile`.

### Outbound targets

`openclaw message send --channel inline --target chat:<id> --message "..."`. Targets: `chat:<id>`, `user:<id>` (DM), or `inline:`-prefixed forms. A bare number resolves to a chat or user from directory data; if it matches both, use an explicit prefix.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `plugin not found: inline` | Install the plugin and check `openclaw plugins list`. Keep the entry id `inline`. |
| `Inline: SETUP / no token` | Set `channels.inline.token`, `INLINE_TOKEN` or `INLINE_BOT_TOKEN`. |
| Config rejected with `dmPolicy: "open"` | Add `allowFrom: ["*"]`. |
| Group tools missing | Replace non-numeric `toolsBySender` keys with user ids (see startup warnings). |
| Bot silent in a group | Mention it, reply to it, or `/follow`; check `groupPolicy` and allowlists. |
