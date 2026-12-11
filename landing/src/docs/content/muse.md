---
title: "Muse"
description: "Bridge your Muse main chat into Inline as a personal bot. Experimental and unofficial."
---

The Muse bridge brings your [Muse](https://muse.ai) main chat into Inline as
a personal bot. You talk to it in its DM; the bridge relays the conversation
to Muse and back. It runs on your machine through the Inline CLI.

**Experimental and unofficial.** This is not affiliated with or endorsed by
Meta. The bridge uses the same private protocol as Muse's web app, signed in
with your own muse.ai account, and may stop working at any time. Use it at
your own risk.

## Before you begin

- A Muse account, in a region where Muse is available (see
  [Outside Muse's regions](#outside-muses-regions) otherwise).
- Google Chrome or Chromium on the machine. The bridge keeps its own Chrome
  profile and opens it only to sign in or renew the session.
- The [Inline CLI](/docs/cli), signed in to Inline.

## Set up

```bash
inline setup muse
```

Setup opens a Chrome window on a profile the bridge owns. Sign in to Muse
there and **keep "Remember this device" checked**. Setup then creates an
Inline bot named after your Muse, and starts the bridge service (launchd on
macOS, a systemd user unit on Linux).

Open the bot's DM in Inline and send a message. Use `--name` to name the bot
yourself, and `--chrome PATH` if Chrome isn't in the usual place.

## Staying signed in

Muse ends a web session after about a week. When that happens, the bridge
signs back in by itself with the remembered device, the same "Log in" button
muse.ai shows you, so you don't have to do anything.

If Muse asks for a code instead (for example, "Remember this device" was off,
or you signed out of that device), the bot tells you in its DM. Run
`inline setup muse` again to sign in. Messages you send meanwhile wait and
are delivered once you do.

## What goes through

| | Inline → Muse | Muse → Inline |
| --- | --- | --- |
| Text and replies | Yes | Yes, streamed as Muse writes |
| Images and cards Muse makes | — | Yes |
| Pictures (JPEG, PNG, GIF, WebP) | Yes; photos over 2 MB are shrunk to fit | — |
| Other files | Not possible; the bot tells you | — |
| Reactions | Yes | Yes |
| Typing | — | Yes, while Muse works |
| Questions with choices | Tap a choice, or type it | Shown as buttons |
| Edits and deletions | Not possible in Muse; the bot tells you | — |
| Messages you send in muse.ai | — | Appear as sent by you (`/mirror off` to stop) |

- Messages from before setup are not imported.
- Deleting a message that is still waiting to deliver cancels it.
- Only you can use the bot unless you share it (below).

## Share your Muse

`/share @name` lets someone else use the bot. They can message it directly,
or mention it in any chat the bot is in. `/unshare @name` stops it, and
`/share` alone lists who has access.

- Each Inline chat gets its own side chat in your Muse, so conversations
  don't mix, and answers go back to the chat they came from.
- Because the bot acts with your Muse account, only share it with people you
  trust with that.

## Commands

| Command | What it does |
| --- | --- |
| `/status` | Connection, and any messages waiting to deliver |
| `/mirror on` or `/mirror off` | Show messages you type in muse.ai as yours |
| `/share @name`, `/unshare @name` | Let someone else use the bot, or stop |
| `/help` | What the bridge does |

Any other text goes to Muse as typed.

## Outside Muse's regions

If muse.ai doesn't load where the machine is, route Muse through a SOCKS5
proxy in a region it serves:

```bash
inline setup muse --socks5 127.0.0.1:1080
```

The proxy is saved, so later runs of `inline setup muse` keep it. Pass
`--no-socks5` to stop using it.

## Remote Linux server

Sign-in needs a Chrome window. On a server without a desktop, sign in on a
machine that has one, export your muse.ai and meta.com cookies as JSON
(DevTools or a cookie-export extension), and pass the file:

```bash
inline setup muse --import-cookies muse-cookies.json
sudo loginctl enable-linger "$USER"
inline bridge status
```

Delete the export afterwards. Chrome or Chromium is still needed on the
server to renew the session; a snap-packaged Chromium may not be able to use
the bridge's profile, so prefer Google Chrome or a distribution package.

## Troubleshooting

- **"Muse sign-in needed"** in the bot's DM or in `/status`: run
  `inline setup muse` to sign in again.
- **"muse.ai is unreachable"**: the machine is offline, or the proxy is
  down. The bridge retries on its own.
- **"muse.ai did not load"**: Muse may not be available where the machine
  is; see [Outside Muse's regions](#outside-muses-regions).
- `inline bridge status`, `inline bridge doctor`, and `inline bridge logs`
  cover the service.

## Privacy

- The bridge's Chrome profile, with your muse.ai sign-in, lives owner-only in
  `~/.local/share/inline/muse/`.
- Local state (message id mapping, cursors, and the text of messages still
  waiting to deliver) lives in the bridge's private folder on your machine.
- Nothing about your Muse account is sent to Inline's servers beyond the
  messages you exchange with the bot and its name and avatar.

## Source

- [Relay core](https://github.com/inline-chat/inline/tree/main/crates/relay)
- [Muse client and connector](https://github.com/inline-chat/inline/tree/main/crates/muse)
- [CLI integration](https://github.com/inline-chat/inline/blob/main/cli/src/bridge/muse.rs)
