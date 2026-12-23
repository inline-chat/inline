# @inline-chat/hermes-agent-adapter

Inline platform plugin for [Hermes Agent](https://github.com/NousResearch/hermes-agent).
It installs a Hermes platform plugin (`inline-platform`, platform id `inline`)
and a supervised loopback Node sidecar that talks to Inline through
`@inline-chat/realtime-sdk`.

Full guide: [inline.chat/docs/hermes](https://inline.chat/docs/hermes).

## Requirements

| | |
| --- | --- |
| Hermes Agent | `>=0.21.3`; tested on `0.23.0`. Hermes `0.22.6`+ needs adapter `1.0.0` or later. |
| Node.js | `>=20` for the sidecar (Hermes-managed Node, system Node, or `INLINE_NODE_BIN`). |
| Bun | Only for building from source. |
| Inline | A bot or user token. See the [Inline bot creation guide](https://inline.chat/docs/creating-a-bot). |

## Install

```sh
npm install -g @inline-chat/hermes-agent-adapter
inline-hermes install
hermes plugins enable inline-platform
hermes gateway setup
```

Pick Inline in the platform picker and paste a token from
**Inline → Settings → Bots → Create a new bot** (or let the CLI path create the
bot). Running the installer as root hands the plugin directory to the Hermes
home's service user.

## Coding Agent Setup Prompt

For an existing server or Umbrel install, follow the
[remote Hermes setup guide](https://inline.chat/docs/hermes); it has a
copyable coding-agent prompt. Run setup inside the existing container as its
service user, with the same Hermes home and profile.

With the Inline CLI signed in (`inline login --browser --no-open`), setup never
puts the token in argv:

```sh
inline agents setup --target hermes --dry-run --non-interactive --json
inline agents setup --target hermes --non-interactive --json   # add --profile NAME for a named profile
```

Other orchestrators can pass the token on stdin:

```sh
printf '%s\n' "$INLINE_BOT_TOKEN" | hermes inline setup \
  --non-interactive --token-stdin --owner-user-id 123 \
  --access owner --json
hermes inline status --json --probe
```

`--access` is `owner` (default), `allowlist`, `open`, or `disabled`;
`--allow-user ID` is repeatable. Verify with a real reply in Inline, not just a
dry run or probe.

## Update Or Reinstall

```sh
npm install -g @inline-chat/hermes-agent-adapter@latest
inline-hermes install --force
inline-hermes --version
inline-hermes doctor --json
```

Then restart the Hermes gateway. `install --force` replaces only the copied
plugin files (or refreshes a `--link` dev symlink); it leaves `config.yaml`,
tokens and other Hermes state alone. Catalog installs update with
`hermes plugins update inline-platform`.

## Verify

```sh
inline-hermes doctor --json
hermes inline status --json --probe
hermes gateway status
hermes plugins list --plain --no-bundled   # shows inline-platform as enabled
```

Smoke test without a token, then a live send:

```sh
inline-hermes test-send --dry-run --to chat:123 --text "Inline Hermes dry-run" --json
export INLINE_TOKEN="<token>"
inline-hermes test-send --to chat:123 --text "Inline Hermes test"
```

The CLI never accepts a token argument.

## Configure

The token comes from `INLINE_TOKEN` (preferred), `INLINE_BOT_TOKEN`,
`platforms.inline.token` or `inline.token`; the config fields accept
`${ENV_NAME}` references. Enable the platform:

```yaml
platforms:
  inline:
    enabled: true
```

Settings listed as `ENV / key` also work as that key under `platforms.inline`.
Prefer YAML for behaviour and env vars for secrets.

### Access and wake

| Env var / key | Default | Purpose |
| --- | --- | --- |
| `INLINE_ALLOWED_USERS` / `allow_from`, `allowed_users` | | User ids allowed to DM the bot; setting it makes DMs allowlisted. |
| `INLINE_ALLOW_ALL_USERS` / `allow_all_users` | `false` | Allow any sender. Trusted or dev setups only. |
| `INLINE_ALLOW_BOTS` / `allow_bots` | `none` | `mentions` or `all` lets other bots in without listing their ids. Either way a bot must mention this bot or reply to it. |
| `INLINE_DM_POLICY` / `dm_policy` | `open` | `open`, `allowlist`, or `disabled`. |
| `INLINE_GROUP_POLICY` / `group_policy` | `open` | `open`, `allowlist` (needs `group_allow_from`), or `disabled`. |
| `INLINE_GROUP_ALLOW_FROM` / `group_allow_from` | | User ids allowed to invoke the bot in groups. |
| `INLINE_REQUIRE_MENTION` / `require_mention` | `true` | Groups need an @mention; replies to the bot and followed chats don't. |
| `INLINE_STRICT_MENTION` / `strict_mention` | `false` | Every group turn needs an @mention. |
| `INLINE_ALLOWED_CHATS` / `allowed_chats` | all | Group/thread ids the bot may answer in (parents cover their threads; DMs unaffected). |
| `INLINE_FREE_RESPONSE_CHATS` / `free_response_chats` | | Group/thread ids where no mention is needed. |

Only structured mentions, replies, followed chats and commands wake the bot,
never its name in plain text. `open` controls intake only: Hermes' own pairing
and authorization still decide who may use the bot, its buttons and its
settings. With `allow_admin_from` or `group_allow_admin_from` set, only admins
and users allowed to run `threads` can change a chat's thread mode.

### Context, threads and events

| Env var / key | Default | Purpose |
| --- | --- | --- |
| `INLINE_CONTEXT_BACKFILL` / `context_backfill` | `selective` | `selective`, `off`, or `always`. |
| `INLINE_THREAD_CONTEXT_LIMIT` / `thread_context_limit` | `30` | Thread or mention-gap context messages, `0`–`100`. |
| `INLINE_REPLY_CONTEXT_LIMIT` / `reply_context_limit` | `10` | Messages around a replied-to message, `0`–`50`. |
| `INLINE_OBSERVED_CONTEXT_LIMIT` / `observed_context_limit` | `20` | Unmentioned group messages buffered, `0`–`100`. |
| `INLINE_OBSERVE_UNMENTIONED_MESSAGES` / `observe_unmentioned_messages` | `true` | Buffer unmentioned group messages as context. |
| `INLINE_CONTEXT_HISTORY_LIMIT` / `context_history_limit` | | Legacy: `0` = backfill off, `1`–`20` = `always` with that limit. |
| `INLINE_DROP_PENDING_ON_COLD_BOOT` / `drop_pending_on_cold_boot` | `true` | Skip updates recorded over 60 s before the gateway started. |
| `INLINE_SETTINGS_PATH` / `settings_path` | next to state file | JSON file for per-chat `/threads` overrides. |
| `INLINE_REPLY_THREADS` / `reply_threads` | | Retired; always Auto. Use `/threads on` per chat. |
| `INLINE_SYSTEM_EVENTS` / `system_events` | `false` | Deliver edits, deletes and membership changes as no-reply turns. |
| `INLINE_REACTION_TRIGGERS` / `reaction_triggers` | off | `true`: any emoji on the bot's messages; a list like `👍,✅`: those emoji on any message. |
| `INLINE_AGENT_REACTIONS` / `agent_reactions` | `true` | The agent may react with an emoji, and a reaction can be the whole answer. |
| `INLINE_REACTIONS` / `reactions` | `false` | 👀 while working, then ✅ or ❌. |

### Delivery and runtime

| Env var / key | Default | Purpose |
| --- | --- | --- |
| `INLINE_BASE_URL` / `base_url` | `https://api.inline.chat` | Inline API base URL. |
| `INLINE_PARSE_MARKDOWN` / `parse_markdown` | `true` | Parse outbound [Inline Markdown](https://github.com/inline-chat/inline/blob/main/packages/protocol/docs/markdown.md); `false` sends it literally. |
| `INLINE_CRON_MENTION_PREFIX` / `cron_mention_prefix` | | Mention prepended to scheduled posts; see [Scheduled mentions](#scheduled-mentions). |
| `INLINE_HOME_CHANNEL`, `INLINE_HOME_CHANNEL_NAME` | | Default target for cron and standalone sends, e.g. `chat:123`. |
| `INLINE_SYNC_COMMANDS` / `sync_commands` | `true` | Sync Hermes slash commands into Inline's `/` menu. |
| `INLINE_COMMAND_LIMIT` / `command_limit` | `100` | Max synced commands, `1`–`100`. |
| `INLINE_MEDIA_MAX_MB` / `media_max_mb` | `25` | Inbound media download cap. |
| `INLINE_UPLOAD_MAX_MB` / `upload_max_mb` | `300` | Outbound upload cap. |
| `INLINE_STATE_PATH` / `state_path` | per profile and bot | SDK state file under the profile's `inline/` folder. |
| `INLINE_NODE_BIN` | auto | Node 20+ executable for the sidecar. |
| `INLINE_SIDECAR_AUTOSTART` | `true` | Spawn the sidecar on connect. |
| `INLINE_SIDECAR_PORT` / `sidecar_port` | free port | Loopback port; `8794` when autostart is off. |
| `INLINE_SIDECAR_BIND` / `sidecar_bind` | `127.0.0.1` | Must be loopback: `127.0.0.1`, `localhost`, or `::1`. |
| `INLINE_CONNECT_TIMEOUT_MS` / `connect_timeout_ms` | `20000` | Sidecar readiness timeout. |
| `INLINE_CONNECT_RETRY_INITIAL_MS`, `INLINE_CONNECT_RETRY_MAX_MS` | `1000`, `15000` | Sidecar startup retry backoff. |
| `INLINE_RPC_TIMEOUT_MS` | SDK default | Realtime RPC timeout. |
| `INLINE_HERMES_SENTRY_DSN` | unset | Enables error reporting; see below. |
| `INLINE_PLUGIN_TELEMETRY` | | `off`, `0`, or `false` disables error reporting. |
| `platforms.inline.typing_indicator` | `true` | Typing/presence while a turn runs. |
| `platforms.inline.gateway_restart_notification` | `true` | Gateway online/restarted notices. |

Hermes' `channel_prompts` and `channel_skill_bindings` take raw Inline chat or
thread ids under `platforms.inline`; a thread falls back to its parent's entry.

To share one transcript among everyone in a group or thread, set these at the
root of the gateway's `config.yaml` (they affect every platform on that
gateway):

```yaml
group_sessions_per_user: false
thread_sessions_per_user: false
```

### Scheduled mentions

To surface scheduled posts in someone's sidebar, prepend a mention, then
restart the gateway:

```yaml
platforms:
  inline:
    cron_mention_prefix: "[@You](inline://user?id=42)"
```

It applies only to scheduled text deliveries, needs `parse_markdown` on, and is
skipped when `cron.delivery.notify: false`. Set `""` to turn it off even if the
env var is exported. Hermes doesn't tag standalone or media-only cron sends, so
those get no prefix
([details](https://github.com/inline-chat/inline/blob/main/plugins/hermes-agent/docs/hermes-upstream-seams.md#9-cron-delivery-metadata-across-transports)).

## Features

- **Messaging**: realtime inbound with catch-up, replies, edits, deletes,
  typing, Markdown, long-message splitting, and photo, video, voice and
  document uploads and downloads. Voice messages need `ffmpeg` on the Hermes
  machine; without it they arrive as audio files. Token streaming is opt-in
  (`streaming.enabled` plus `display.platforms.inline.streaming`).
- **Output**: each bot's Output setting in Inline (per-chat override) picks
  **Detailed**, a collapsible live progress message per turn, or **Friendly**,
  short updates then the answer. Unset means Detailed. Scheduled turns post
  only their answer.
- **Reply threads**: Auto (default) or On per chat, set with `/threads`, the
  agent settings, or by asking the agent; one thread per conversation.
- **Following**: `/follow` lets unmentioned activity in a group or thread wake
  the agent; `/unfollow` stops it.
- **Buttons**: native buttons for clarify prompts, command approvals, slash
  confirmations and model picking, plus agent-authored button messages.
- **Widgets**: sandboxed HTML widgets via the tool's `send_widget` action or an
  `<iframe title="…" id="…" height="…">` block in a reply; one per message.
- **`inline` tool**: read the current chat or thread, bounded history and
  search, message lookup, button messages, edit or delete the bot's messages,
  reactions, pins, `create_thread`, `create_chat`, `add_participants`,
  `update_chat`, `delete_chat`, and `set_follow_mode`.
- **Slash commands**: Hermes commands sync to Inline's `/` menu on connect.
  `/inline_sync` republishes the menu and skill catalog; `/inline_version`
  reports plugin and Hermes versions.
- **Sends**: `hermes send --to inline:<target>` and cron accept `123`,
  `chat:123`, `thread:123`, or `user:123`.

Not supported: several Inline accounts in one Hermes process (run one per
token), live voice calls, ephemeral in-chat replies (sent as DMs instead), and
member, space or admin tools beyond the current chat.

## Error Reporting And Privacy

Error reporting is off unless `INLINE_HERMES_SENTRY_DSN` is set. Reports carry
the exception, stack locations, plugin release, operation, runtime and OS; they
never attach messages, request bodies, ids or stack locals, and token-like
values are redacted. Unset the DSN, set `INLINE_PLUGIN_TELEMETRY=off`, or set
`DO_NOT_TRACK=1` to turn it off.

## Troubleshooting

Start with `inline-hermes doctor --json`.

| Message | Fix |
| --- | --- |
| `plugin is not installed` | `inline-hermes install` |
| `Hermes plugin 'inline-platform' is not enabled` | `hermes plugins enable inline-platform` |
| `installed sidecar bundle does not match` | `inline-hermes install --force` after upgrading |
| `node executable was not detected`, `INLINE_NODE_BIN does not exist`, `must be Node.js >=20` | Install Node 20+ or point `INLINE_NODE_BIN` at it |
| `SESSION_REVOKED` in `test-send` | The token was rejected; create or rotate it |
| `sidecar was not ready` | Check `health` and `logs` in `test-send --json` |
| `INLINE_SIDECAR_BIND must be loopback` | Unset it or use `127.0.0.1`, `localhost`, or `::1` |
| `Hermes refused this message (invalid_params)` | Hermes `0.22.6`+ with an adapter older than `1.0.0`; update |

## Development

```sh
cd plugins/hermes-agent
bun run build
node dist/install.js install --link --hermes-home ~/.hermes
```

Maintainers: run `bun run release:preflight`, then follow
[`plugins/hermes-agent/RELEASE.md`](https://github.com/inline-chat/inline/blob/main/plugins/hermes-agent/RELEASE.md).
Setup details live in
[`docs/setup.md`](https://github.com/inline-chat/inline/blob/main/plugins/hermes-agent/docs/setup.md).
