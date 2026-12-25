# Inline CLI

Use Inline from the terminal, and let coding agents like Claude Code and Codex
read, search, and send messages for you.

## Install

```bash
# macOS (Apple silicon) or Linux (x86_64/aarch64, glibc or musl)
curl -fsSL https://inline.chat/cli/install.sh | sh

# Homebrew
brew tap inline-chat/homebrew-inline
brew install --cask inline
```

The script installs to `~/.local/bin`; set `INLINE_INSTALL_DIR` to choose another
user-writable directory. It never uses sudo.

### Updates

```bash
inline update                          # install the latest release (alias: upgrade)
inline update --check --json           # check only
inline update --channel alpha          # follow prereleases; --channel stable to go back
inline update status --json
inline update config --auto off        # or on
```

Automatic updates are on by default for managed installs. Homebrew installs
update with `brew upgrade --cask inline`.

## Sign in

```bash
inline login                           # browser, Inline for Mac, or email/phone
inline login --browser --no-open       # remote host: open the printed URL elsewhere
inline me
inline logout
```

Non-interactive login in two steps (use `--phone` instead of `--email` for phone):

```bash
inline login --email you@example.com --send-code --json
printf '%s\n' "$LOGIN_CODE" | inline login --email you@example.com --code-stdin --json
```

Or pass an existing token: `INLINE_TOKEN=... inline me --json`. Manage sessions
with `inline auth sessions` and `inline auth revoke-session --session-id ID`.

## Commands

Run `inline` for a quick start, `inline --help` for everything, and
`inline <command> --help` for flags and examples.

Aliases: `chat`/`thread` for `chats`, `message`, `user`, `space`, `bot`; `ls` for
`list`; `view` for `get`. Short flags: `-c` chat ID, `-u` DM user ID, `-L` limit,
`-q` query, `-f` filter, `-m` message text.

### Chats

```bash
inline chat ls --space-id 7 --unread -L 20
inline chat ls --home --type thread    # --type dm|thread, --pinned, -f "launch"
inline chats get -c 123
inline chats create-dm --user-id 42
inline chats subthread --parent-chat-id 123 --message-id 456 --title "Follow-up"
inline chats move --chat-id 789 --space-id 7          # or --home
inline chats rename | archive | unarchive | mark-read | mark-unread | follow | unfollow | delete
inline chats participants | add-participant | remove-participant
inline notifications set-chat -c 123 --mode mentions  # all|mentions|none|inherit
```

### Messages

```bash
inline message ls -c 123 -L 50                       # --since, --until, --sender-id, --has-media, --include-threads
inline message get -c 123 --message-id 91,92,100      # IDs, lists, ranges (91-100)
inline message send -c 123 -m "Hello"
inline message send -u 42 --text-file ./update.md     # --text-file - reads stdin
inline message send -c 123 -m "Report" --attach ./report.pdf
inline message send -c 123 -m "Done" --reply-to 456
inline message edit -c 123 --message-id 456 -m "Fixed"
inline message delete -c 123 --message-id 456
inline message add-reaction | delete-reaction | pin | unpin
inline message forward --from-chat-id 123 --to-chat-id 456 --message-id 91,92 --receipt
inline message wait -c 123                            # block until new messages arrive
```

Message text is Markdown; see `inline message send --help` for the supported
syntax. Messages sent from a detected coding agent show "Sent via <agent>";
pass `--as-me` to omit it. JPEG, PNG and WebP photos are sent without their
location and camera data; `--force-file` sends the file exactly as it is.

### Search

```bash
inline search "release checklist"                     # every chat you can see
inline search "release checklist" -c 123 -L 50        # one chat; -c also takes a chat link
inline search -c 123 -q deploy -q rollback            # repeated -q are ORed
inline search -c 123 --filter documents               # photos|videos|photo-video|documents|links|voice-memos
```

Searching every chat needs a sign-in from `inline login --browser` or from
`--send-code` and `--code`. `INLINE_TOKEN`, approval in the Mac app and a code
typed at the prompt aren't enough. Searching one chat works with any of them.

Across chats, filters cover all results; continue with `--cursor` (JSON
`nextCursor`). In one chat, continue with `--offset-id`; time and sender filters
apply to the fetched page, and JSON includes `page.nextOffsetId`, which is `null`
when nothing older is left. `inline chats list -L 50` pages with `--offset`; its JSON says `hasMore`.

### Transcripts, export, and media

