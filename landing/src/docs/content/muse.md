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
- Google Chrome, Chromium, Brave or Microsoft Edge on the machine. The bridge
  keeps its own browser profile and opens it only to sign in or renew the
  session.
- The [Inline CLI](/docs/cli) 0.7.27 or later, signed in to Inline. Until
  0.7.27 is a stable release, Muse is in the alpha channel:

  ```bash
  curl -fsSL https://inline.chat/cli/install.sh | INLINE_CLI_CHANNEL=alpha sh
  ```

  An installed CLI switches with `inline update --channel alpha`.

## Set up

```bash
inline setup muse
```

Setup opens a Chrome window on a profile the bridge owns. Sign in to Muse
there and **keep "Remember this device" checked**. Setup then creates an
Inline bot named after your Muse, and starts the bridge service (launchd on
macOS, a systemd user unit on Linux).

Over SSH, or on Linux without a desktop, setup asks in the terminal instead:
your Muse email or mobile number, then the code Muse sends you. It types your
answers into the bridge's own Chrome, running without a window, and keeps
"Remember this device" checked. Pass `--terminal` to sign in this way on a
machine with a screen too.

Open the bot's DM in Inline and send a message. Use `--name` to name the bot
yourself, and `--chrome PATH` to pick the browser.

- Set the bridge up on one machine per Muse account.
- The Muse sign-in belongs to the machine's user: every Inline account set up
  for Muse on it uses the same Muse account.

## Staying signed in

Muse ends a web session after about a week. When that happens, the bridge
signs back in by itself with the remembered device, the same "Log in" button
muse.ai shows you, so you don't have to do anything.

If Muse asks for a code instead (for example, "Remember this device" was off,
or you signed out of that device), the bot tells you in its DM once its next
try to sign back in fails too, about a minute later, and names the machine to
run `inline setup muse` on. Messages you send meanwhile wait and
are delivered once you do. A code Muse emails you around then came from the
bridge trying to sign back in; you can ignore it.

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
- When Muse stops for something only muse.ai can settle, such as its usage
  limit or an action waiting for your approval, the bot says so in the chat.
- Deleting a message that is still waiting to deliver cancels it.
- Only you can use the bot unless you share it (below).

## Share your Muse

`/share @name` lets someone else use the bot. They can message it directly,
or mention it in any chat the bot is in. `/unshare @name` stops it, and
`/share` alone lists who has access.

- Each Inline chat gets its own side chat in your Muse, so conversations
  don't mix, and answers go back to the chat they came from.
- If you write in one of those side chats yourself, it becomes yours: Muse's
  answers there stay in Muse, and the next message from that Inline chat opens
  a new one.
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

- Only SOCKS5 proxies without a password work; HTTP proxies don't.
- An SSH server in the right region gives you one:
  `ssh -N -D 1080 user@server` keeps a proxy open at `127.0.0.1:1080`.

## Remote Linux server

On a server, sign in from the terminal as above, and keep the bridge
running after you log out:

```bash
inline setup muse
sudo loginctl enable-linger "$USER"
inline bridge status
```

- The server needs Google Chrome or a Chromium from the distribution's
  packages. On Debian or Ubuntu (x86-64):
  `curl -fsSLO https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb && sudo apt install ./google-chrome-stable_current_amd64.deb`.
  On ARM (Raspberry Pi OS, Debian): `sudo apt install chromium`.
  Ubuntu's snap Chromium can't use the bridge's profile, so setup refuses it;
  setup names what to install when it finds no usable browser.
- Running as root or in a container works; the bridge starts Chrome without
  its sandbox then. Its output goes to `~/.local/share/inline/muse/chrome.log`.
- Without systemd user services (most containers, WSL without systemd), setup
  stops before signing in. Pass `--no-service` and keep the
  `inline bridge run --config …` command it prints running yourself.
- If muse.ai asks for a security check that needs a browser window, sign in
  on a machine with a screen instead. Export your muse.ai and meta.com
  cookies there with a cookie-export extension (a JSON list) and pass the
  file with `inline setup muse --import-cookies muse-cookies.json`. A
  Playwright storage-state file works too. Delete the export afterwards.

## Troubleshooting

- **"can't reach muse.ai until you sign in again"** in the bot's DM, or
  "sign-in needed" in `/status`: run `inline setup muse` on the machine it
  names.
- **"muse.ai is unreachable"**: the machine is offline, or the proxy is
  down. The bridge retries on its own.
- **"muse.ai did not load"**: Muse may not be available where the machine
  is; see [Outside Muse's regions](#outside-muses-regions).
- **"Chrome stopped"** or **"Chrome DevTools closed"**: the browser crashed
  or couldn't start; the message names the log with its output.
- **"Muse setup can't finish here"**: the machine has no service manager for
  this user; see [Remote Linux server](#remote-linux-server).
- `inline bridge status`, `inline bridge doctor`, and `inline bridge logs`
  cover the service.

## Privacy

- The bridge's Chrome profile, with your muse.ai sign-in, lives owner-only in
  `~/.local/share/inline/muse/`. Its cookies are not encrypted with your
  system keychain (the bridge runs without a login session), so treat the
  folder like an SSH key. Deleting it signs the bridge out of Muse.
- Local state (message id mapping, cursors, and the text of messages still
  waiting to deliver) lives in the bridge's private folder on your machine.
- Nothing about your Muse account is sent to Inline's servers beyond the
  messages you exchange with the bot and its name and avatar.

## Source

- [Relay core](https://github.com/inline-chat/inline/tree/main/crates/relay)
- [Muse client and connector](https://github.com/inline-chat/inline/tree/main/crates/muse)
- [CLI integration](https://github.com/inline-chat/inline/blob/main/cli/src/bridge/muse.rs)
