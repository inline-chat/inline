# Instructions for Android

## Scope

- `android/` is the native Android app. It has what a chat app needs. Testers get it as an app of its own (`alpha`); it isn't in a store.
- Kotlin and Jetpack Compose, Android 11 and later (`minSdk` 30). The database, networking and lists are the platform's own or ours, never a cross-platform toolkit.
- **It looks like our iPhone app**, number by number where that has a number, with what Android people expect where the two differ: the back gesture, the phone's own keyboard, text sizes and languages. Every part of the look is our own, in `:ui`. No blur and no light effects.
- The stack is decided (December 27, 2026): Compose for screens, a message list we draw ourselves in a RecyclerView, Room with our own change signals, Wire, and connection and sync in Kotlin. Why, with measurements: `../../secret-sauce/.context/2026-12-26-android-stack-decision.md` (private, path from `android/`).

## Setup

1. `brew install openjdk@21`. Gradle comes with the project (`gradlew`); don't install it.
2. Android's command line tools at `~/Library/Android/sdk/cmdline-tools/latest`, then with its `sdkmanager`: `platform-tools`, `platforms;android-37.2`. Google asks you to accept its licence; that is for a person to do. Android Studio is optional.
3. For a virtual phone also `emulator` and `system-images;android-37.0;google_apis;arm64-v8a`, then `avdmanager create avd -n inline -d pixel_9a -k "system-images;android-37.0;google_apis;arm64-v8a"`. 2 GB of memory and 6 GB of storage in its `config.ini` are enough (`hw.ramSize`, `disk.dataPartition.size`).

All of it takes about 10 GB. On a real phone: turn on Developer options, USB debugging, connect it, and allow this computer on its screen. Xiaomi phones also need "Install via USB", and "USB debugging (Security settings)" for `speed`. They ask about each new app, and refuse it by themselves after 10 seconds.

## Commands

From the repository root, `bun run android <command>`:

| Command | What it does |
| --- | --- |
| `test ['*SyncTest*']` | The core's tests on this computer, in seconds. No phone. |
| `check` | What CI runs: all tests, lint, debug and release builds. Waits its turn in the build line. |
| `run` | Installs and opens the debug app, which talks to a server on this computer (port 8000). |
| `run demo` | The same with a release build and a made-up account. Judge speed only with this one. |
| `alpha` | Builds and signs the app for testers from what is committed, and says where the file is. It talks to the real server. `alpha key` makes the key, once: an app is updated only by one that is signed with the same key, so keep a copy of `~/.config/inline/android-alpha`. |
| `speed` | Scrolls a made-up chat, sends a message and lets an agent answer, and prints how even the pictures were that reached the screen. Only a real phone's numbers count. |
| `emulator`, `stop` | Starts the virtual phone without a window; stops it and Gradle. |
| `shot <file.png>`, `log` | A picture of the screen; the app's log. |

`bun run android run -Pinline.server=https://…` builds the debug app for another server. `-Pinline.push="project application key sender"` gives it a project for Google's push service. `alpha` takes the four values from `~/.config/inline/android-alpha/push`. `-Pinline.beside=x` makes an app of its own beside the one that is there, and `INLINE_BESIDE=x` does the same for `speed`.

The debug app has two made-up languages, which show what isn't ready for real ones: `en-XA` is long, `ar-XB` goes from right to left. `adb shell cmd locale set-app-locales chat.inline.android.debug --locales ar-XB` turns one on, and the same without a language turns it off.

## Modules

| Module | What it is |
| --- | --- |
| `:protocol` | Kotlin classes made by Wire from `../proto/core.proto` while building. Nothing is checked in. |
| `:core` | Everything that isn't a screen: connection, sync, database, sending, signing in. Plain Kotlin without Android, so its tests need no phone. `src/testFixtures` has a pretend server, which the demo account uses too. |
| `:ui` | Our UI library: colors, text sizes, bars, buttons, rows, fields, menus, questions, notices, swipes, faces. It knows nothing about chats. The debug and demo apps show all of it under Settings, Parts. |
| `:timeline` | The message list. It gets finished `Row`s and knows neither the core nor the protocol. |
| `:app` | Screens in Compose, the phone's network state, the key store, and all words (`Words`). |

