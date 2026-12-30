/**
 * Geometry of the windowed sidebar list. Rows have one fixed height per
 * density (the Mac's `SidebarItemSize.rowHeight`) and stand one below the
 * other but for one gap, so every position is arithmetic: no measuring, and
 * an index maps to an offset exactly.
 */

import type { RowKey } from "@inline/core-protocol"
import { signal, type ReadSignal } from "@inline/reactive"
import type { SidebarMode } from "@inline/view/features"

export type SidebarDensity = "compact" | "standard"

export type RowMetrics = {
  /** Height of one row, including the 1 px visual gap (Mac `itemVisualGap`). */
  readonly rowHeight: number
  /** Whether the row shows a second line with the preview. */
  readonly showsPreview: boolean
}

/** Mac `SidebarItemSize`: compact 30 pt, standard 40 pt. 44 and 56 for a finger. */
export const rowMetrics = (density: SidebarDensity, touch = false): RowMetrics => ({
  rowHeight: density === "compact" ? (touch ? 44 : 30) : touch ? 56 : 40,
  showsPreview: density === "standard",
})

const coarse = typeof matchMedia === "function" ? matchMedia("(pointer: coarse)") : undefined
const touched = signal(coarse?.matches ?? false)
coarse?.addEventListener("change", (event) => touched.set(event.matches))
/** Whether the main pointer is a finger, as `@media (pointer: coarse)` has it. */
export const touchFirst: ReadSignal<boolean> = touched

/** Space above the first row and below the last. */
export const LIST_PADDING = 6

/** Rows rendered beyond each edge of the viewport. */
export const DEFAULT_OVERSCAN = 8

export type Viewport = { readonly scrollTop: number; readonly height: number }

/** Rows `first` (inclusive) to `last` (exclusive). */
export type IndexRange = { readonly first: number; readonly last: number }

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

/** The line between the pinned and the open chats, with its space (Mac `openSeparatorHeight`). */
export const LINE_HEIGHT = 14

/** Room above row `at` for what is not a chat: the line, `line` high (0: none), then "New thread". */
export type ListGap = { readonly at: number; readonly line: number; readonly size: number }

export const NO_GAP: ListGap = Object.freeze({ at: 0, line: 0, size: 0 })

/**
 * Where the list opens up, as on the Mac. Among the open chats: under the
 * pinned ones, whose number is `pinned`, for the line and "New thread". Among
 * all chats: at the top, for "New thread". Archived chats have neither.
 */
export const listGap = (input: {
  readonly mode: SidebarMode
  readonly pinned: number
  readonly rowHeight: number
  /** Whether the list has a "New thread" row. */
  readonly newThread: boolean
}): ListGap => {
  const row = input.newThread ? input.rowHeight : 0
  if (input.mode === "archived") return NO_GAP
  if (input.mode === "all") return { at: 0, line: 0, size: row }
  const line = input.pinned > 0 ? LINE_HEIGHT : 0
  return { at: input.pinned, line, size: line + row }
}

export const sameGap = (a: ListGap, b: ListGap): boolean => a.at === b.at && a.line === b.line && a.size === b.size

export const contentHeight = (count: number, rowHeight: number, gap = NO_GAP): number =>
  count === 0 && gap.size === 0 ? 0 : count * rowHeight + gap.size + LIST_PADDING * 2

export const rowTop = (index: number, rowHeight: number, gap = NO_GAP): number =>
  LIST_PADDING + index * rowHeight + (index < gap.at ? 0 : gap.size)

/** How many rows end at or above `offset`: the index of the first one below it, or cut by it. */
const rowsEndedBy = (offset: number, rowHeight: number, gap: ListGap): number => {
  const y = offset - LIST_PADDING
  const ended = Math.floor(y / rowHeight)
  return ended < gap.at ? ended : Math.max(gap.at, Math.floor((y - gap.size) / rowHeight))
}

/** How many rows start above `offset`. */
const rowsStartedBy = (offset: number, rowHeight: number, gap: ListGap): number => {
  const y = offset - LIST_PADDING
  const started = Math.ceil(y / rowHeight)
  return started <= gap.at ? started : Math.max(gap.at, Math.ceil((y - gap.size) / rowHeight))
}

/** The rows that intersect the viewport, widened by `overscan` on each side. */
export const visibleRange = (
  viewport: Viewport,
  count: number,
  rowHeight: number,
  overscan = DEFAULT_OVERSCAN,
  gap = NO_GAP,
): IndexRange => {
  if (count <= 0 || rowHeight <= 0) return { first: 0, last: 0 }
  const bottom = viewport.scrollTop + Math.max(0, viewport.height)
  const first = clamp(rowsEndedBy(viewport.scrollTop, rowHeight, gap) - overscan, 0, count)
  const last = clamp(rowsStartedBy(bottom, rowHeight, gap) + overscan, first, count)
  return { first, last }
}

