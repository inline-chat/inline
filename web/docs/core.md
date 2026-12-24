# The account core

The core is the authority on the device: connection, sync, the SQLite replica, the outbox, and the queries the UI subscribes to. Today it is `web/packages/client`. Read this before changing anything in it, and before adding a feature that needs new data or a new action.

The native clients are the reference. The Swift engine is in `apple/InlineKit/Sources/RealtimeV2` (`Sync/Sync.swift`, `Transaction/Transactions.swift`, `Connection/ConnectionManager.swift`), and a side-effect-free version of the same logic is in `apple/InlineRealtimeCore`. The sync protocol is documented in `landing/src/docs/content/technical/sync.md` and `sync-recovery.md`. When the web core and the Swift engine disagree on semantics, the Swift engine is right until shown otherwise.

## Invariants

Each of these is a test, not a guideline. Do not land a change that breaks one.

1. Updates, their sidecars, history coverage and the bucket position commit in one SQLite transaction. Nothing is published before the commit.
2. An intent and its optimistic rows commit together before the request is sent. The client random ID is stable across retries, reloads and uncertainty. Only replay-safe intents are restored after a restart.
3. Local, sent, acknowledged, rejected and uncertain are distinct states. An uncertain send is never shown as failed or as delivered.
4. An edit keeps a confirmed base and ordered intents. The displayed value is recomputed from them, never undone.
5. Certified history ranges are tracked apart from cached rows. A stored row does not close a hole. While connected, a window shows only contiguous certified history, and read state never advances across a hole.
6. One writer per account, one ordered write queue.
7. Unknown or unsupported updates are stored for replay, never dropped.
8. Every patch to the UI names its base revision. A gap triggers a snapshot resync.
9. A replica written by a newer schema stops on an "outdated" phase. An older build never opens it and never becomes the writer.
10. Sign-out and server revocation close the core and erase the replica. The erase is marked before it starts, and a replica left marked is erased before anything opens it again.
11. Network work never runs inside a SQLite transaction and never blocks a local read.
12. 64-bit IDs are never coerced through a JavaScript `number`. They are branded strings from `ids` in memory and `bigint` on the wire.
13. A read from disk that started before a write was accepted never overwrites that write's result in memory.

Where the code stands against them today is in the last section.

## Shape

- **State machines that return effects.** Connection, sync and outbox logic take events and return what to do: send, start a timer, write. A thin interpreter performs the effects. Tests drive the machines with a virtual clock and a scripted transport, so reconnect, backoff and recovery are deterministic. `apple/InlineRealtimeCore` shows the shape: one `Input`, one batch of `Output`, a next deadline, no hidden async.
- **Runs anywhere.** No DOM, no `window`, no view framework. It runs in a dedicated worker in the browser and directly in Node tests.
- **Decode outside transactions.** Protobuf decoding, validation and any network wait happen before a transaction opens.

## Sync

Durable changes arrive through buckets. There is one user bucket, one per space and one per chat, each with its own sequence.