Dependencies are passed by hand: `App` makes one `Core`, which makes one `Account` for whoever is signed in. There is no injection framework.

Inside `:core`:

- `Account` is all the app sees: flows to show, and suspending functions to do something.
- What a person does to a chat or a message is a `Wish`: it shows at once, laid over what the database says, and is taken back when the server says no. The database only ever has what the server said.
- `engine/Engine` talks to the server and decides what to ask. It never stores: what must be kept goes to the `Ledger`, which commits changes together with the position they belong to.
- `engine/secure` is Realtime V3: our own encryption inside TLS, with a key per phone. `ChoosingTransport` uses it once the phone has keys and Realtime V2 until then, and gets the keys while V2 is connected. `SecureTransport` opens a connection and `Talk` is the conversation on it; `Handshake`, `Record` and `Carrier` are the bytes. Nothing above `Transport` knows which one is used. The app's log says it (`realtime: V3`).
- `engine/Sync` finds the chats that became ours by going through the server's list, since no change names the threads in them. It stores them with their newest message only; opening a chat brings the rest. A direct chat started on another device isn't announced as one: it is found by the first message or change that names its person.
- `data/Store` is the `Ledger` and the only one that touches the database. `data/Writing` has the rules for applying changes, one transaction at a time.
- A chat can change while its messages are asked for, several times a second when an agent writes in it. `Store.asking` notes those changes and makes them once more on top of the messages that came, so no page has to be asked for twice. Only an answer from before the chat was cleared or read anew is thrown away.
- Messages come without the people who wrote them. `Account.users` asks the server for those that aren't here, and `Account.people` says when to look again. A name that isn't known yet keeps its place in the row.
- `heldFrom` in `chat` says from where on every message is stored, and nothing else may be shown as a history without gaps. Null: there is only the message the list shows. More can come after that one, since the list leaves out what was said in a call.

Inside `:app`, beside the screens:

- `Core` lives as long as the app does. It decides when the app connects while nobody looks at it (`awake`), and what is told.
- `Bell` shows notifications and takes them back once a chat was read on any device. `Talks` has the rules for them (what rings, what is quiet, what is gone) and knows nothing of Android.
- `Google`, `Standby` and `Later` are the three ways to hear of something while the app is closed. See Notifications.
- `Recorder` and `Voice` record voice messages. `Shrink` makes videos smaller, `Attach` makes what was picked ready to send, and `Loads` decides what is loaded before anybody taps on it.
- `Door` reads links into the app. A link only says where to go: whatever it would change is asked for first.

## Notifications

- **With a project of Google's in the build** (`inline.push`) the phone registers with the ID of its installation. The server encrypts what a notification says for this phone (`pushContentEncryption.ts` there, `PushKey` here), so Google sees who gets one and when, and nothing else. The words come from the push itself, so they show also when the network is bad.
- **Without one**, or on a phone without Google, `Standby` keeps the app's own connection open in the background. Android shows that it runs. It starts again after an update, a restart of the phone or when the app was ended.
- A phone that Google had to throw pushes away for connects itself and says what it missed.
- One thing is told once, whichever way it came: `Talks` goes by the number of the message. What the person reads on another device goes away here.
- "Reply" and "Mark as read" wait on the phone until the server has them, like everything else a person does.
- Nothing is told after signing out, and what was shown is taken away first.

## The message list

`MessageList` is a RecyclerView. Of it we use the recycling and the layout from the bottom; the drawing, the animations and the rules for where the list stands are ours.