export const sameRange = (a: IndexRange, b: IndexRange): boolean => a.first === b.first && a.last === b.last

/**
 * The keys to render: the range, plus `extra` (the roving focus row) when it
 * lies outside, kept in list order so the DOM order is the list order.
 */
export const windowKeys = (keys: readonly RowKey[], range: IndexRange, extra?: number): readonly RowKey[] => {
  const slice = keys.slice(range.first, range.last)
  if (extra === undefined || extra < 0 || extra >= keys.length) return slice
  if (extra >= range.first && extra < range.last) return slice
  const key = keys[extra]
  if (key === undefined) return slice
  return extra < range.first ? [key, ...slice] : [...slice, key]
}

/**
 * The scroll offset that brings row `index` fully into view with the least
 * movement, or undefined when it is already fully visible. Upwards the row
 * under the gap brings the gap along: the first row the top of the list.
 */
export const scrollToReveal = (
  index: number,
  viewport: Viewport,
  count: number,
  rowHeight: number,
  gap = NO_GAP,
): number | undefined => {
  if (index < 0 || index >= count) return undefined
  const max = Math.max(0, contentHeight(count, rowHeight, gap) - viewport.height)
  const top = rowTop(index, rowHeight, gap)
  const bottom = top + rowHeight
  if (top < viewport.scrollTop) return clamp(top - LIST_PADDING - (index === gap.at ? gap.size : 0), 0, max)
  if (bottom > viewport.scrollTop + viewport.height) return clamp(bottom + LIST_PADDING - viewport.height, 0, max)
  return undefined
}

/** The first row whose top is at or below the viewport's bottom edge. A row cut by the edge counts as visible. */
export const firstIndexBelow = (viewport: Viewport, rowHeight: number, gap = NO_GAP): number =>
  Math.max(0, rowsStartedBy(viewport.scrollTop + viewport.height, rowHeight, gap))

/** Index of the first value in ascending `sorted` that is >= `value`. */
export const lowerBound = (sorted: readonly number[], value: number): number => {
  let low = 0
  let high = sorted.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if ((sorted[mid] ?? Infinity) < value) low = mid + 1
    else high = mid
  }
  return low
}

export type UnreadBelow = { readonly count: number; readonly target?: number }

export const NO_UNREAD_BELOW: UnreadBelow = Object.freeze({ count: 0 })

/**
 * Prominent unread rows below the viewport (Mac `unreadBelowViewport`): how
 * many, and the nearest one, which the button scrolls to.
 */
export const unreadBelow = (prominentUnread: readonly number[], firstBelow: number): UnreadBelow => {
  const start = lowerBound(prominentUnread, firstBelow)
  const count = prominentUnread.length - start
  if (count <= 0) return NO_UNREAD_BELOW
  return { count, target: prominentUnread[start] }
}

export const sameUnreadBelow = (a: UnreadBelow, b: UnreadBelow): boolean => a.count === b.count && a.target === b.target

export type UnreadScrollPlan = {
  readonly targetOffset: number
  /** Where to jump first so a long scroll animates over one viewport only. */
  readonly animatedStartOffset: number
  readonly usesLongDistanceJump: boolean
}

/**
 * Mac `SidebarUnreadScrollPlan.resolve`: center the target row, clamped to
 * the content; a move longer than a viewport jumps to one viewport short of
 * the target and animates the rest.
 */
export const unreadScrollPlan = (input: {
  readonly currentOffset: number
  readonly targetTop: number
  readonly targetBottom: number
  readonly viewportHeight: number
  readonly contentHeight: number
}): UnreadScrollPlan => {
  const viewport = Math.max(input.viewportHeight, 0)
  const max = Math.max(input.contentHeight - viewport, 0)
  const current = clamp(input.currentOffset, 0, max)
  const middle = (Math.min(input.targetTop, input.targetBottom) + Math.max(input.targetTop, input.targetBottom)) / 2
  const targetOffset = clamp(middle - viewport / 2, 0, max)
  const delta = targetOffset - current
  const usesLongDistanceJump = viewport > 0 && Math.abs(delta) > viewport
  const start = usesLongDistanceJump ? targetOffset - (delta > 0 ? viewport : -viewport) : current
  return { targetOffset, animatedStartOffset: clamp(start, 0, max), usesLongDistanceJump }
}
