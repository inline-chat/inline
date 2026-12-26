# 0.1 alpha

The first build of Inline for the web meant for daily use by the team (Gate 2 in the architecture plan), served at `https://alpha.inline.chat`.

**Internal preview, team only** (Mo, 7 December 2026: strictly experimental, for our dev only; users should not get it). Against the production API, sign-in refuses an account outside the team: its new session is revoked before it is saved, and the sign-in screen says it is an internal preview (`src/app/preview-gate.ts`, the sign-in model's `admitAccount`). A session saved before the gate shipped (7 December 2026) is not re-checked. The site is `noindex` (meta tag, `X-Robots-Tag`, `robots.txt` disallowing everything), and nothing public links to it: not the website, the apps, the docs or emails. Keep it that way. The version is `package.json`'s, shown in Settings → About with the build ID, and sent as `clientVersion` when signing in.

## What it covers

Sign-in (email, phone, Google, Apple), the sidebar (inbox, all, archived), chats and threads in panes and tabs, the timeline (load more both ways, jumps to replies and pins, unread line, saved reading place, sticky sender avatars and a floating day header), the composer (rich text, mentions, replies, edits, quotes, drafts, attachments), reactions, message actions and selection, find in chat, quick search, chat info, settings, local notifications and the unread badge, offline start from the local cache, multi-tab with one connection.

## Known limits

- Message search (Cmd/Ctrl+K) covers messages already on this device. The server's search over all history (`SEARCH_MESSAGES_GLOBAL`) answers only on the V3 connection, and the web uses V2 (`core.md`, "V2 by default").
- No chat folders. Chats are moved in the sidebar with the mouse only (no keyboard way, and not by touch).
- Notifications arrive only while an Inline tab is open (no Web Push yet).
- No calls.
- Qualified on Chrome and Edge. Safari's engine went through the main paths on a Mac (sign-in, chats, two windows, photos, voice messages, input methods, offline start), but not Safari itself. On an iPhone only the simulator's Safari was tried: opening a chat, flinging through its history and jumping back. Firefox was not tried.
- The first paint loads about 204 kB of compressed JavaScript, over the 200 kB target (CI holds it at 208).
- Videos other than MP4 are sent as files, and a video the browser cannot play offers a download instead.

Report problems in the Inline team chat with the build ID from Settings → About.
