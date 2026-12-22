---
title: "Set Up an Agent"
description: "Connect an agent to an Inline bot."
---

## Setup Prompt

Paste this into your favorite LLM so it can do the setup itself.

```text
Set up this agent as a bot in Inline:
https://inline.chat/docs/agents.md
```

Ideally specify which of your agents you want to bring and whether it's local or remote. For example:

```text
Set up my local OpenClaw as a bot in Inline:
https://inline.chat/docs/agents.md
```

## Inline for Mac

If you have the macOS app, we have a wizard for setting up your local agents. It sets up the CLI, finds your harnesses, installs the plugins, configures them, creates a bot, authenticates the plugin, and opens the chat ready to use. It may be brittle given the number of moving parts, so if it fails, try those steps manually.
Open **Inline → Settings → Bots → Set Up Agent…** or choose **Set Up an Agent…** from the app menu.

## Before you start

Install the agent on the machine that will run it, and sign in to it there:

- Codex: 0.146 or newer. Run `codex login`.
- Claude Code: 2.0.32 or newer. Run `claude`, then `/login`. CLI 0.7.19 and
  earlier also need Node.js 22 or newer and npm.
- Hermes and OpenClaw: follow their guides below.

Inline does not install these for you. Setup checks them and tells you what is
missing.

The agent works in your home folder unless you pass `--folder /path/to/project`
to `inline setup`.

## Using the CLI

Check the CLI:

```bash
inline --version
```

[Install](/docs/cli) it if missing:

```bash
curl -fsSL https://inline.chat/cli/install.sh | sh
```

Sign in if needed:

```bash
inline login --browser --no-open
```

This prints a URL and a 6-digit code. Open the URL, sign in, and enter the code
in the browser. Keep the command running until it finishes.

For an existing remote Hermes, follow [Hermes on Umbrel or a server](/docs/hermes)
first. Run the CLI in the same container, service user, and profile as the
existing agent. Discovery does not search remote machines or other containers.

Find installed agents:

```bash
inline agents discover
```

Set up every installed, signed-in agent on this computer in one run:

```bash
inline setup
```

It signs you in if needed, creates a bot for each agent, starts the background
bridge once, and reports which agents are ready. Agents that aren't installed
or signed in are skipped with what to do. Limit it with `--only codex,claude`.

Agents and scripts should select the current runtime explicitly:

```bash
inline agents setup --target codex
```

Hermes and OpenClaw run their own service; set them up by name.

Targets are `codex`, `claude` (Claude Code), `opencode`, `amp`, `antigravity`, `pi`,
`grok` (Grok Build), `hermes`, and `openclaw`.

