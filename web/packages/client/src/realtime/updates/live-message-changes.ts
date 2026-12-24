import type { Update } from "@inline-chat/protocol/core"
import type { Db } from "../../database"

/**
 * What the current connection has said about each message's reactions and
 * attachments, oldest first.
 *
 * A read (a history page, a list of messages) states what the server had when
 * it read them, and a change pushed meanwhile overtakes it. So a read is
 * stored as it is, then these go on top. That is right whenever it was read
 * on this connection: a change from before it is in it already, and says the
 * same thing twice. A new connection starts with none, because what changed
 * in between was never pushed: only a read knows. The copy of a message that
 * an update brings is one more such read.
 *
 * Kept beside the `Db`, as `account-context.ts` is.
 */
type LiveChanges = { byMessage: Map<string, Update[]>; count: number }

/** In all; the messages that changed longest ago go first. A read is a second or two old at most. */
const KEPT_CHANGES = 1_000

const live = new WeakMap<Db, LiveChanges>()

export const noteLiveMessageChange = (db: Db, targetKey: string, update: Update) => {
  let changes = live.get(db)
  if (!changes) live.set(db, (changes = { byMessage: new Map(), count: 0 }))
  const { byMessage } = changes
  const said = byMessage.get(targetKey) ?? []
  said.push(update)
  changes.count += 1
  // Moved to the end: the map's order is by the latest change.
  byMessage.delete(targetKey)
  byMessage.set(targetKey, said)
  for (const [oldest, dropped] of byMessage) {
    if (changes.count <= KEPT_CHANGES || oldest === targetKey) break
    byMessage.delete(oldest)
    changes.count -= dropped.length
  }
}

export const liveMessageChanges = (db: Db, targetKey: string): readonly Update[] =>
  live.get(db)?.byMessage.get(targetKey) ?? []

/** A new connection. */
export const forgetLiveMessageChanges = (db: Db) => {
  live.delete(db)
}