- If an update's sequence is at or below the cursor, it is a duplicate. If it is the cursor plus one, apply it. If it is further ahead, fence that bucket and fetch the missing range with `getUpdates`.
- A page must account for every sequence through its end: delivered, or listed as skipped with a reason.
- `TOO_LONG` and "snapshot repair required" mean the bucket's materialized state must be replaced by an authoritative snapshot. This must exist for all three bucket kinds. A bucket that cannot be repaired must end in a visible state, not an endless retry.
- Discovery after a reconnect uses `getUpdatesState` with the saved date. Persist the new date only after the work it discovered has succeeded. Until discovery has answered on the current connection, live updates apply but the saved date waits: moving it would hide older changes in other chats from the next discovery. A confirming discovery asks from the previous answer's scan date, because the server's scan includes everything since the date it is given.
- Retries back off and are bounded. Every loop that retries has an attempt cap or a terminal state, and a test for it.
- Treat these as distinct recovery conditions with their own handling: a sequence gap, `TOO_LONG`, an unknown update kind, a permission loss, an incompatible schema, a quota failure, corrupt storage.
- A bucket is read through now, not up to the sequence that made it read: a page's sidecars (the chat, the dialog) are as of now too, and would be ahead of a page that ends earlier. Only after `TOO_LONG` is the rest read in slices.
- Losing access to a chat or space purges it and its descendants in one transaction, keeps drafts, and fences any page or repair still in flight for it. What the server answers after that applies: it answers only who has access. When it refuses, the bucket has nothing to fetch; that is no error, and nothing is retried.
- **An answer is as old as the moment it was asked for.** The server works on the calls of a connection side by side and pushes meanwhile, so what is here can be newer. Whatever changes notes it (`noteChange` in `updates/account-context.ts`: the people of a chat, its pins, a mark as unread, one field of a dialog, a purge), and an answer is applied with the number of notes there were when it was asked for (`asked`). Of a copy of a dialog, what changed since stays, field by field; so does what this device changed and has no answer to yet. The answer to a change made here is left out when the same thing changed since (`Transaction.stale`): it does not say which of the two was last, so the account's history is read, which does. A list of people that somebody joined or left meanwhile is read again, at most twice (`readFresh`). A page of the account's history that says something of a dialog that changed here since (`isOvertaken`) does not say which of the two was last either. What follows it does, so it waits for the next page and both are stored in one step (`fetchBucket`): three at most, and then what comes after them is read. The same page is not asked for again. The chat list that an account is repaired with (`repairUserBucket`) is read again too, as often: the records that would tell the order are gone. It stands for them from then on, so a copy of a chat that was asked for before it does not undo it.
- What says its own age is compared by that. A message with a lower `rev` than the stored one changes nothing, and neither does a chat with a lower sequence than sync has reached (0 is one: nothing had happened yet). A history page read at a chat sequence below the stored cursor is not stored: it is read again, at most twice, and the last read is taken (`queryChatHistory`). The answer to a send that sync has passed without storing the message names one that may be deleted by now, so the server is asked (`RealtimeClient.confirmSent`).
- Pushes are handled one after another, each after the writes of the one before it. Sync's answers wait for their turn among them (`ProtocolClient.callRpcInTurn`): a page that went ahead would be followed by notices from before it.
- A push without a sequence has no place in its bucket. Of a chat (`newChat`, `chatMoved`) the chat's own sequence says how old it is; about a chat that is not here it is not stored, and the chat's bucket is read. A mark as unread, a read or an archived chat gives way to a page that was asked for after it.
- The unread count is the one in the last copy of the chat plus the changes known after it, message by message (`updates/unread-count.ts`). It never starts over from a copy that is behind, and a message leaves it once, whoever deletes it and however often.
- The space of a dialog is the space of its chat, whatever a copy of the dialog says: a thread can have moved since.
- What the server leaves out of a whole snapshot is gone: a message's text, entities and buttons; a user's names, time zone and photo unless the user is `min`. A read of a message (a page, a list of messages) also has its reactions and attachments; an update never says them, and the chat list's last messages come without attachments. Everything else is kept when omitted.
- Reactions are only pushed: no bucket has them, so what changed while the device was away is in a read alone. An open chat window reads its messages again on every new connection (`ChatWindows.reconnected`). Changes pushed on the current connection go on top of every read (`updates/live-message-changes.ts`), because a read says what the server had when it read; what an earlier connection said is in the read already, so changes stored for a message that was not in memory are used up by it. Of those, one is kept per person and emoji, the last to arrive: they have no sequence to order them by.
- A chat's last message is the newest by date while one of ours is being sent or failed, and by ID otherwise. Deleting it reads the newest stored messages first, so a chat that is not open falls back to the one before.

Typing indicators, presence and compose suggestions are realtime, not sync. They may be lost and are never persisted. Keep the distinction obvious in types and names.

## Outbox

