# Local coding-agent bridge

The bridge turns a coding agent installed on the user's computer (Codex,
Claude Code, OpenCode, Amp, Antigravity, Pi, Grok Build) into a private Inline bot. It ships inside the
Inline CLI and runs as one per-user background service; agent processes and
project files stay on the computer.

Code: `cli/src/bridge.rs` (service, setup, provider launch), `cli/src/bridge/v2/`
(current runtime), `crates/agent-bridge/` (provider-neutral contracts; group
rules in `src/group/`), and one driver crate per provider:
[`agent-driver-codex`](../../crates/agent-driver-codex/README.md),
[`agent-driver-claude`](../../crates/agent-driver-claude/README.md),
[`agent-driver-opencode`](../../crates/agent-driver-opencode/README.md),
[`agent-driver-acp`](../../crates/agent-driver-acp/README.md).

## Setup

Sign in to the provider's own CLI first, then set up this computer in one run:

```bash
inline setup
inline setup --only codex,claude --folder /path/to/project
```

- `inline setup` with no provider configures every coding agent installed and
  signed in here (Codex, Claude Code, OpenCode, Amp), installs or starts the
  account service once, and waits for the agents together
  (`bridge/machine_setup.rs`). Missing or signed-out agents are skipped with
  their fix. It exits non-zero when no agent could be set up or none answered.
  With nothing changed and the service running, it leaves sessions alone.
- `--only` limits the run; Dots, Muse, OpenClaw and Hermes are set up by name.
- The installer offers to continue into `inline setup` in a terminal
  (`--setup` / `--no-setup` decide without asking).

One provider at a time:

```bash
inline setup codex --folder /path/to/project
inline setup claude --folder /path/to/project
inline setup opencode --folder /path/to/project
inline setup amp --folder /path/to/project
inline setup antigravity --folder /path/to/project
inline setup pi --folder /path/to/project
inline setup grok --folder /path/to/project
```

- Setup creates or repairs the provider's bot, registers its command catalog,
  saves private local state, installs and starts the user service, and waits
  for the provider to be ready. It is idempotent; adding a provider keeps the
  others' bots, credentials, folders and sessions.
- If the CLI is not signed in, an interactive terminal runs the Inline login
  inside setup; `--json` and other non-interactive use need an existing login.
- `--folder` sets the bot's default folder (default: home; the filesystem root
  is rejected, `bridge/setup.rs`). `--name` names the bot. `--share-user`,
  `--share-space` and `--admin` grant access at creation (`src/bot_sharing.rs`).
- Each provider gets its own bot and session namespace.

## Providers

| Provider | Runtime | Notes |
|---|---|---|
| Codex | `codex app-server` over private stdio | Minimum Codex 0.146.0. Discovery: configured executable, `PATH`, then the ChatGPT app bundle. |
| Claude | host `claude` CLI, stream-json control protocol | No Node or adapter on bridge v2. |
| OpenCode | 2.2+: the shared OpenCode service (`opencode service start`), reused and never stopped. 2.0–2.1, or `INLINE_OPENCODE_DRIVER=acp`: `opencode acp`, one private process per session | Requires OpenCode v2; 0.x/v1 installs park with migration guidance. |
| Amp | Inline-pinned ACP adapter, one private process per session, exact host `amp` path | An update that bumps the pin installs the new adapter at provider start; Amp parks only if that fails. |
| Antigravity | host `agy acp` (built-in ACP server), one private process per session | Requires Antigravity CLI 1.5+ (ACP and `session/resume`). No auth-status command: a signed-out CLI surfaces as a login notice on the first turn; sign in with `agy acp --login`. |
| Pi | host `pi --mode rpc`, one private process per session, native driver (`crates/agent-driver-pi`) | Requires Pi 1.8+. Pi has no permission system, so its tools always run with full access. Inline's tools reach it through a per-session extension that registers the bridge's MCP server; extension dialogs become Inline questions. Setup needs a model Pi can use (`pi --list-models`): sign in with `/login` or configure `~/.pi/agent/auth.json` or `models.json`, since API keys exported in a shell do not reach the background service. |
| Grok Build | host `grok agent stdio` (built-in ACP server), one private process per session | Requires Grok Build 2.0+ (`session/resume`). Setup reads `grok whoami` (it exits 0 when signed out) unless `XAI_API_KEY` is set; sign in with `grok login`. |

