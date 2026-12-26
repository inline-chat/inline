import type { RowKey } from "@inline/core-protocol"
import { describe, expect, it } from "vitest"
import {
  contentHeight,
  firstIndexBelow,
  LINE_HEIGHT,
  LIST_PADDING,
  listGap,
  lowerBound,
  NO_GAP,
  rowMetrics,
  rowTop,
  scrollToReveal,
  unreadBelow,
  unreadScrollPlan,
  visibleRange,
  windowKeys,
} from "./geometry"

const keys = (n: number) => Array.from({ length: n }, (_, i) => `dialog:${i}` as RowKey)

describe("row metrics", () => {
  it("match the Mac item sizes", () => {
    expect(rowMetrics("compact")).toEqual({ rowHeight: 30, showsPreview: false })
    expect(rowMetrics("standard")).toEqual({ rowHeight: 40, showsPreview: true })
    // A finger needs the same room whatever a row says.
    expect(rowMetrics("compact", true)).toEqual({ rowHeight: 44, showsPreview: false })
    expect(rowMetrics("standard", true)).toEqual({ rowHeight: 44, showsPreview: true })
  })

  it("lay rows out at fixed offsets after the padding", () => {
    expect(rowTop(0, 40)).toBe(LIST_PADDING)
    expect(rowTop(10, 40)).toBe(LIST_PADDING + 400)
    expect(contentHeight(0, 40)).toBe(0)
    expect(contentHeight(5000, 40)).toBe(5000 * 40 + 2 * LIST_PADDING)
  })
})

describe("visibleRange", () => {
  it("covers the viewport plus overscan, clamped to the list", () => {
    expect(visibleRange({ scrollTop: 0, height: 400 }, 5000, 40, 8)).toEqual({ first: 0, last: 18 })
    // Scrolled to row 100: rows 100..109 visible, 8 more each side.
    const top = rowTop(100, 40)
    expect(visibleRange({ scrollTop: top, height: 400 }, 5000, 40, 8)).toEqual({ first: 92, last: 118 })
    expect(visibleRange({ scrollTop: 1e9, height: 400 }, 50, 40, 8)).toEqual({ first: 50, last: 50 })
    expect(visibleRange({ scrollTop: 0, height: 400 }, 0, 40)).toEqual({ first: 0, last: 0 })
  })

  it("stays bounded for any list length", () => {
    const range = visibleRange({ scrollTop: 123_456, height: 900 }, 1_000_000, 30, 8)
    expect(range.last - range.first).toBeLessThanOrEqual(Math.ceil(900 / 30) + 1 + 16)
  })
})

describe("the gap for the line and \"New thread\"", () => {
  const gap = (mode: "inbox" | "all" | "archived", pinned: number, newThread = true) => listGap({ mode, pinned, rowHeight: 40, newThread })

  it("is under the pinned chats among the open ones, on top among all, and nowhere in the archive", () => {
    expect(gap("inbox", 3)).toEqual({ at: 3, line: LINE_HEIGHT, size: LINE_HEIGHT + 40 })
    expect(gap("inbox", 0)).toEqual({ at: 0, line: 0, size: 40 })
    expect(gap("all", 3)).toEqual({ at: 0, line: 0, size: 40 })
    expect(gap("archived", 3)).toEqual(NO_GAP)
    expect(gap("inbox", 3, false)).toEqual({ at: 3, line: LINE_HEIGHT, size: LINE_HEIGHT })
    expect(gap("all", 3, false).size).toBe(0)
  })

  it("moves the rows below it, and gives an empty list its height", () => {
    const below = gap("inbox", 3)
    expect([0, 2, 3, 4].map((index) => rowTop(index, 40, below))).toEqual([6, 86, 126 + 54, 166 + 54])
    expect(contentHeight(10, 40, below)).toBe(400 + 54 + 2 * LIST_PADDING)
    expect(contentHeight(0, 40, gap("inbox", 0))).toBe(40 + 2 * LIST_PADDING)
  })

  it("the rows on screen, and the first one below, are the ones that stand there", () => {
    const count = 30
    // One expectation at the end: tens of thousands of them are slow on a busy machine.
    const wrong: unknown[] = []
    for (const at of [0, 1, 7, 29, 30]) {
      for (const size of [0, 14, 44, 54]) {
        const below = { at, line: 0, size }
        const tops = Array.from({ length: count }, (_, index) => rowTop(index, 40, below))
        for (let scrollTop = 0; scrollTop < contentHeight(count, 40, below); scrollTop += 3) {
          const bottom = scrollTop + 200
          const { first, last } = visibleRange({ scrollTop, height: 200 }, count, 40, 0, below)
          const shown = tops.flatMap((top, index) => (top + 40 > scrollTop && top < bottom ? [index] : []))
          const next = tops.findIndex((top) => top >= bottom)
          const under = Math.min(count, firstIndexBelow({ scrollTop, height: 200 }, 40, below))
          if (
            tops.slice(first, last).length !== shown.length ||
            (shown.length > 0 && first !== shown[0]) ||
            under !== (next < 0 ? count : next)
          ) wrong.push({ at, size, scrollTop, first, last, shown, under, next })
        }
      }
    }
    expect(wrong).toEqual([])
  })

  it("comes along when the row under it is revealed upwards, so the first chat brings the top of the list", () => {
    const viewport = { scrollTop: 900, height: 400 }
    expect(scrollToReveal(3, viewport, 100, 40, gap("inbox", 3))).toBe(rowTop(3, 40) - LIST_PADDING)
    expect(scrollToReveal(4, viewport, 100, 40, gap("inbox", 3))).toBe(rowTop(4, 40, gap("inbox", 3)) - LIST_PADDING)
    expect(scrollToReveal(0, viewport, 100, 40, gap("all", 0))).toBe(0)
  })
})

