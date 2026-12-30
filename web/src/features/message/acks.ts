/**
 * Who has acked a message, in words and in the pill beside its time. Mac:
 * `Acknowledgement.swift` (`AcknowledgementLayout`, `acknowledgementLabel`).
 */

import type { AckSummary } from "@inline/core-protocol"
import type { UserID } from "@inline/ids"
import type { MenuEntry } from "@inline/ui"

/** The attribute the pill carries: a secondary click on it lists the people. */
export const ACK_PILL_ATTRIBUTE = "data-ack-pill"

/** The pill shows the faces of this many people at most; of more, their number. */
const MAX_FACES = 3
/** Named in the pill's label; the rest are counted. */
const MAX_NAMES = 3

const noFaces: readonly UserID[] = Object.freeze([])

/** Who the pill shows by their faces; nobody when it shows a number. */
export const ackFaces = (acks: AckSummary): readonly UserID[] => (acks.userIds.length <= MAX_FACES ? acks.userIds : noFaces)

const listFormat = new Intl.ListFormat("en", { type: "conjunction" })

/** "Ack by you, Ava, and 2 more". The viewer comes first; people without a name are counted. */
export const ackLabel = (acks: AckSummary, nameOf: (userId: UserID) => string | undefined, viewerId: string | undefined): string => {
  const others = acks.userIds.filter((userId) => userId !== viewerId)
  const names = [...(others.length < acks.userIds.length ? ["you"] : []), ...others.flatMap((userId) => nameOf(userId) || [])].slice(0, MAX_NAMES)
  const more = acks.userIds.length - names.length
  if (names.length === 0) return `Ack by ${more} ${more === 1 ? "person" : "people"}`
  return `Ack by ${listFormat.format(more > 0 ? [...names, `${more} more`] : names)}`
}

/** What a secondary click on the pill lists: everyone, the viewer first. A click on a name goes to who they are. */
export const ackEntries = (
  acks: AckSummary | undefined,
  options: {
    readonly viewerId: string | undefined
    readonly nameOf: (userId: UserID) => string | undefined
    readonly open: (userId: UserID) => void
  },
): MenuEntry[] =>
  [...(acks?.userIds ?? [])]
    .sort((a, b) => Number(b === options.viewerId) - Number(a === options.viewerId))
    .map((userId) => ({
      type: "item",
      id: userId,
      label: userId === options.viewerId ? "You" : (options.nameOf(userId) ?? "Unknown"),
      onSelect: () => options.open(userId),
    }))
