---
title: "Grok Bot"
description: "Bridge each of your Grok bots into Inline as its own bot. Experimental and unofficial."
---

The Grok Bot bridge gives each of your bots on [grok.com/bot](https://grok.com/bot)
its own bot in Inline. You talk to each one in its DM; the bridge relays the
conversation to that bot in Grok and back. It runs on your machine through
the Inline CLI.

**Experimental and unofficial.** This is not affiliated with or endorsed by
xAI. The bridge uses the same private API as Grok Bot's web app, signed in
with your own grok.com session, and may stop working at any time. Use it at
your own risk. We'll replace it with an official integration when one exists.

This is for Grok Bot, the multi-bot product at grok.com/bot, not the Grok
chat assistant.

## Before you begin

- A grok.com account with at least one Grok bot.
- Google Chrome or Chromium on the machine, to sign in to grok.com.
- The [Inline CLI](/docs/cli), signed in to Inline.

## Set up

```bash
inline setup grok-bot
```

Setup opens a Chrome window on a profile the bridge owns. Sign in to
grok.com there; the window closes on its own. Setup then:

- creates an Inline bot for your main Grok bot, named after it, and one for
  each of your other Grok bots;
- gives each bot its Grok avatar;
- starts the bridge service (launchd on macOS, a systemd user unit on Linux).

Open a bot's DM in Inline and send a message. Use `--name` to name the main
bot yourself, and `--chrome PATH` if Chrome isn't in the usual place.

## Keeping in sync

While the bridge runs, it follows your bots in Grok:

- A bot you create in Grok gets its own Inline bot, and its chat opens in
  your sidebar.
- A bot you delete in Grok has its Inline bot deleted and its chat closed,
  after a few minutes to be sure it is really gone. If most of your bots
  vanish from Grok's list at once, the bridge keeps them and tells you, in
  case the list was cut short.
- A new name or avatar in Grok is shown on the Inline bot, unless you renamed
  it or set its photo yourself.
- If you delete one of these bots in Inline, that Grok bot isn't mirrored
  anymore. Run `inline setup grok-bot` again to bring it back.

Inline limits how many bots an account can have. If you're at the limit, the
main bot tells you which Grok bot couldn't be added; it's added once a slot is
free.

Notices like these appear in the main bot's DM.

## What goes through

| | Inline → Grok | Grok → Inline |
| --- | --- | --- |
| Text | Yes | Yes |
| Files and photos (up to 10 MB) | Yes | Yes |
| Reactions | Yes, one per message as in Grok | Yes |
| Typing | — | Yes, while the bot works |
| Questions with choices | Tap a choice, or type it | Shown as buttons |
| Edits and deletions | Not possible in Grok; the bot tells you | — |
| Messages you send in grok.com | — | Appear as sent by you (`/mirror off` to stop) |

- Messages from before setup are not imported.
- For now the bots only answer you, in their DMs and the threads under them. In
  any other chat, and to anyone else, they say so. Answering other people and
  chats is coming soon with an update.

## Commands

| Command | What it does |
| --- | --- |
| `/status` | Connection, and any messages waiting to deliver |
| `/stop` | Stop the bot's current answer, like the stop button in grok.com |
| `/mirror on` or `/mirror off` | Show messages you type in grok.com as yours |
| `/share @name`, `/unshare @name` | Choose who else may use this bot; for now it only answers you |
| `/help` | What the bridge does |

Any other text goes to your Grok bot as typed. The bots work with your Grok
account, so only share them with people you trust with that.

## Remote Linux server

Sign-in needs a Chrome window, so a server without a desktop can't sign in
by itself. Export your grok.com cookies as JSON from a signed-in browser
(DevTools or a cookie-export extension) and pass the file:

```bash
inline setup grok-bot --import-cookies grok-cookies.json
sudo loginctl enable-linger "$USER"
inline bridge status
```

Only the `sso` cookie is kept; delete the export afterwards. Without Chrome
on the server, avatars are drawn from each bot's color and shape instead of
read from Grok.

## Troubleshooting

- **"Grok signed this bridge out"** in the main bot's DM, or **"sign-in
  needed"** in `/status`: run `inline setup grok-bot` to sign in again.
  Messages you send meanwhile are delivered once you do.
- **"Google Chrome or Chromium is needed"**: install one, or pass
  `--chrome PATH` or `--import-cookies`.
- **A Grok bot has no Inline bot**: check the main bot's DM for a notice. At
  the bot limit, delete a bot you don't use; deleted in Inline, run setup
  again.
- `inline bridge status`, `inline bridge doctor`, and `inline bridge logs`
  cover the service.

## Privacy

- The bridge keeps only your grok.com `sso` cookie, owner-only, in
  `~/.local/share/inline/grokbot/`, along with its Chrome profile and the
  avatars it draws.
- Local state (message id mapping, cursors, and the text of messages still
  waiting to deliver) lives in the bridge's private folder on your machine.
- Nothing about your Grok account is sent to Inline's servers beyond the
  messages you exchange with the bots and their names and avatars.

## Source

- [Relay core](https://github.com/inline-chat/inline/tree/main/crates/relay)
- [Grok Bot client and connector](https://github.com/inline-chat/inline/tree/main/crates/grok-bot)
- [CLI integration](https://github.com/inline-chat/inline/blob/main/cli/src/bridge/grok_bot.rs)