describe("windowKeys", () => {
  const list = keys(100)

  it("is the range when the extra row is inside it", () => {
    expect(windowKeys(list, { first: 10, last: 13 }, 11)).toEqual(["dialog:10", "dialog:11", "dialog:12"])
  })

  it("adds the extra row in list order", () => {
    expect(windowKeys(list, { first: 10, last: 12 }, 2)).toEqual(["dialog:2", "dialog:10", "dialog:11"])
    expect(windowKeys(list, { first: 10, last: 12 }, 90)).toEqual(["dialog:10", "dialog:11", "dialog:90"])
    expect(windowKeys(list, { first: 10, last: 12 }, 500)).toEqual(["dialog:10", "dialog:11"])
  })
})

describe("scrollToReveal", () => {
  const viewport = { scrollTop: rowTop(20, 40), height: 400 }

  it("leaves a fully visible row alone", () => {
    expect(scrollToReveal(22, viewport, 100, 40)).toBeUndefined()
  })

  it("scrolls up to a row above, with the padding as margin", () => {
    expect(scrollToReveal(5, viewport, 100, 40)).toBe(rowTop(5, 40) - LIST_PADDING)
    expect(scrollToReveal(0, viewport, 100, 40)).toBe(0)
  })

  it("scrolls down just enough for a row below, clamped to the end", () => {
    expect(scrollToReveal(40, viewport, 100, 40)).toBe(rowTop(41, 40) + LIST_PADDING - 400)
    expect(scrollToReveal(99, viewport, 100, 40)).toBe(contentHeight(100, 40) - 400)
  })
})

describe("unread below", () => {
  it("finds the first row below the bottom edge; a cut row counts as visible", () => {
    expect(firstIndexBelow({ scrollTop: 0, height: 406 }, 40)).toBe(10)
    expect(firstIndexBelow({ scrollTop: 0, height: 407 }, 40)).toBe(11)
  })

  it("counts prominent unread rows below and targets the nearest", () => {
    expect(lowerBound([1, 4, 9, 20], 5)).toBe(2)
    expect(unreadBelow([1, 4, 9, 20], 5)).toEqual({ count: 2, target: 9 })
    expect(unreadBelow([1, 4], 5)).toEqual({ count: 0 })
    expect(unreadBelow([], 0)).toEqual({ count: 0 })
  })

  it("centers the target, jumping first when it is more than a viewport away (Mac plan)", () => {
    const near = unreadScrollPlan({ currentOffset: 0, targetTop: 500, targetBottom: 540, viewportHeight: 400, contentHeight: 4000 })
    expect(near).toEqual({ targetOffset: 320, animatedStartOffset: 0, usesLongDistanceJump: false })
    const far = unreadScrollPlan({ currentOffset: 0, targetTop: 3000, targetBottom: 3040, viewportHeight: 400, contentHeight: 4000 })
    expect(far.targetOffset).toBe(2820)
    expect(far.usesLongDistanceJump).toBe(true)
    expect(far.animatedStartOffset).toBe(2420)
    const end = unreadScrollPlan({ currentOffset: 0, targetTop: 3960, targetBottom: 4000, viewportHeight: 400, contentHeight: 4000 })
    expect(end.targetOffset).toBe(3600)
  })
})
