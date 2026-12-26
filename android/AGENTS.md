# Instructions for Android

## Scope

- `android/` is the native Android app. It is early: signing in, the chat list, reading and sending text work. Nothing is released.
- Kotlin and Jetpack Compose, Android 11 and later (`minSdk` 30). The database, networking and lists are the platform's own or ours, never a cross-platform toolkit.
- Two choices are still open on purpose, and the code keeps both sides swappable: which message list, and whether connection and sync stay in Kotlin or come from the shared Rust core. See [Open choices](#open-choices).
- Why this stack, with measurements: `../../secret-sauce/.context/2026-12-26-android-stack-decision.md` (private, path from `android/`).

## Setup

1. `brew install openjdk@21`. Gradle comes with the project (`gradlew`); don't install it.
2. Android's command line tools at `~/Library/Android/sdk/cmdline-tools/latest`, then with its `sdkmanager`: `platform-tools`, `platforms;android-37.2`. Google asks you to accept its licence; that is for a person to do. Android Studio is optional.
3. For a virtual phone also `emulator` and `system-images;android-37.0;google_apis;arm64-v8a`, then `avdmanager create avd -n inline -d pixel_9a -k "system-images;android-37.0;google_apis;arm64-v8a"`. 2 GB of memory and 6 GB of storage in its `config.ini` are enough (`hw.ramSize`, `disk.dataPartition.size`).

All of it takes about 10 GB. On a real phone: turn on Developer options, USB debugging, connect it, and allow this computer on its screen.

## Commands

From the repository root, `bun run android <command>`:

| Command | What it does |
| --- | --- |
| `test ['*SyncTest*']` | The core's tests on this computer, in seconds. No phone. |
| `check` | What CI runs: all tests, lint, debug and release builds. Waits its turn in the build line. |
| `run` | Installs and opens the debug app, which talks to a server on this computer (port 8000). |
| `run demo` | The same with a release build and a made-up account. Judge speed only with this one. |
| `compare` | Scrolls the made-up chat in each of the app's lists and prints what the frames cost. Only a real phone's numbers count. |
| `emulator`, `stop` | Starts the virtual phone without a window; stops it and Gradle. |
| `shot <file.png>`, `log` | A picture of the screen; the app's log. |

`bun run android run -Pinline.server=https://…` builds the debug app for another server.

## Modules

| Module | What it is |
| --- | --- |
| `:protocol` | Kotlin classes made by Wire from `../proto/core.proto` while building. Nothing is checked in. |
| `:core` | Everything that isn't a screen: connection, sync, database, sending, signing in. Plain Kotlin without Android, so its tests need no phone. `src/testFixtures` has a pretend server, which the demo account uses too. |
| `:timeline` | The message list. It gets finished `Row`s and knows neither the core nor the protocol. |
| `:app` | Screens in Compose, the phone's network state, the key store. |

Dependencies are passed by hand: `App` makes one `Core`, which makes one `Account` for whoever is signed in. There is no injection framework.

Inside `:core`:

- `Account` is all the app sees: flows to show, and suspending functions to do something.
- `engine/Engine` talks to the server and decides what to ask. It never stores: what must be kept goes to the `Ledger`, which commits changes together with the position they belong to.
- `engine/Sync` reads a chat that became ours with only its newest message, a few chats at a time, and asks which threads in it are in our list, since the server doesn't name them. Opening a chat brings the rest.
- `data/Store` is the `Ledger` and the only one that touches the database. `data/Writing` has the rules for applying changes, one transaction at a time.

## Rules

- **What is on the phone shows in the first frame.** No spinner for something that is stored. Screens read the database and never wait for the network.
- **One transaction.** A change and the position that says it is stored are committed together. Never move a position without its changes.
- **Kotlin owns the database**, whichever engine is used.
- **Sending is durable.** Once Send is tapped the message reaches `outgoing`, also when the screen goes away, and leaves it in the transaction that stores the server's version. It keeps one key all the way, so its row never blinks.
- **No slow rows.** Text is measured off the main thread, and a row is one view or one drawing. No nested layouts per message.
- **Links** open only `https`, `http` and `mailto`: whoever writes a message picks the address.
- **Secrets**: the session token is sealed with a key from the Android key store and never goes to a log or a backup.
- A new dependency, permission or use of Google's services is for the maintainer to decide.
- No protocol or server change from here without asking. Name one that would help and go on without it.

## Database

`core/src/main/kotlin/chat/inline/core/data/Database.kt` has the tables, and `core/schemas/` a copy of each version, which the build writes. Check it in with the change.

| Table | One row per | Beside the server's own object (`content`) |
| --- | --- | --- |
| `account` | database | whose it is, up to when changes were asked for, what the app understood then |
| `position` | stream of changes (account, space, chat) | up to which change it is stored |
| `coming` | chat that became ours and wasn't read yet | |
| `user`, `space` | person, space | |
| `chat` | chat | the person in it, parent, space, date, newest message, from where on all messages are stored |
| `dialog` | chat | in the list, pinned, which change its unread number includes |
| `message` | message | date, the number it was sent under, whether it counts as unread |
| `outgoing` | message on its way | order, chat, date, the server's ID once known, failed |

`content` is the protobuf the server sent, unread fields included, so a field we show later is already there. A column exists only for something we look up or sort by.

- Until the first release, change version 1 in place and clear the app's data. After it, every change is a new version with a migration, and earlier ones are never edited.
- The database is a copy of what the server has, except `outgoing`. A migration may drop and read again anything but that.
- Raise `UNDERSTANDS` when an update that was passed over so far is applied from now on. Phones then read the account again once.
- Every layout change is shown to the maintainer before it is committed.

## Tests

- `AccountTest`: what a person does, against the pretend server. `TroubleTest`: networks, disks and servers that fail. `StoreTest`: the rules in `Writing`. `NetworkTest`: real sockets. `RowsTest` (in `:app`): messages to rows.
- `RandomSyncTest` lets things happen in any order while the connection fails in every way we know, and then compares both sides. After touching sync, storage or sending, run more rounds: `INLINE_SEEDS=2000 bun run android test '*RandomSyncTest*'`. A failure names its seed. A new kind of change belongs in it.
- `PretendServer` behaves like the real one, including what that leaves out. When the two differ, fix the pretend one first and let a test fail.
- `bun run verify run android-core` plays a new person on a phone against the real server with a scratch database. `VERIFY_DB=<name>` uses another database, for when a sibling worktree has newer migrations. CI doesn't run it.
- Look at UI changes on a phone: light and dark, turned, large text, a right-to-left message, and offline.

## Open choices

- **Message list.** `ListKind` picks one of three with the same rows: `Drawn` (RecyclerView, we draw each row), `DrawnInCompose` (Compose's list, the same drawing) and `Compose` (Compose alone). Debug and demo builds switch between them with the button at the top right of a chat. When one is picked, delete the others with `ListKind`.
- **Engine.** `KotlinEngine` is in use. The shared Rust core (`crates/core-abi`, parked in [PR 332](https://github.com/inline-chat/inline/pull/332)) would be a second class behind `Engine`; `Account` and `Store` don't change. It must hand over the server's bytes as they came, since its own objects drop fields they don't know.
- **Encryption.** The app speaks Realtime V2 over TLS. Realtime V3's own encryption would come as another `Transport`.

## Not here yet

Photos, files and voice (shown as a word), link previews, mentions that open, pinned messages, members, folders, drafts, translation, search, notifications, signing in with a phone number or Google, picking a username, bare addresses like `inline.chat` as links, date lines, a real icon.

The server's paged chat list leaves out chats the person never opened on any device, such as older public threads of a space. The other apps use the old call, which adds them. Until the first page does the same, someone whose first app is Android sees such a thread only once somebody writes in it.