- An intent is a typed, serializable description of something the user did. It has a stable transaction ID.
- Accepting an intent means: write the intent and its optimistic rows in one commit, then send. The UI is told "durably accepted" after the commit, not before.
- Each intent kind declares whether it is safe to replay. Replay-safe intents are restored after a restart and retried. Others that were in flight when the connection dropped settle as "uncertain" and are reconciled against server state.
- When the server ID arrives for a message, the row keeps its identity in the UI.
- Intents that depend on another (a message in a chat that is still being created) wait for it.
- Changes of one thing go out one after another, each after the answer to the one before it, 10 s at most (`transactions/lanes.ts`; Mac `TransactionExecutionKeys` and `OutgoingSendOrder`). One without an answer by then keeps its place: if the connection turns out to be dead, it is sent again first. The things are: the messages sent to a chat, what is done to its messages, its pins, how far it is read, its row in the sidebar, one person in it, and the account's settings. The server runs calls side by side, so their order is kept here. What an earlier session accepted goes before everything accepted since, and in the order it was accepted, whether the realtime outbox stores it or the host (`RealtimeClientOptions.pendingWork`).

## History and windows

- A chat window is a contiguous run of messages plus what is known about its edges ("has older", "at latest").
- Coverage is stored: which ranges of a chat's history the server has certified as complete. An empty page can certify a range. A failed page rolls back rows and coverage together. The Swift reference is `MessageHistoryHole.swift` and `HistoryPageReducer.swift`.
- While connected, older pages come from the server unless the range is certified. Never build a window by stitching cached rows across an uncertified gap.
- The server can name a chat's newest message before sync has brought the ones in between (a chat list, a snapshot, a newer page). What lies between is recorded as a hole at that moment; the messages sync stores in order close it. They are joined to history below them only when the message sync stored last is certain; otherwise the part between stays a hole and is asked for again. The answer to a send runs ahead of sync too, so it opens a hole first. An open window at latest takes in each message that connects to it, and none past a hole. A chat that has to be reloaded (its first sync on this device, or the server can no longer replay what was missed) goes on following too: while it is open at its newest message, the reload takes the pages before the latest one until they meet the list, four at most (200 messages), and stores them in one step. Past that the list keeps the reader's place and offers Jump to latest. A window is at latest when its last row is the chat's last message with nothing missing after it, however it got there (opened at the unread line, paged down): one rule (`windowEdges`) for what the UI is told and for what joins. Asked for newer messages while one is there, it gets them from the server.
- A window asked to go to a message this device lacks keeps its rows and stays `loading: "initial"` until the server answers (`ChatWindows.reach`): finished sooner, the message would look gone. With no answer, 5 s without a connection, no network, or a request for latest, it stays where it is, and the page no longer moves it.
- A page the server never answers fails after 30 s with a connection, so a view can say so and offer Try Again (`WindowResource.failed` for the first page, `failedEdge` for one at an end). The next connection asks again by itself, once, and only for what is still missing: the request given up on is not repeated. The answer is still stored if it comes.
- A result for a window that has since moved or closed is discarded.
- An empty window with a refused first page says `failed`; it is not an empty chat. The next connection asks again, and so does `ensure latest`.
- Opening a chat also reads the chat itself, once per session (`GET_CHAT`, `AccountCore.wantChat`), stored or not. The account's chat list leaves out a reply thread that is not in the sidebar, so for one opened from its message or from a link this alone brings its title, its dialog and the message it answers. It is read once more when the account lost the chat and has it back: its pins come only this way. Its people (`GET_CHAT_PARTICIPANTS`) are read where they are shown and the device does not hold them all, after the chat itself; again when it no longer does (`wantRoster`).
- A chat that comes into being while the app is open needs a dialog here, which is its place in the lists, and the server sends none: it makes one when the account next asks for the chat or its list. A thread somebody made gets it with the news (`listNewThread`), closed, with what came since as unread; a reply thread gets none. A direct chat is asked for (`AccountCore.wantDirectChats`) when its first message, or the chat, comes without one: the server opens it on the device that started it and tells no other.
- A chat that is not on the device and that the account cannot reach says `noAccess`: the server refused it (`realtime/refused.ts`), or the account was removed while it showed. The server gives the same answer for a chat one was removed from, never was in, or that is gone. Nothing asks again by itself, because the news of being added brings the chat; `ensure latest` asks.
- `HistoryPrefetch` (`host/prefetch.ts`) loads the first page of the 12 chats most likely to be opened, one request at a time, only while nothing more urgent is loading.

