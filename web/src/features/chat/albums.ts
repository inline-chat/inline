/**
 * Albums drawn in the message lists, by the row ID their bubble uses (the
 * caption's message, else the oldest; `ChatMessages.tsx`). An album is one
 * bubble, so Delete, Forward and Select on it act on all its messages (Mac
 * `MessageAlbum`). Written when a list draws an album; framework-free.
 */

import type { MessageRow, MessageRowId } from "@inline/core-protocol"

const byBubble = new Map<MessageRowId, readonly MessageRow[]>()

/** The list drew `rows` as one album whose bubble is `bubbleRowId`. */
export const noteAlbum = (bubbleRowId: MessageRowId, rows: readonly MessageRow[]): void => {
  byBubble.set(bubbleRowId, rows)
}

/** The album whose bubble is this row, oldest first, when it is one. */
export const albumOf = (rowId: MessageRowId): readonly MessageRow[] | undefined => byBubble.get(rowId)