```bash
inline transcript -c 123 --since 7d --output week.md   # everything from the last 7 days
inline transcript -c 123 -L 500 --output feedback.md
inline transcript -c 123 -L 500 --download-media --output ./feedback-bundle
inline message export -c 123 -L 500 --format jsonl --output feedback.jsonl   # json|jsonl|markdown|csv
inline message download -c 123 --message-id 80-100 --dir ./media
inline message download -c 123 --from-msg-id 600 --limit 50 --dir ./media
```

### Listen

Stream new messages and reactions so an agent can wake on events instead of
polling. With `--json`, each event is one line.

```bash
inline listen --chat-id 123 --with-threads --json
inline listen --user-id 42 --once --timeout 2h --json
inline listen --mentions-me --contains deploy --name my-agent --json   # --name resumes
```

### Sidebar

```bash
inline sidebar
inline sidebar open -c 123,124 --top
inline sidebar close --all
inline sidebar move -c 123 --after 456
inline sidebar sort --by activity
inline sidebar pin -c 123
inline sidebar mark-read --all
inline sidebar cleanup --dry-run
inline sidebar folder create --title Launch -c 123,456
inline sidebar folder add 7 -c 789
```

### Spaces, users, bots, and more

```bash
inline spaces ls
inline spaces members --space-id 7
inline users ls -f sam
inline bots ls
inline bots create --name "Deploy Bot" --username deploy_bot
inline bots settings --bot-user-id 42 --output-mode friendly
inline bots access grant --bot-user-id 42 --user-id 7
inline tasks create-linear --chat-id 123 --message-id 456
```

### Finding commands

```bash
inline cli search "send a file to a thread"           # offline command search
inline capabilities messages send --compact           # command metadata as JSON
inline completion zsh > _inline                       # bash|zsh|fish|powershell|elvish
```

## JSON output

Add `--json` to any command for machine-readable output (pretty by default,
`--compact` for one line). List commands accept `--filter` before printing.
`--ids` prints only message IDs and is table-only. Destructive commands never
prompt in JSON mode; pass `--yes`.

```bash
inline message ls -c 123 -L 500 --json --compact | jq '.messages | length'
```

## Local coding agents

Run a local agent as a private Inline bot. Setup discovers installed agents,
creates or reuses the bot, and starts a background service.

```bash
inline agents discover --json
inline agents setup                                    # interactive picker
inline setup codex --folder /path/to/project
inline setup claude --folder /path/to/project
inline agents setup --target hermes --profile work --non-interactive --json
inline bridge status
```

Targets: `codex`, `claude`, `opencode`, `amp`, `antigravity`, `pi`, `grok` (Grok Build), `openclaw`, `hermes`, and `dots`
(ChatGPT Dot). `inline setup grok-bot` bridges each of your Grok bots
(experimental, unofficial). Bots answer only their owner by default; see `--access`,
`--allow-user`, and `inline bots access grant`. Manage the service
with `inline bridge start | stop | restart | logs | doctor | uninstall`.

See [Local coding-agent bridge](docs/local-agent-bridge.md) for providers,
project folders, lifecycle, and security.

## Agent skill and plugin

```bash
inline plugin install                  # skill + OAuth MCP for Codex and Claude Code (--host codex|claude)
inline skill install                   # skill only, into $CODEX_HOME/skills or ~/.codex/skills
```

For other agents:

```bash
npx skills add https://github.com/inline-chat/inline/tree/main/skills/inline --global --yes
```

## Configuration

| Variable | Purpose |
| --- | --- |
| `INLINE_TOKEN` | Use this token instead of the saved login |
| `INLINE_DATA_DIR` | Data directory (default `~/.local/share/inline`) |
| `INLINE_API_BASE_URL`, `INLINE_REALTIME_URL` | Point at another server |
| `INLINE_DISABLE_AUTOUPDATE=1` | Turn off background updates |
| `INLINE_CLI_TELEMETRY=off` | Turn off error reporting; run `inline bridge restart` with it set to turn it off for the bridge too |
| `NO_COLOR`, `CLICOLOR_FORCE`, `COLUMNS` | Terminal color and width |

## Troubleshooting

Run `inline doctor --json` for system, config, and auth diagnostics, and repeat a
failing command with `--verbose` (twice for trace detail). Official builds send
scrubbed error reports without message contents or credentials. See
[Diagnostics](docs/diagnostics.md).

## Development

```bash
bun run --cwd cli precommit            # fmt, clippy fixes, then the CI checks
```