## Queries

The UI subscribes to named queries (see `architecture.md`). For each one the core:

1. Reads the initial result from memory or SQLite.
2. Tracks which rows and lists the subscription depends on.
3. After each commit, recomputes only affected subscriptions, diffs against what the subscriber has, and emits row upserts and list operations in one patch per commit. While the account catches up, a chat at a time, changes nobody on this device asked for share a patch every 50 ms.

Counters such as unread totals are maintained transactionally as projections. They are never recounted per query.

A subscription that is closed releases its rows. A pane closing never cancels an accepted intent.

## Storage

- SQLite WASM in the core's dedicated worker, on the OPFS SAH-pool VFS, one database per account. This VFS needs no cross-origin isolation headers and allows one connection, which matches the one-writer rule.
- **A failed pool installation must never delete or block the replica.** SQLite's default reaction to a failed SAH-pool installation is to remove the pool's directory, and it caches the failure by name. Installation fails whenever another context still holds the access handles, which is the ordinary tab-takeover case. `sqlite/sah-pool-registry.ts` therefore installs one pool per account (and per namespace), always with `preserveOnInitFailure` and `forceReinitIfPreviouslyFailed`, retries briefly while the storage is busy, and then reports `opfs-busy`. A busy or failed pool is never a reason to fall back to memory: that would show an empty app over real data. `eraseOpfsSqliteReplica` removes one account's files and nothing else. `web/lab-storage.html` exercises all of this with contending workers in a real browser; keep it passing, and treat any new code path that can delete the replica as needing a test.
- **The journal file stays between commits** (`journal_mode = PERSIST`, with `synchronous = FULL`): a commit clears its header instead of deleting it, which is as safe. In the pool a delete rewrites the file table and resizes the file, and that was most of a small commit: 1.7 ms with it, 0.7 ms without (Chrome, December 2026). Checked by killing Chrome 40 times in the middle of 12,000 commits: no damage, nothing confirmed was lost.
- **A pool is filled up at every start.** A first start cut short can leave one file of the six, and SQLite only fills an empty pool. Without room for a journal the replica then fails to open on every later start, with Try Again and a reload alike.
- Migrations are forward-only and tested from every earlier version. Never reset a replica that may hold drafts or pending intents.
- Without OPFS the core runs in memory and the app says that data is not being kept.
- Ask for persistent storage where the browser grants it without a prompt. Eviction would drop unsent intents.
- A browser that refuses OPFS (private windows, blocked storage) gets a replica in memory, and the app says nothing is kept. A full disk is `storageFull`; any other failed write is `unavailable`. Neither stops the app from starting.
- Storage full is a state: the core stops accepting durable intents and says so.
- Batch large writes. Never seed a bootstrap in one huge transaction, and keep the worker responsive to reads between batches.
- Media bytes live outside SQLite, in OPFS or Cache Storage, under their own budget.
- Local search uses FTS5.

## Retention

Each cached row has a reason to be kept: a pending intent, a pin, an open view, recency. Eviction works against a budget and removes rows whose reasons are gone. It never touches a pending intent or the source bytes of an unsent attachment. Evicting rows also updates coverage, so a hole is known to be a hole.

## Transport

- The V3 secure transport is the target and V2 the fallback, behind one negotiating transport. The portable V3 pieces are in `packages/protocol/src/secure`; the connection in `packages/sdk/src/realtime/v3-connection.ts` currently depends on Node APIs and needs WebSocket, random bytes and decompression injected to run in a browser.
- The connection manager already models network, app activity, wake and backoff as constraints. In the browser these must be fed from real signals (`online`, `visibilitychange`, wake detection) through the `link` layer, since the core has no window.
- The connection reports the client type, version, device ID and time zone.