- **Bottom first.** The newest message is item 0 and layout starts there, so a long chat costs as much to open as a short one, and older messages are added at the far end without moving anything.
- **Where it stands after a change** (`change`, `place`): at the newest message it stays there, and sending goes there. Anywhere else the lowest row that shows more than a sliver keeps its top edge, so an answer grows below what is being read. The Mac app has the same rule.
- **Motion** (`Motion`): RecyclerView says where each row was and where it is now, and every row, bubble edge and new line goes there on the iPhone app's spring, by one clock. Layout is always the final one. Nothing waits for an animation, and a change in the middle of one adds to it.
- **Sending**: the row starts as the field for writing, with the words where they were written, and becomes the bubble. The field is cleared when the list takes the words (`take`), so they are never gone in between.
- **Growing answers** (`Pace`): an edit that adds to a message is shown letter by letter at the speed the edits come in, and the bubble grows a line at a time. Any other edit shows at once.
- **Right to left**: `Drawing` works everything out as if the phone were read from left to right, and turns it around (`turned`) when it draws and when it is touched. Text goes the way it is written, whatever the phone's language is. The time and its check mark keep their order.
- With "Remove animations" on in the phone's settings, all of it is off.
- Rows reach the list straight from the database's flow and not by way of a screen's state, which costs 40 ms.

## Rules

- **What is on the phone shows in the first frame.** No spinner for something that is stored. Screens read the database and never wait for the network.
- **Open is the iPhone's inbox**: chats that are open and neither archived nor hidden. All Chats has the others too, and archived ones in a place of their own. The app never asks the server by itself for a chat that isn't in the person's lists, because that adds it to them on all devices.
- **One transaction.** A change and the position that says it is stored are committed together. Never move a position without its changes.
- **Kotlin owns the database**, and the connection and sync. What replaces a part of the engine hands bytes over and stores nothing. The keys for V3 go through `Keys`, which the app keeps.
- **Sending is durable.** Once Send is tapped the message reaches `outgoing`, also when the screen goes away, and leaves it in the transaction that stores the server's version. It keeps one key all the way, so its row never blinks. What is forwarded goes the same way (`Onward`). The server has no number for that, so before a second try the app looks for the copies (`carry`).
- **What waits goes out also when the app is left.** `Later` asks Android for a job as soon as somebody leaves the app with something waiting. The job connects, sends and ends; it reads nothing that isn't needed for that.
- **Files** (`Files`, `Photos` in `:app`): what is sent is copied first and keeps its copy until the server has it, and then becomes the kept file of the server's version, so nothing is loaded that is here. What is loaded is written whole or not at all, and the ones used least go first.
- **Agents' answers** are blocks (`Blocks.kt`, `Forms.kt`). What a press or a form asked for outlives the page (`Deeds`), because the server may take a minute; it goes out once.
- **No slow rows.** Text is measured off the main thread, and a row is one view or one drawing. No nested layouts per message.
- **`{ save() }`, never `::save`,** for a function inside a composable. Two such references count as equal also when what they hold has changed, so Compose keeps the first one, and a button does what was right a moment ago.
- **Links** open only `https`, `http` and `mailto`: whoever writes a message picks the address.
- **Secrets**: the session token and the keys for V3 are sealed with a key from the Android key store and never go to a log, an error's text or a backup. Keys are kept before they are used, and nothing is kept after signing out.
- **V3 does what the iPhone app does**, also about when to go back to V2. Anything a server sends that isn't exactly right ends the connection. A check that is missing is a hole, so take none out without the same change in the other clients.
- **As few libraries as possible, our own code first.** What we use: Compose's foundation without Material, Navigation 3, RecyclerView, Room, SQLite, Wire, OkHttp, coroutines, and Google's `firebase-messaging` without what counts and measures. A new one, a permission or another use of Google's services is for the maintainer to decide.
- **Permissions** are asked for when they are needed: notifications once there are chats, the microphone at the first voice message. The app works without either.
- **No words in the code.** They are in `strings.xml`, with a note where a translator can't know what is meant. Numbers, dates and sizes go through `Words`, and rows use start and end instead of left and right.
- No protocol or server change from here without asking. Name one that would help and go on without it.

