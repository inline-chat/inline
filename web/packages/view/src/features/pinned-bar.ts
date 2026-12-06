/**
 * Which pin a chat's pinned bar shows when the chat has several (Mac
 * `PinnedMessageBar`, after Telegram): pins in chat order, oldest first; the
 * bar starts on the newest; a click goes to the shown pin and moves the bar
 * to the next older one, wrapping to the newest after the oldest. A new pin
 * is shown at once; when the shown pin is unpinned the bar falls back to the
 * nearest older one. Pure.
 */

import type { MessageID } from "@inline/ids"
import { compareMessageIds } from "./helpers"

export type PinnedBarState = {
  /** Pinned message IDs in chat order, oldest first. */
  readonly messageIds: readonly MessageID[]
  readonly shown: MessageID | undefined
}

export const emptyPinnedBar: PinnedBarState = { messageIds: [], shown: undefined }

/** Replace the pin set (any order). */
export const updatePinnedBar = (state: PinnedBarState, ids: readonly MessageID[]): PinnedBarState => {
  const previous = new Set(state.messageIds)
  const sorted = [...new Set(ids)].sort(compareMessageIds)
  const newest = sorted.at(-1)
  let shown = state.shown
  const newestAdded = [...sorted].reverse().find((id) => !previous.has(id))
  if (previous.size === 0) shown = newest
  else if (newestAdded !== undefined) shown = newestAdded
  else if (shown !== undefined && !sorted.includes(shown)) {
    const displayed = shown
    shown = [...sorted].reverse().find((id) => compareMessageIds(id, displayed) < 0) ?? newest
  } else if (shown === undefined) shown = newest
  return { messageIds: sorted, shown }
}

/** The pin to go to, and the state with the bar on the next older pin (wrapping to the newest). */
export const advancePinnedBar = (state: PinnedBarState): { target: MessageID | undefined; state: PinnedBarState } => {
  const shown = state.shown
  if (shown === undefined) return { target: undefined, state }
  const older = [...state.messageIds].reverse().find((id) => compareMessageIds(id, shown) < 0)
  return { target: shown, state: { ...state, shown: older ?? state.messageIds.at(-1) } }
}

/** "Pinned Message", "Previous Message" (two pins) or "Pinned Message #n" (Telegram's titles). */
export const pinnedBarTitle = (state: PinnedBarState): string => {
  const count = state.messageIds.length
  const index = state.shown === undefined ? -1 : state.messageIds.indexOf(state.shown)
  if (index < 0 || count < 2 || index === count - 1) return "Pinned Message"
  if (count === 2) return "Previous Message"
  return `Pinned Message #${index + 1}`
}