## Adding a feature end to end

1. Define the row types and the query or intent in `core-protocol`.
2. Implement it in the core: the RPC wrapper, the update handling, the materialization, with tests at the core integration level including the relevant faults.
3. Build the view model on top, with unit tests.
4. Build the view, add it to the UI lab, add the end-to-end test if it is a journey.

If the feature needs a server or protocol change, stop at step 1 and raise it; those need sign-off.

## Where the code stands today

As of 17 November 2026 (evening), measured against the above. Update this list as items close.

**Met, with tests named after the invariant:**

- Invariants 1 and 6: one ordered write queue in `Db`; observers and `subscribeToResidentChanges` are told only after the commit; a storage failure undoes the failed write and everything queued behind it.
- Invariant 5: certified history ranges are persisted (`message_history_coverage`, replica schema version 3), admitted through one reducer in the same commit as the page's rows, and drive the window's edges and `certifiedThrough`. Since 19 December a message named ahead of sync opens a hole (`Db.markHistoryMissing`, `certifyInOrder`; `host/__tests__/catch-up-window.test.ts`). Before that, after time away the newest message joined an open chat directly under the old ones, the others were stored but never shown, and the chat could be marked read past them. Also since then, a chat opened at its unread line shows what arrives next: such a window was never counted as at latest, so new messages waited behind "Jump to latest" (same test file). Four more were found by review and fixed the same day (`database/history-claims.test.ts`): messages nobody had sent were claimed when a chat with nothing proven was opened at an old place before its sync arrived; an open chat whose coverage was reset showed the newest message directly under the old ones; so did a send confirmed before the catch-up; and an unanswered page was asked for twice after reconnecting.
- A send confirmed while the list still draws the state before it stays in the list: an end the UI keeps is open in `trimWindow`, and `ensure latest` on a window whose end is not proven asks the server (`host/__tests__/send-window.test.ts`).
- A send in an open window: at latest the list gains the send's row in one patch and nothing else moves (no removal, no repeated list) through accept, confirm, rejection, a reconnect and a media send; from older history the window jumps to latest in one replacement (`host/__tests__/send-window.test.ts`). Before 17 November evening the window collapsed to the send alone for a patch and came back as the latest 60 rows, dropping history paged back beyond them, and a send showed above a message of the same second until confirmed (`Db.promoteResidentMessageWindowToLatest`, `queries/compute.ts` window order).
- Durable send identity: a `sendText`'s UI `tx` is a host record (`pending_transaction`, kind `sendTx`, never sent) committed with its outbox entry and shown as `MessageRow.tx` while the send is in the outbox, so a reloaded or handed-off UI matches its overlay row; a `sendMedia`'s `tx` is on its `mediaSend` record. A `tx` or client key re-posted to a later core follows the send to its outcome instead of sending twice.
- The unread count goes down as you read: by the messages passed in the open window at once, then to the count in the server's answer. An answer behind a later read is left out. So is one behind a message that came since, and then the account's history is read, which comes with a new count. Until 19 December the answer was taken as already applied, so the badge stood still until a reload (`realtime/transactions/read-state.test.ts`).
- Drafts: a send with `draftRevision` deletes the draft in the send's own commit when the draft's revision is at most that (`sendText`: inside the optimistic step; `sendMedia`: inside the record commit). A failed commit keeps both; a newer draft is kept. A draft typed before the stored one was known (`saveDraft.unseen`) is joined to it in the save's own commit, once, whatever their revisions (`joinUnseenDraft`).
- A thread made here has its ID before the server has made it (`ReservedChatIDPool`) and is in the sidebar at once; `createThread` settles when the server has it. Until then every call about it waits, whichever it is (`RealtimeClient.readiness` goes by the chat its context names), and its history is known to be empty, so an open window asks for nothing. A thread is made once: after a lost answer the server refuses to make it again, so the core asks for the chat (`GET_CHAT`) before it believes a refusal. One that was really refused goes, with its row in the sidebar, unless something was written in it: that stays and says it was not sent. Until 23 December only its place in the sidebar waited: messages and the history read went out beside the creation, came first and were refused, and a refusal ("a thread with that name already exists") was told to nobody (`host/__tests__/new-threads.test.ts`).
- A reply thread opens before the server has made it, connected or not: `createReplyThread` reports `accepted` with the thread's ID, and the creation waits in the outbox like a send, also across a restart. The server keeps one thread per message and gives that one to whoever asks, so asking again is safe, and somebody else can have been first. Then everything written here goes to theirs in the commit that stores the answer: messages and photos after the ones on their way there, the draft joined to one it has (`MovedThreads`). For the rest of the session what still names the old ID is about the other thread, and a window that shows it is told `replacedBy`. A refused thread in which nothing was written is gone, and `replacedBy` is the chat it was started in; one with something in it stays, says it was not sent, and is in the sidebar, because its message leads to it no more. When the server refuses only the reserved ID, it is asked once more without one. After a restart an address with the old ID shows no access. Until 23 December the thread opened after the round trip, what was typed meanwhile went to the chat it was started in, and offline there was none (`host/__tests__/reply-threads.test.ts`).
- Participants: `addChatParticipants` and `removeChatParticipant` are host records committed with their optimistic grant rows, sent when connected, retried after a lost acknowledgement, resent by the next core, idempotent by `tx` across a restart. A refusal refetches the roster instead of guessing a rollback.
- `chatMedia(chatId, filter)`: local first. The chat's stored matches are read from disk before the first result (`Db.scanChatMessages`, a bounded walk of the `message` primary key: ~5 ms for the first 50 photos of a 100,000-message chat), then server pages (`SEARCH_MESSAGES` with a filter) are committed and listed; `ensure older` continues both. `loading` is the server page only.
- Remote search: `searchServerMessages` (one chat; the server has no cross-chat message search) and `searchUsers` are request and answer, never written to the replica, and fail at once offline.
- Invariant 9: a replica from a newer schema stops on the outdated phase; upgrades are tested from every earlier version.
- Invariant 10: sign-out and revocation stop the core, close the replica and erase it, per account, in this order: the account refuses every intent at once (`CoreResource.signingOut`), an erase marker is written outside the SQLite pool (`accounts/<accountKey>/erase-pending` in the media byte store), `LOG_OUT` is handed to the socket on a sign-out (never awaited, never on a revocation), realtime stops and the replica closes, media and the replica (with its search index) are erased, then the marker goes and `phase` is `signedOut` with `erased: complete` (or `failed`, marker kept). A worker killed after the marker leaves it; the next `session start` of that account, or `CoreHost.finishPendingErase(userId)` at boot, erases before opening (`host/erase.ts`, `sign-out.test.ts`).
- Invariant 13: disk reads reconcile with memory before admitting rows; gated-store tests fail without it.
- Bounded recovery: user and space bucket repairs exist; a bucket that cannot be repaired stops after 8 attempts in a visible stalled state; intent settlement gives up after 8 attempts and reports "uncertain".
- Read frontiers only move forward, wherever they are written.
- The core host (`src/host`) runs one account behind the core protocol: phases, sessions, contexts per UI tab, patches built only from committed state, intents with `accepted` then an outcome. Sidebar rows carry everything a row view needs (last message and sender, draft, follow and notification state); a `newMessages` feed carries live arrivals for notifications; stalled sync is reported in the `core` resource with a retry intent; sign-out tells the server first, with a short timeout.
- Local full-text search and media transfers exist as core modules (`src/search`, `src/media`); see their READMEs for what is and is not wired into the host.
- Storage: one SAH pool per account, a failed installation keeps the files and can be retried, `opfs-busy` instead of a silent in-memory fallback (see Storage).