- Setup is the only code-download step. ACP adapters install with `npm ci` from
  Inline's embedded complete lock into private versioned directories, with
  scripts disabled and manifest, lock, integrity and executable checks; any
  mismatch fails closed. The service never downloads or updates adapters.
- Idle sessions are released after `CODEX_IDLE_WINDOW` (60 s, Codex unsubscribe)
  or `CLAUDE_IDLE_WINDOW` (30 min, Claude/OpenCode/Amp/Antigravity/Pi/Grok Build process exit)
  (`crates/agent-bridge/src/group/hold.rs`).
- A provider whose own login expired shows `needs_attention` in doctor; sign in
  on the host and rerun setup.

### One bridge

Every provider runs on bridge v2; the legacy (v1) bridge and its
`INLINE_BRIDGE_V2` switch were removed. A provider the bridge cannot run parks
with a setup notice while the others keep running, for example OpenCode before
v2. Upgrading OpenCode in place (the same command path setup saved) heals on the
next re-probe; an OpenCode v2 installed elsewhere needs `inline setup opencode`.
Amp always runs the adapter this CLI pins: when an update bumps the pin, the
bridge installs the new pin with setup's verified `npm ci` as the provider
starts, and parks Amp only if that fails. Turns v1 had queued or was running are
closed on the first start after the upgrade: with a "send it again" reply, or,
for a parked provider, with the reason it needs setup.

## Access

- The owner (the signed-in Inline user) always has full access.
- Bridge v2 reads access from Inline's agent grants (`listAgentGrants`,
  `Access` in `bridge/v2/runtime.rs`; `Grants`/`Operation` in
  `crates/agent-bridge/src/group/permissions.rs`): invoke (start work), steer
  (steer, queue, stop), approve, configure. Space and group grants are resolved
  by the server. Unknown grants admit only the owner.
- The owner manages access with `/share @name` / `/unshare @name` (alias
  `/allowlist`), setup sharing flags, or Inline's agent settings.
- A bot sender acts for its owner and inherits what that owner may delegate
  (use and steer, never approve or configure).
- A person without access who addresses the bot gets one notice per chat every
  six hours; their messages never start work or reach provider context as
  direct input.
- `allowed_user_ids` in `~/.inline/config.toml` (global `[agent_bridge]` or
  `[agent_bridge.providers.<id>]`) is imported once by bridge v2 as
  invoke+steer grants into a bot that has none. After that the file no longer
  decides anything.
- `inline bridge operators list|add|remove <user_id> [--provider <id>]` reads
  and changes the grants of the bots this machine runs, like
  `inline bots access`. `remove` also takes the person off the
  `allowed_user_ids` above, so an agent set up later does not start with them;
  with `--provider` only that agent's list changes.

## Who the agent answers

Rules live in `crates/agent-bridge/src/group/intake.rs` and
`bridge/v2/runtime.rs`. Words never trigger the agent; only structured
addressing does.

- Direct input: a mention of the bot, a reply to its message, `/command@bot`,
  and, from people only, the owner DM (and its subthreads), the agent's own
  threads, and the work bar.
- The leading run of mentions decides the addressee. If it names others and
  not this bot, the message is not for the bot even if it replies to it. A
  reply to another participant is for them.
- A reply to the bot's message from someone that message mentioned is a
  hand-back and needs no grant.