The agent's bot is private: only you can message it, and nobody else sees a
composer for it or can mention it. Share it during setup with `--share-user ID`,
`--share-space ID` or `--admin ID`, or later from the bot's chat info under
**Shared With**. See [Who Can Message a Bot](/docs/creating-a-bot#who-can-message-a-bot).

Support status:

- Codex: stable.
- Claude Code: beta.
- OpenCode: beta.
- Amp: experimental.
- Antigravity: experimental.
- Pi: experimental.
- Grok Build: experimental.
- Hermes Agent: beta.
- OpenClaw: experimental.

## Native Codex and Claude bridge

Codex and Claude Code run on the native bridge (v2). Each thread has one native
session per agent, with work state, settings, approval and question
interactions, and controls.

OpenCode 2 and Amp also use bridge v2 through ACP, with a separate process and
session for each chat. OpenCode 0.x/1.x is paused with a setup notice until you
upgrade to OpenCode 2. Amp always runs the adapter Inline verifies; after an
update the bridge installs the new one itself, and pauses Amp with a setup
notice only if that fails (`inline agents setup --target amp` reinstalls it).

Antigravity uses bridge v2 through the CLI's built-in ACP server (`agy acp`), with
a separate process and session for each chat. It needs Antigravity CLI 1.5 or
later. Sign in once on the bridge machine with `agy acp --login` (or an
interactive `agy` session) before setup.

Pi (1.8 or later) runs on bridge v2 through its RPC mode, one process per
chat, on ordinary Pi sessions you can reopen in the terminal with
`pi --session <id>`. Pi has no approval prompts, so it always works with full
access in the bot's folder.

Grok Build works the same way through its built-in ACP server
(`grok agent stdio`). It needs Grok Build 2.0 or later. Sign in once on the
bridge machine with `grok login` (or set `XAI_API_KEY`) before
`inline setup grok`. The model, reasoning effort and Agent, Plan or Ask mode
can be changed per thread.

Advertised provider commands are forwarded to the current session, including
OpenCode `/compact`. Amp explains alternatives when compaction is unavailable.
If an older saved session cannot be resumed, its binding stays intact; retry
or use `/new` to explicitly start a fresh conversation.

### Sessions you already have

Continue a Codex or Claude Code session you started in the terminal or the
desktop app. In the bot's DM, send:

```text
/sessions
/sessions login bug
```

The first lists the sessions on the bridge machine, newest first; words after it
narrow the list. Pick one and it opens in its own thread with the whole
conversation. You can also paste `claude --resume <id>`, a `codex://threads/…`
link or a session id.

Turns you take later in the terminal or app show up in the thread within
seconds, and what you do in Inline is part of the same session. Codex lets one
app write to a session at a time: send `/release` in the thread before you go
back to the terminal, or wait a minute after the last reply.

### Skills

Skills installed for Codex, Claude Code, OpenCode, Amp, Antigravity, Pi or Grok Build on the bridge machine
work in Inline. The bridge publishes their names and descriptions to Inline
when it starts and checks for changes every few minutes, using the skills
available in the bot's default folder.

- Type `/skill-name` in a thread to run one. Skills whose names fit the command
  menu also appear in compose autocomplete, with `-` shown as `_`.
- Choose one for a Skilled Agent in the bot's settings on iOS or macOS. The
  agent then uses that skill whenever it's mentioned.

Inline's own commands, such as `/status`, take priority over a skill with the
same name.

Upgrading from an earlier CLI needs no setup. Existing conversations continue
in their Codex or Claude session, or start a fresh one when that session is no
longer on the machine. For a bridge installed before the new updater, wait until
your agents are idle before the first upgrade, then run `inline bridge restart`
once using the newly installed executable.

Once enrolled, managed updates wait for active work and pending replies to
finish; idle sessions don't hold them back. Automatic runtime activations are
spaced at least six hours apart, so the terminal and background bridge can
temporarily report different versions; running `inline update` yourself switches
the bridge at its next idle moment. `inline bridge status` shows the version the
background bridge runs. Homebrew-owned CLI executables
stay managed by Homebrew; the enrolled background bridge can update independently.
Check the installed binary and provider paths with `inline bridge doctor --json`.
If another CLI installation shadows it on PATH, use the updated executable’s
full path for these commands.

## Verify

Setup prints `{name} is ready in Inline.` with the bot's username. With `--json`,
a ready setup has:

- `status: "ready"`
- `service.ready: true`
- A bot username and `openUrl`

Open the bot via CMD+K or search on iOS and start chatting.

## Status

Check a local bridge (for Codex/Claude/OpenCode/Amp/Antigravity/Grok Build setups that use our bridge):

```bash
inline bridge status
```

Check Hermes:

```bash
hermes inline status --json --probe
```

Check OpenClaw:

```bash
openclaw channels status --channel inline --probe --json
```

---

[OpenClaw](/docs/openclaw) · [Hermes Agent](/docs/hermes) · [Local-agent boundaries (Technical)](/docs/technical/local-agents)

## Source

- [CLI agent discovery and setup](https://github.com/inline-chat/inline/tree/main/cli/src/agents)
- [Coding-agent bridge reference](https://github.com/inline-chat/inline/blob/main/cli/docs/local-agent-bridge.md)