**Not met or not done:**

- **V2 by default.** The V3 transport, the negotiating transport and the session upgrade exist and are tested against the real server-side protocol code, but nothing has run against a live server, and the only key store is in memory. `RealtimeClient` takes an optional `v3` option; without it the client uses V2.
- **Identity on connect.** The client can send its type, version, device and time zone, but the server reads only some of those fields from `ConnectionInit`; the rest needs the `updateSession` RPC after the connection opens.
- **Coverage of the protocol.** About 32 of about 170 RPC methods are wrapped. Seventeen update kinds that used to be stored raw now have models (space members, chat participants and groups, user groups, folders, per-dialog notification and translation state, unread activity, user settings, space settings; replica schema version 4). The six agent update kinds and `acknowledgement` are still stored raw. Members, participants, user groups, folders and settings are exposed as queries (`chatParticipants`, `spaceMembers`, `userGroups`, `dialogFolders`, `userSettings`).
- **A call without an answer** waits for the next connection. Queries give up after 30 s.
- At most 32 queued calls are unanswered at once, as in the Mac app. A call refused with `RATE_LIMIT` is final, for a send and for a read alike.
- **Edits, deletes, reactions, bot buttons and form submits** have no server idempotency key. The host refuses them offline (`offline`), sends them once, and reports one that was in flight when the connection dropped as `uncertain`. For these, `accepted` means admitted and shown in this session, not committed to disk; an open edit is lost if the core stops. This is the one documented exception to "a row in a patch is on disk": the displayed text of an open edit comes from an in-memory overlay on a confirmed base.
- **Intent results across a core restart** are followed for `sendText` (client key and `sendTx` record), `sendMedia` (its record) and the participant intents (their records' `tx`). Other durable intents re-posted to a later core run again (they are replay-safe, so the result is right but costs a second request); edits, deletes and reactions re-posted run again too.
- **Notices of one thing without a sequence** (a mark as unread, archiving) from two devices in the same instant can end in the wrong order here until the account's history or a copy of the chat is next read. So can one that the server sends only after it answered a later read of that history. Two changes of one thing made here, with a page of that history read between them, can show the first again for a moment. When the server refuses both, the first one's value stays until such a copy.
- **`chatMedia` on a long chat** reads disk by decoding rows (the replica has no media column): a rare filter lists only what the newest 2,000 rows hold until `ensure older` or the server page answers. A `media_kind` column with an index `(chat_id, media_kind, message_id)` would make it an index range read; that is a replica schema change.
- **Disk eviction and retention are not built.** When they are, evicting a range must also remove it from coverage.
- **Notifications cannot honor the server's `countsAsUnread`**, because the replica does not store it.
- **One window per chat** is shared by every subscription to that chat. A trim in one browser window cuts only that window's list while another one shows the chat too (`SubscriptionFacts.keep`). Going to the newest messages, or to one that is not loaded, still moves the other window's list with it.
- **Browser coverage.** Storage, the worker host and the handoff between tabs are exercised by hand: in Chrome, and since 23 December 2026 in WebKit (the engine of macOS 27.2, off screen, not Safari itself) against a real local server. There a second window took over in 0.3 s when the leading one closed, and a message sent at that moment went out once. Not tried: Safari the app, iPhone and iPad, Firefox. No automated test covers it yet.
- **Version skew** between a UI and a core of different builds is transient (`link` makes the newest build lead and older contexts reload), but each addition degrades quietly: an older core refuses the new intents (participants, settings, media) with `unsupported`, keeps the new queries (`chatMedia`, `searchServerMessages`, `searchUsers`) empty, and ignores `draftRevision` (the draft stays after the send) and `attachFile.preview`; an older UI ignores `MessageRow.tx`, `ChatRow.dialogId`, `PhotoInfo.preview`, `CoreResource.signingOut` and `erased` (it closes on `signedOut` as before). An older core opening a replica that a newer one migrated stops on the outdated phase (invariant 9). Tested in `host/__tests__/version-skew.test.ts`.
- **Clocks.** `ConnectionManager` and `SyncEngine` use global timers; tests drive them with fake timers rather than an injected clock.
