# The core

`packages/client`: the connection, sync, outbox, media and SQLite database, in a worker. The page sends commands and subscribes to queries (`packages/core-protocol`); the core answers with snapshots and patches. The native core is the reference, written twice: `apple/InlineKit/Sources/RealtimeCore` in Swift and `crates/core` in Rust, which replay the scripts in `conformance/realtime`; the protocol is described in `landing/src/docs/content/technical/sync.md` and `sync-recovery.md`.

## What must stay true

These are where messages get lost or doubled. Tests cover them.

- An update, the data that came with it, the known history ranges and the sync position are stored in one transaction. Nothing is shown before it.
- A message, its row and the end of its draft are stored before it is sent, with one random ID kept for every retry.
- Waiting, sent, confirmed, refused and unknown are different states. A send whose answer was lost is unknown: not failed, not delivered.
- An edit keeps the confirmed text and the edits on top, in order. What is shown is worked out from those, never undone.
- A stored message does not mean the history around it is complete. Known ranges are kept apart, and a chat shows only unbroken history while connected.
- An answer is as old as the moment it was asked for. Otherwise a late reply undoes a newer edit, read or pin.
- Unknown updates are stored and replayed after an app update, never dropped.
- One tab leads per account, chosen with Web Locks; the others talk to it (`packages/link`). The newest build leads. A tab that closes lets its worker close the database before the next one opens it.
- The account's own list of changes is never replayed from the start. A new device starts from the state now, or the sidebar would show every chat ever opened and closed.
- A patch names the revision it builds on. After a gap the page asks for a new snapshot.

Work that was never sent can wait for the connection. Work that was on the wire when it dropped is not repeated unless the server can recognise the repeat (sends can, by their random ID, and acks, by the state they change): a bot button must not fire twice. Edits, deletes, reactions, pins and forwards made offline are kept on the disk until the moment they go out, so closing the app loses none of them and nothing goes twice (`packages/client/src/host/waiting.ts`).

## Storage

- SQLite on the browser's private file system (OPFS), one pool of files per account. The browser's own schema only moves forward, with a migration.
- `preserveOnInitFailure` stays on: by default SQLite's pool deletes the files when it cannot open them, and a tab takeover once could have emptied every account.
- The journal file is kept, not deleted and made again at each commit; that alone was a large part of the write time.
- Publish a burst of changes in batches. An account that was away changes a thousand chats.

## Sign-out

The core refuses new work, writes a marker, closes and erases the database and media, removes the marker and reports. Each page erases its first-frame snapshot, workspace and kept text. The next start finishes an interrupted erase, and a sweep at start removes what signed-out accounts left (`src/core/account-storage-sweep.ts`). Without this the next person at the computer sees the last one's messages.

## First frame

When the page hides it saves the sidebar and the open chat to `localStorage` (`src/app/boot-snapshot`). The next start paints from that at once, then the core takes over.

## Known gaps

- The web connects over V2. The V3 transport is written and off: no stored key yet, and it has not run against a live server. Searching the messages of all chats does not wait for it: the server answers `SEARCH_MESSAGES_GLOBAL` on V2 for a person's web session. One that refuses leaves the device's messages alone, and Quick Search says so.
- Nothing is evicted from the database yet.