- Bots always need a mention or a reply. After 50 consecutive agent messages in
  a thread (`DEFAULT_LOOP_CAP_HOPS`) agent input stops starting turns until a
  person writes; owners get an **Allow more** button.
- In group threads the agent joins (active) when someone allowed to start work
  mentions it. Active participation may evaluate unaddressed human messages
  with a speak gate (provider side call, 1,000 evaluations a day,
  `DEFAULT_DAILY_SPEAK_GATE_BUDGET`); mentions-only and muted modes do not.
- If the bot follows a group thread (Inline follow mode, `/follow`, or the
  `follow_thread` tool), every message there from a person with access is
  direct input. `/unfollow` limits it to mentions and replies. See
  [follow and mention resolution](../../packages/protocol/docs/thread-mention-gating.md).
- Other messages are passed as passive context at the next turn boundary.

## Commands

Inline answers these itself (`INLINE_COMMANDS`, `help_text` in
`bridge/v2/runtime.rs`); provider commands and installed skills with other
names are forwarded as typed.

| Command | Effect |
|---|---|
| `/status`, `/help` | State, model, folder; command list |
| `/model`, `/reasoning`, `/permissions` | Show or set for this thread (configure grant) |
| `/stop` | Stop the turn (in the DM also stops running tasks); the next message goes on in the same session |
| `/queue <message>` | Run after the current turn |
| `/compact`, `/clear` | Shrink or reset the session context, when the provider supports it. With Claude, `/clear` lets the session go and the next message starts one that remembers nothing |
| `/new <task>`, `/fork [message]` | New thread with a fresh session; continue this conversation in a new thread |
| `/btw <question>` | Claude, Codex and OpenCode: ask in a new thread that knows this conversation, while the work here goes on |
| `/sessions [words]` | Codex and Claude: open a local session in a new thread; words narrow the list (Claude: title, prompts, branch, folder; Codex: its own search) |
| `/login` | Claude and Codex, owner only: sign the agent in on its computer from the direct chat with it |
| `/release` (alias `/close`), `/terminal` | Let the session go; continue it in a terminal (not ACP) |
| `/follow`, `/unfollow` | Answer every message here, or only mentions and replies |
| `/share`, `/unshare`, `/allowlist` | Owner-only access changes |
| `/plan`, `/review`, `/undo` | Provider-specific: Codex plan mode and review; Claude plan and undo; OpenCode plan agent and undo |

Mid-turn direct input steers the running turn when the provider supports it.

`/stop` and `/release` stop the agent before Inline hears of it
(`Actor::stop`, `Actor::hand_back`), so a slow Inline does not keep it working.
One stop also ends the command a Codex turn started and left running
(`SessionInner::stop_terminals_since`); one from an earlier turn goes on until
the next stop.
A control or a button press enters its chat's queue in order; its answer is
told beside the run loop (`Runtime::tell`), so other chats go on meanwhile.

## Sessions

- `/sessions` (or pasting a `codex://threads/…` link, `claude --resume <id>`
  or a bare id) opens a native session from this machine in a new thread
  (`bridge/v2/import.rs`). The picker lists 7 per page, because a message holds
  8 rows of buttons; sessions Inline already has are links to their threads.
  Sessions started by the Agent SDK or `claude -p` are left out.
- The whole visible conversation is imported, across Claude compactions and
  with messages sent while a turn ran, through Inline's agent-history sync at
  original times and already read; tool calls become one summary line per turn.
  Import is idempotent per item.
- A thread whose folder is gone asks once where to go on
  (`bridge/v2/missing_folder.rs`): its repository's main folder first, when git
  or the path still tells which that was, or another folder. Messages stay
  pending until someone who may configure the agent picks, and then run in
  order; it never moves by itself. A turn or background work that already runs
  there goes on until the pick, which stops background work and refuses while a
  turn runs. After a restart the question is asked again.
