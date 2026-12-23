import type { InputPeer } from "@inline-chat/protocol/core"
import type { DialogID } from "@inline/ids"
import type { Db } from "../../database"
import { changedSince, wasPurgedSince } from "../updates/account-context"
import type { DialogStateField } from "../updates/dialog-state"
import { chatBucketId } from "../updates/membership"
import { chatIdForPeer, dialogForPeer } from "./dialog-for-peer"
import type { Transaction } from "./transaction"

/*
 * An answer can be as old as the moment its call went out (`asked`). What
 * changed here since may be newer.
 */

/** The account lost the chat since: nothing of the answer is stored. */
export const lostSince = (db: Db, peer: InputPeer | undefined, asked: number | undefined) => {
  const chatId = chatIdForPeer(db, peer)
  return chatId != null && wasPurgedSince(db, chatBucketId(chatId), asked)
}

const heardSince = (
  db: Db,
  peer: InputPeer | undefined,
  asked: number | undefined,
  changes: (id: DialogID) => Parameters<typeof changedSince>[1][],
) => {
  if (lostSince(db, peer, asked)) return true
  const dialog = peer && dialogForPeer(db, peer)
  return dialog !== undefined && changes(dialog.id).some((change) => changedSince(db, change, asked))
}

/**
 * The same of a dialog was changed since a change of it went out. Which of
 * the two the server did last, the answer to the change does not say: it is
 * left out (`Transaction.stale`), and the account's history says it.
 */
export const dialogHeardSince = (
  db: Db,
  peer: InputPeer | undefined,
  asked: number | undefined,
  fields: readonly DialogStateField[],
) => heardSince(db, peer, asked, (id) => [`dialog:${id}`, ...fields.map((field) => `dialog:${id}:${field}` as const)])

/** The same for how far a dialog is read and its mark as unread. */
export const readStateHeardSince = (db: Db, peer: InputPeer | undefined, asked: number | undefined) =>
  heardSince(db, peer, asked, (id) => [`mark:${id}`, `replay:${id}`])

/** Reads of something before it is taken as it is, as InlineKit's `fetchPageWithFreshAdmission` does. */
export const READS = 3

/**
 * Read something and store it. A change can overtake the answer, which would
 * then undo the change for good (sync is past it): such a read stores nothing
 * that could, says so (`stale`), and is made again. Of what keeps changing the
 * last read is taken (`last`).
 */
export const readFresh = async <Read extends Transaction & { readonly stale: boolean }, Result>(
  make: (last: boolean) => Read,
  run: (read: Read) => Promise<Result>,
): Promise<Result> => {
  for (let count = 1; ; count += 1) {
    const read = make(count === READS)
    const result = await run(read)
    if (!read.stale || count === READS) return result
  }
}