## Database

`core/src/main/kotlin/chat/inline/core/data/Database.kt` has the tables, and `core/schemas/` a copy of each version, which the build writes. Check it in with the change.

| Table | One row per | Beside the server's own object (`content`) |
| --- | --- | --- |
| `account` | database | whose it is, up to when changes were asked for, what the app understood then, from which chat on some may still be missing |
| `position` | stream of changes (account, space, chat) | up to which change it is stored |
| `user`, `space` | person, space | |
| `chat` | chat | the person in it, parent, space, date, newest message, from where on all messages are stored |
| `dialog` | chat | not hidden (`listed`), in the main list (`inbox`), pinned, which change its unread number includes |
| `message` | message | date, the number it was sent under, whether it counts as unread |
| `outgoing` | message on its way | order, chat, date, the server's ID once known, failed |

`content` is the protobuf the server sent, unread fields included, so a field we show later is already there. A column exists only for something we look up or sort by.

- Version 1 is on testers' phones. Every change is a new version with a migration, and earlier ones are never edited.
- The database is a copy of what the server has, except `outgoing`. A migration may drop and read again anything but that.
- Raise `UNDERSTANDS` when an update that was passed over so far is applied from now on. Phones then read the account again once.
- Every layout change is shown to the maintainer before it is committed.

## Tests

- `AccountTest` and `ActionsTest`: what a person does, against the pretend server. `TroubleTest`: networks, disks and servers that fail. `StoreTest`: the rules in `Writing`. `NetworkTest`: real sockets. `RowsTest` and `ScreensTest` (in `:app`): messages to rows, and what the lists show. `RowTest` and `MotionTest` (in `:timeline`): when the list moves, how, and links for a screen reader.
- `RandomSyncTest` lets things happen in any order while the connection fails in every way we know, and then compares both sides. After touching sync, storage or sending, run more rounds: `INLINE_SEEDS=2000 bun run android test '*RandomSyncTest*'`. A failure names its seed, and `INLINE_FIRST=7 INLINE_SEEDS=7` runs that one again. `INLINE_THREADS=2` leaves room for others on a busy computer. A new kind of change belongs in it.
- `PretendServer` behaves like the real one, including what that leaves out. When the two differ, fix the pretend one first and let a test fail.
- `bun run verify run android-core` plays a new person on a phone against the real server with a scratch database, once over Realtime V2 and once over V3. `VERIFY_DB=<name>` uses another database, for when a sibling worktree has newer migrations. CI doesn't run it.
- `secure/VectorsTest` compares every byte with `packages/protocol/vectors`, which the other clients are tested with too. `secure/TalkTest` has the packets that must be refused, and `secure/ChoosingTransportTest` whole connections that are cut at every step, over real sockets and against `SecureServer`.
- `FilesTest`, `FormsTest`, `ScreensTest`, `TalksTest`, `DoorTest` and `LoadsTest` (in `:app`) need no phone either.
- `Shrink`, `Recorder` and what Android does with notifications can only be tried on a phone. Try videos that are long, turned, silent, cut in the middle, and in HEVC. Kill the app (`adb shell am kill`), restart the phone, and see that it still notifies.
- Look at UI changes on a phone: light and dark, turned, large text, a right-to-left message, and offline.

## Not here yet

- Leaving a thread by oneself: the server lets only those who manage a thread take people out of it, oneself included, so the app shows "Leave thread" to them alone.
- Links to `inline.chat` open the app by themselves once the website of this branch is live (`landing/src/routes/[.]well-known/assetlinks[.]json.ts`). Until then Android asks, or the person allows it in the phone's settings. `inline://` links work.
- Folders, translation, signing in with a phone number or Google, other languages than English, calls.

**Realtime V3 for everyone.** The app can do it and asks for keys, but the server gives them to iPhone and Mac sessions only (`server/src/modules/inlineProtocol/upgradeSession.ts`). Until it takes `android` too, the app stays on V2.