- A thread whose session is gone (Claude Code deletes old ones) goes on in a new
  one with its next message (`Actor::open_anew`): the agent first gets the
  thread's last messages as context, and the chat says so in one line. If Inline
  doesn't give those messages, the chat says that and the message waits.
- An opened session is saved in the ledger (`v2_imports`) before Inline is asked
  to record it, so a dropped connection or a restart only delays it: the pass
  that brings in the conversation connects it first and is retried until done.
- Turns taken later in the native app reach an idle thread within seconds: it
  is checked every 5 s, or every 30 s once the session was untouched for an
  hour (`IMPORT_QUIET_CATCH_UP`), and before work resumes.
- Claude gets Inline's note on the owner's message (`<inline-message/>`) through
  a `UserPromptSubmit` hook (`crates/agent-driver-claude/src/harness/prompt_notes.rs`).
  As a message of its own it would carry Claude Code's non-user mark, which
  small models read onto the owner's words and refuse them.
- A session open in another client is said to be, with "Fork here"; the next
  message tries again and runs what waited first (`hold.rs`, `Actor::held`).
- `/release` or `/terminal` stops the turn and its background work, drops the
  messages that still wait, and posts the command to continue once the session
  has closed (Codex `thread/closed`, Claude's process exit): continuing it
  before that fails. A message that comes in while it closes opens it again
  instead. Do not drive one session from two clients at once.
- OpenCode 2.2+ shares the live session with the owner's terminal: `/terminal`
  gives the `opencode --session <id>` command.

## Settings and presentation

- Agent Settings (and the composer chain) show model, reasoning, permissions,
  folder, context and compact for a thread (`bridge/v2/settings.rs`). Values
  come from the provider's live catalog and apply from the next message.
- New threads run in full access (`bypassPermissions` for Claude,
  `:danger-full-access` for Codex) when the provider lists it and the host
  allows it; a person's pick wins. Codex managed requirements stay
  authoritative.
- Output mode (`AgentOutputMode`, `bridge/v2/render.rs`): **Detailed**
  (default) shows prose plus grouped, collapsible tool rows and a separate final
  answer; **Friendly** shows only short prose updates and the answer.
  Approvals, questions and errors are cards in both. A message typed while a
  card is open goes to the agent, which reads it once the card is answered. One
  the agent had not read when its turn was cut off ("No, and tell Codex what to
  do differently", `/stop`) runs next: Codex drops those, so its driver says so
  (`InputFact::Unread`). A consumed steer ends the current progress message.
- Approvals, plans, questions, reviews and suggestions render as native blocks
  (`bridge/v2/blocks/`). Approving needs the approve grant; any grant may answer
  a question.
- Installed provider skills are published to the bot (`setMySkills`,
  `setMyCommands`) at startup and on a five-minute check
  (`bridge/v2/skills.rs`). `/skill-name` invokes one; Inline commands and
  provider commands win name collisions.

## Inline tools for agents

The bot-authenticated catalog is `TOOL_CATALOG` in
`crates/agent-bridge/src/group/tools.rs`, served by `bridge/v2/tools.rs`:

- Read: `get_current_context`, `get_chat`, `get_messages`, `get_history`,
  `read_link`, `search_messages` (with `all_threads`: the 15 most recently
  active threads), `search_chats`, `list_my_threads`, `get_reactions`,
  `list_pins`, `get_related_threads`, `find_contacts`.
- Write: `send_message`, `add_reaction`, `remove_reaction`, `pin_message`,
  `unpin_message`, `edit_own_message`, `create_chat`, `start_subthread`,
  `show_files`, `follow_thread`, `notify_owner`.
- Owner DM lead: `spawn_thread`, `send_to_thread`, `stop_thread`,
  `list_tasks`, `wait_tasks`, `suggest_thread`.
- Cards: `report_findings`, `ask_next_step`, `suggest_prompts`.

Rules:

- Every call is bound to the work's session and checked against the bot's own
  access; a link never broadens access. Pins, edits, chat creation and
  attachments require a person to have asked.
- Message text (`send_message`, `edit_own_message`, `create_chat`,
  `notify_owner`) takes up to 100,000 UTF-16 units (`MAX_TEXT_UTF16`); task
  briefs and directions up to 8,000 characters. Longer text fails with its
  size, never a silent cut. A refused message returns the server's reason.
- There is no arbitrary HTTP, raw RPC, CLI, general filesystem or owner-token
  access.
- Transport: Codex dynamic tools; Claude in-process SDK MCP server `inline`;
  OpenCode 2.2+ client MCP (`inline_*`); ACP providers stdio MCP through a
  hidden Inline child with an ephemeral per-session capability and no
  credentials.

### Task subthreads from the bot DM (bridge v2)

The owner DM's session is the lead (`bridge/v2/lead.rs`). `spawn_thread`
starts a task in a new DM subthread with its own session (fresh from the brief,
or `context: "fork"` from the lead's conversation), inheriting model,
reasoning, permissions and project unless set. At most five tasks run at once
(`MAX_RUNNING_TASKS`). `send_to_thread` delivers like a typed message
(`mode: "steer"`), or `"queue"`, `"note"`, with optional `interrupt`.
`wait_tasks` waits up to 15 seconds. A task's answer reaches the lead with its
next input, and pending reports survive restarts. Once all the tasks it waits
for are over the lead goes on by itself, in one turn with their results. A task
that waits for a person or a usage limit, or was cut off, isn't over; a failed
or stopped one is. After a Stop, `/release` or `/clear` the lead waits for the
owner, and after 50 such turns in a row too. `/stop` in the DM, and its Stop
button, also stop running tasks. DM subthreads need no mention.

### Context in other threads (bridge v2)

On first joining a group thread, reply thread or subthread the agent receives
recent messages (up to 40 messages / 24 KiB) and where the thread hangs.
`notify_owner` posts to the owner DM, where the lead sees it with its next
input.

## Files and media

- Inbound media is downloaded once (HTTPS only, no redirects, 15 s to connect,
  30 s without data, 500 MB limit, `bridge/runtime/content.rs`) into a private
  cache and passed to the provider as local files. Names, captions and contents
  are untrusted.
- `show_files` puts 1 to 10 files in the thread before the agent's answer,
  without an alert (`bridge/v2/show_files.rs`). A PNG or JPEG up to 40 MB goes
  as a photo, an `.mp4` as a video (without `ffprobe` and `ffmpeg` as a file),
  a `.html` page up to 256 KiB as a message widget, the rest as files, other
  videos too; 500 MB in all. Files come from the workspace or the inbound
  cache; pictures, videos and pages also from the temporary folder. Hidden
  files, `.env` files and the bridge's own files are refused, and then none of
  the call's files is sent.
  `return_attachment`, its older form, is still answered for Codex threads that
  began with it.
- Message widgets: one `<iframe title id height>` block per message renders as
  sandboxed HTML. A widget's `inline.action(name, payload)` (payload up to
  4 KiB) arrives as `[Widget call] …` input from the clicking viewer under the
  same access rules.

## Project folders

A thread's folder is chosen in Agent Settings until a session works there
(`bridge/v2/folders.rs`). Choices, each once by canonical path under an opaque
id:

- **No project**: a new folder under `~/Documents/Inline/<date>/`
  (`bridge/v2/workspaces.rs`).
- The bot's default folder (setup `--folder`).
- Folders the provider knows: Codex projects, Claude Code roots in
  `.claude.json`.
- Folders registered on the host:

```bash
inline bridge workspace add /path/to/project --provider codex
inline bridge workspace list --provider codex
```

Pass `--provider` when several providers are configured. Absolute paths never
travel in settings payloads; other devices pick among these folders but cannot
browse the host.

## Updates and restarts

Implemented in `bridge/update_supervisor.rs` and `bridge/update_activity.rs`.

- A staged update applies once active work and pending publication finish;
  idle open sessions do not block it. Automatic activations are at least six
  hours apart. `inline update` asks for adoption at the next idle moment,
  skipping the spacing but not the idle wait or the trial.
- A thread holding an update for 24 hours without progress is asked to wrap up;
  after five more minutes the update proceeds.
- Crashes and failed health checks during the trial roll back;
  `inline bridge rollback` restores the previous runtime after active work.
  `inline bridge refresh` refreshes the retained supervisor when idle.
- `status` and `doctor` show the running version, the supervisor's version and
  pending updates. The binary in the bridge `bin` directory is the supervisor's.
- Restarts keep session bindings, thread settings and durable delivery records.
  A session a crash left at "Working" is reported idle at the next start.
  A message that never reached the agent runs after the restart, read again
  from Inline, so an edit counts and a deleted one does not run. Until Inline
  answers it waits like any message whose thread can't be looked up
  (`Runtime::hold`): newer ones in its chat go after it, its sender hears about
  it, and `/stop` drops it. After about five minutes it is refused; while not
  even that reaches Inline, it goes on waiting. Waiting messages do not hold an
  update. One that may have reached the agent is settled with the session and
  never sent twice. A `/new` task or a widget press can't be read back: its
  sender is asked to repeat it.
- Before a store schema migration, a sibling backup of the bridge database is
  written. Stop every bridge process before restoring one.

## Background service and state

```bash
inline bridge status
inline bridge doctor
inline bridge logs --lines 100   # 1..500
inline bridge start | stop | restart
inline bridge uninstall          # removes only the service definition
```

- macOS: LaunchAgent
  `~/Library/LaunchAgents/chat.inline.agent-bridge.<owner-user-id>.plist`.
  Linux: systemd user unit
  `~/.config/systemd/user/chat.inline.agent-bridge.<owner-user-id>.service`;
  setup tries `loginctl enable-linger` so the bridge survives logout.
  Debug builds use the label `chat.inline.agent-bridge.dev.<owner-user-id>`.
- State: `~/.local/share/inline/bridge/accounts/<owner-user-id>/` (manifest,
  credential envelope, service binary, control socket, logs, provider state).
  Debug builds use `~/.local/share/inline-dev`; `INLINE_DATA_DIR` overrides.
- One account service supervises all providers; a provider restart does not
  stop the others.
- Each start, the supervisor asks the owner's login shell for its `PATH` and
  appends folders the `PATH` saved at setup lacks, so agents installed later
  (or a setup from Inline for Mac) still find `node`, Homebrew and version
  managers; the saved folders stay first (`bridge/login_path.rs`).
- On Unix a supervisor holds an installation-local ownership lock and runs the
  provider in its own process group, which it stops if the service is
  force-killed.
- Trace detail: a `trace` file in the account folder, or the hidden
  `inline bridge run --trace`. Traces carry ids, methods, event kinds and
  timings, never message text, paths or credentials.
- The release macOS CLI is signed as `chat.inline.cli`, so network-volume
  permission prompts appear once; ad-hoc dev builds may prompt again.

## Troubleshooting

1. `inline bridge status`, then `inline bridge doctor`.
2. `inline bridge logs --lines 100` (bounded, redacted).
3. `inline bridge restart`.
4. Rerun `inline setup <provider>` to repair the binary, provider record,
   command catalog and service definition.

See also [diagnostics](diagnostics.md).

## Security boundary

- Bot credentials and the control token live in private local files and are
  never passed to provider processes; provider auth stays in provider stores.
- Provider executables are resolved and stored as exact paths; doctor probes
  Amp through the stored host CLI path.
- The service has no public listener; it is reached only through its owner-only
  control socket.
- Shared chats are treated as potentially public. Admission is by grant, never
  by chat membership; a mention addresses a bot but never authorizes one.

