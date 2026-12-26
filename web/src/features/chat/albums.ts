/**
 * Albums drawn in the message lists, by the row ID their bubble uses (the
 * caption's message, else the oldest; `ChatMessages.tsx`). An album is one
 * bubble, so Delete, Forward and Select on it act on all its messages (Mac
 * `MessageAlbum`). Written when a list draws an album; framework-free.
 */

import type { MessageRow, MessageRowId } from "@inline/core-protocol"
import type { MessageTarget, SessionActions } from "@inline/view/features"

const byBubble = new Map<MessageRowId, readonly MessageRow[]>()

/** The list drew `rows` as one album whose bubble is `bubbleRowId`. */
export const noteAlbum = (bubbleRowId: MessageRowId, rows: readonly MessageRow[]): void => {
  byBubble.set(bubbleRowId, rows)
}

/** The album whose bubble is this row, oldest first, when it is one. */
export const albumOf = (rowId: MessageRowId): readonly MessageRow[] | undefined => byBubble.get(rowId)

/** The messages an action on this one is for: an album's bubble stands for all of the album's. */
export const albumTargets = (target: MessageTarget, actions: Pick<SessionActions, "target">): readonly MessageTarget[] => {
  const members = albumOf(target.rowId)?.flatMap((row) => actions.target(row.id) ?? [])
  return members?.length ? members : [target]
}
