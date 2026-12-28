/**
 * Reaction chips: order and labels. Mac: `Views/Reactions/ReactionChipOrdering.swift`
 * sorts by count, highest first, then by emoji (Swift string order, which for
 * emoji is code point order).
 */

import type { ReactionSummary } from "@inline/core-protocol"
import type { UserID } from "@inline/ids"
import type { MenuEntry } from "@inline/ui"
import { reactionTooltip } from "../emoji/display"

/** Compare two strings by Unicode code point, not UTF-16 code unit. */
export const compareCodePoints = (a: string, b: string): number => {
  const left = a[Symbol.iterator]()
  const right = b[Symbol.iterator]()
  for (;;) {
    const l = left.next()
    const r = right.next()
    if (l.done) return r.done ? 0 : -1
    if (r.done) return 1
    const lc = l.value.codePointAt(0) ?? 0
    const rc = r.value.codePointAt(0) ?? 0
    if (lc !== rc) return lc < rc ? -1 : 1
  }
}

const compareReactions = (a: ReactionSummary, b: ReactionSummary): number =>
  a.count !== b.count ? b.count - a.count : compareCodePoints(a.emoji, b.emoji)

const ordered = new WeakMap<readonly ReactionSummary[], readonly ReactionSummary[]>()
const empty: readonly ReactionSummary[] = Object.freeze([])

/**
 * Chips in display order: by count, highest first, then by emoji. Reactions
 * with no count are dropped. Rows are immutable, so the result is cached per
 * array and keeps its identity while the row's reactions do.
 */
export const orderReactions = (reactions: readonly ReactionSummary[] | undefined): readonly ReactionSummary[] => {
  if (!reactions || reactions.length === 0) return empty
  const cached = ordered.get(reactions)
  if (cached) return cached
  const result = Object.freeze(reactions.filter((reaction) => reaction.count > 0).sort(compareReactions))
  ordered.set(reactions, result)
  return result
}

/** The accessible name of a chip: "👍 3, including you". */
export const reactionLabel = (reaction: ReactionSummary): string =>
  `${reaction.emoji} ${reaction.count}${reaction.mine ? ", including you" : ""}`

/** A chip shows the faces of this many people at most; of more, their number (Mac `ReactionChipMetrics.maxAvatars`). */
const MAX_FACES = 3

const noFaces: readonly UserID[] = Object.freeze([])

/** Who a chip shows by their faces, first to last; nobody when it shows a number. */
export const reactionFaces = (reaction: ReactionSummary): readonly UserID[] =>
  reaction.userIds && reaction.count <= MAX_FACES ? reaction.userIds : noFaces

/** A chip's tooltip: who reacted ("Ada, You"). Without their names, "You" when the viewer is the only one. */
export const reactionChipTooltip = (
  reaction: ReactionSummary,
  nameOf: (userId: UserID) => string | undefined,
  viewerId: string | undefined,
): string | undefined => {
  if (!reaction.userIds) return reaction.mine && reaction.count === 1 ? "You" : undefined
  return reactionTooltip(reaction.userIds.map((userId) => ({ userId, name: nameOf(userId) ?? "" })), viewerId) || undefined
}

/** Who gave a reaction and when, the newest first: what a secondary click on its chip lists. A click on a name goes to who they are. */
export const reactorEntries = (
  reaction: ReactionSummary | undefined,
  options: {
    readonly viewerId: string | undefined
    readonly nameOf: (userId: UserID) => string | undefined
    readonly when: (seconds: number) => string
    readonly open: (userId: UserID) => void
  },
): MenuEntry[] => {
  // One the server has not confirmed has no date: it is the newest.
  const date = (userId: UserID) => reaction?.dates?.[userId] ?? Number.POSITIVE_INFINITY
  return [...(reaction?.userIds ?? [])]
    .sort((a, b) => (date(a) === date(b) ? 0 : date(b) - date(a)))
    .map((userId) => {
      const seconds = reaction?.dates?.[userId]
      return {
        type: "item",
        id: userId,
        label: userId === options.viewerId ? "You" : (options.nameOf(userId) ?? "Unknown"),
        ...(seconds !== undefined ? { detail: options.when(seconds) } : {}),
        onSelect: () => options.open(userId),
      }
    })
}
