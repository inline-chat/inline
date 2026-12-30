import type { ChatID, DialogID, SpaceID, UserID } from "@inline/ids"
import type { Db } from "../../database"
import type { DialogStateField } from "./dialog-state"

/**
 * Per-account context the update layer needs beyond the store: who the
 * account is (a removal of this user is an access loss) and what changed
 * while an answer was on its way.
 *
 * Kept beside the `Db` rather than inside it so `Db`'s signature is stable.
 * The realtime client binds the account; tests bind it directly.
 */
type AccountContext = {
  accountUserId: () => UserID | undefined
  /** What changed in this session, with the revision the change got. */
  changes: Map<Change, number>
  revision: number
}

/**
 * What an answer on its way can be older than, where the answer itself does
 * not say how old it is:
 * - `purge`: a bucket's chat or space went with the account's access;
 * - `people`: somebody joined or left a chat;
 * - `groups`: this account made, changed or deleted one of a space's groups;
 * - `pins`: the server said what is pinned in a chat;
 * - `dialog`: a record of a whole dialog came, or one thing in it changed (its
 *   field);
 * - `mark`: a dialog was read or marked as unread, and the record of that is
 *   still to come;
 * - `replay`: such a record came.
 */
type Change =
  | `purge:${string}`
  | `${"people" | "pins"}:${ChatID}`
  | `groups:${SpaceID}`
  | `${"dialog" | "mark" | "replay"}:${DialogID}`
  | `dialog:${DialogID}:${DialogStateField}`

const contexts = new WeakMap<Db, AccountContext>()

const context = (db: Db): AccountContext => {
  let found = contexts.get(db)
  if (!found) {
    found = { accountUserId: () => undefined, changes: new Map(), revision: 0 }
    contexts.set(db, found)
  }
  return found
}

/** Tell the update layer which user owns this store. */
export const bindAccountUser = (
  db: Db,
  accountUserId: () => UserID | null | undefined,
) => {
  context(db).accountUserId = () => accountUserId() ?? undefined
}

export const accountUserId = (db: Db): UserID | undefined =>
  context(db).accountUserId()

/**
 * Something changed. The server answers calls side by side with what it
 * pushes, so an answer read before the change can arrive after it, and must
 * not undo it; the answer to a later question may.
 */
export const noteChange = (db: Db, change: Change) => {
  const found = context(db)
  found.revision += 1
  found.changes.set(change, found.revision)
}

export const forgetChange = (db: Db, change: Change) => {
  context(db).changes.delete(change)
}

/** The changes so far: what is asked for now carries it to `changedSince`. */
export const changeRevision = (db: Db): number => context(db).revision

/** Without a revision nothing is known to be newer. */
export const changedSince = (db: Db, change: Change, revision: number | undefined) =>
  revision != null && (context(db).changes.get(change) ?? 0) > revision

/**
 * Record that a bucket's chat or space was purged for access loss. A page or
 * repair for it that is still in flight must not write it back (core.md,
 * "Sync"); one asked for later may: the server answers only who has access.
 */
export const markBucketPurged = (db: Db, bucketId: string) => noteChange(db, `purge:${bucketId}`)

export const wasPurgedSince = (db: Db, bucketId: string, revision: number | undefined) =>
  changedSince(db, `purge:${bucketId}`, revision)
