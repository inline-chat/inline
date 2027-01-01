import { describe, expect, it } from "vitest"
import { FIRST_FRAME_ROWS, FOLLOW_ZONE_PX, GROW_ROWS, REST_DELAY_MS, REST_ROWS_PER_FRAME, UNREAD_WINDOW_SIDE_ROWS } from "./constants"
import { UNREAD_LINE_KEY, messageItemKey, type TimelineItem } from "./items"
import { centeredOffset, holdWithinRow, initialWindowSize, landingOffset } from "./policy"
import { history, mid, msg } from "./testing/fixtures"
import { createHarness, defaultHeight, LIVE, type Harness, type HarnessOptions } from "./testing/harness"

/**
 * A chat opens with a screenful of its rows and the others follow over the
 * next frames. Nobody may notice: the first frame has no gap, it shows the
 * place a full window would open at, and nothing on screen moves afterwards.
 */

const VIEW = 600
const key = (id: number) => messageItemKey(msg(id))
const rendered = (h: Harness) => {
  const { start, end } = h.controller.range.peek()
  return end - start
}
const waiting = (h: Harness) => {
  const { older, newer } = h.controller.debug().rest
  return older + newer
}
/** Every row on screen with its top. */
const visible = (h: Harness) => new Map(h.fake.host.visibleKeys().map((row) => [row, h.top(row)] as const))

const expectNothingMoved = (h: Harness, before: Map<string, number>) => {
  for (const [row, top] of before) expect(Math.abs(h.top(row) - top), row).toBeLessThanOrEqual(1)
}

/** No part of the view is empty while there are rows for it. */
const expectFilled = (h: Harness, view = VIEW) => {
  const { rest } = h.controller.debug()
  const top = h.top(h.fake.keys()[0]!)
  const bottom = h.fake.contentHeight() - h.fake.offset()
  // An offset is written in whole pixels here.
  if (rest.older > 0) expect(top).toBeLessThan(1)
  if (rest.newer > 0) expect(bottom).toBeGreaterThan(view + FOLLOW_ZONE_PX)
  if (rest.older + rest.newer > 0) expect(bottom - top).toBeGreaterThan(view - 1)
}

/** Run to the full window, checking each frame. Returns the frames it took. */
const bringInTheRest = (h: Harness) => {
  let frames = 0
  while (waiting(h) > 0) {
    const before = visible(h)
    const rows = rendered(h)
    h.frame()
    expectNothingMoved(h, before)
    // Both sides, and the separators that belong to the first row of a side.
    expect(rendered(h) - rows).toBeLessThanOrEqual(2 * REST_ROWS_PER_FRAME + 2)
    if (++frames > 40) throw new Error("the rest never comes")
  }
  return frames
}

const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

describe("opening a chat in steps", () => {
  it("shows a screenful at latest first, then the rest of the window above it", () => {
    const h = createHarness()
    h.openFirstFrame({ kind: "latest" }, history(1, 400))
    expect(rendered(h)).toBeLessThanOrEqual(FIRST_FRAME_ROWS + 1)
    expect(h.distance()).toBeLessThanOrEqual(1)
    expect(h.controller.mode.peek()).toBe("following")
    expectFilled(h)

    // It is on screen for a moment before any more work.
    h.advance(REST_DELAY_MS - 20)
    expect(rendered(h)).toBeLessThanOrEqual(FIRST_FRAME_ROWS + 1)
    expect(bringInTheRest(h)).toBeGreaterThan(1)
    expect(rendered(h)).toBeGreaterThanOrEqual(initialWindowSize(VIEW))
    expect(h.distance()).toBeLessThanOrEqual(1)
    expect(h.requests).toEqual([])
  })

  it("adds rows before the first frame paints when they do not fill the view", () => {
    const h = createHarness({ heightOf: () => 20 })
    h.openFirstFrame({ kind: "latest" }, history(1, 400))
    expectFilled(h)
    expect(h.distance()).toBeLessThanOrEqual(1)
    expect(rendered(h)).toBeLessThan(initialWindowSize(VIEW))
  })

  it("renders everything at once when the chat is short", () => {
    const h = createHarness()
    h.openFirstFrame({ kind: "latest" }, history(1, 8), { ...LIVE, hasOlder: false })
    expect(rendered(h)).toBe(h.items.length)
    expect(waiting(h)).toBe(0)
  })

  it("asks for older messages when all that is loaded does not fill the view", () => {
    const h = createHarness({ heightOf: () => 20 })
    h.openFirstFrame({ kind: "latest" }, history(1, 25), LIVE)
    expect(rendered(h)).toBe(h.items.length)
    expect(h.requests).toEqual(["older"])
  })

  it("puts the unread line at the top from the first frame", () => {
    const h = createHarness()
    h.openFirstFrame({ kind: "unread", boundary: mid(100) }, history(1, 200))
    expect(h.top(UNREAD_LINE_KEY)).toBeCloseTo(0, 0)
    expectFilled(h)
    bringInTheRest(h)
    expect(h.top(UNREAD_LINE_KEY)).toBeCloseTo(0, 0)
    expect(h.controller.mode.peek()).toBe("restoring")
  })

  it("opens at the bottom and reads everything when the unread messages fit on screen", () => {
    const h = createHarness({ heightOf: () => 20 })
    h.openFirstFrame({ kind: "unread", boundary: mid(178) }, history(1, 200))
    expect(h.distance()).toBeLessThanOrEqual(1)
    expect(h.controller.mode.peek()).toBe("following")
    expect(h.reads).toEqual([{ kind: "readAll", maxId: mid(200) }])
    expectFilled(h)
  })

  it("does not take the end of the rendered rows for the end of the chat", () => {
    // Twenty rows of 30 px below the place fill the view exactly.
    const h = createHarness({ heightOf: () => 30 })
    h.openFirstFrame({ kind: "place", place: { messageId: mid(100), offset: 0 } }, history(1, 200))
    expect(h.controller.mode.peek()).toBe("restoring")
    bringInTheRest(h)
    expect(h.top(key(100))).toBeCloseTo(0, 0)
    expect(h.controller.mode.peek()).toBe("restoring")
  })

  it("leaves the rest to scrolling once the user moves", () => {
    const h = createHarness()
    h.openFirstFrame({ kind: "latest" }, history(1, 400))
    const reading = h.reading()
    const before = h.top(reading)
    h.scroll(-30)
    expect(waiting(h)).toBe(0)
    expect(h.top(reading) - before).toBeCloseTo(30, 0)
    // Within a view of the first row, scrolling brings the ones above it, as at any other time.
    const rows = rendered(h)
    h.scroll(-100)
    expect(rendered(h)).toBe(rows + GROW_ROWS)
    h.advance(400)
    expect(h.top(reading) - before).toBeCloseTo(130, 0)
  })

  it("lets a jump take over", () => {
    const h = createHarness()
    h.openFirstFrame({ kind: "latest" }, history(1, 400))
    h.act(() => h.controller.jumpToMessage(mid(50)))
    expect(waiting(h)).toBe(0)
    h.advance(1000)
    expect(h.top(key(50)) + defaultHeight(h.items.find((item) => item.key === key(50))!) / 2).toBeCloseTo(VIEW / 2, 0)
  })

  it("follows a message that arrives while the rest comes in", () => {
    const h = createHarness()
    h.openFirstFrame({ kind: "latest" }, history(1, 400))
    h.frame()
    h.update(history(1, 401))
    expect(h.distance()).toBeLessThanOrEqual(1)
    bringInTheRest(h)
    expect(h.fake.rowTop(key(401))).toBeDefined()
    expect(rendered(h)).toBeGreaterThanOrEqual(initialWindowSize(VIEW))
    expect(h.distance()).toBeLessThanOrEqual(1)
  })

  it("shows a screenful of the first page when it arrives, and of a page above a reader at the bottom", () => {
    const h = createHarness()
    h.openFirstFrame({ kind: "latest" }, [], { ...LIVE, loading: "initial" })
    h.update(history(150, 200), LIVE)
    expect(rendered(h)).toBeLessThanOrEqual(FIRST_FRAME_ROWS + 1)
    expect(h.distance()).toBeLessThanOrEqual(1)
    expectFilled(h)
    bringInTheRest(h)
    expect(rendered(h)).toBe(h.items.length)

    // Only the last message was on the device, then the page around it comes.
    h.openFirstFrame({ kind: "latest" }, history(200, 200), LIVE)
    h.update(history(150, 200), LIVE)
    expect(rendered(h)).toBeLessThan(20)
    expectFilled(h)
    bringInTheRest(h)
    expect(h.distance()).toBeLessThanOrEqual(1)

    // A page nobody at the bottom sees: nothing moves, and only a window of it is rendered.
    const before = visible(h)
    const rows = rendered(h)
    h.update(history(1, 200), LIVE)
    expect(rendered(h)).toBeLessThanOrEqual(rows + 1)
    expectNothingMoved(h, before)
    bringInTheRest(h)
    expect(rendered(h)).toBeLessThanOrEqual(rows + initialWindowSize(VIEW) + 2)
  })

  it("gives a reader at the top the next few rows of the page above, and the others as they scroll", () => {
    const h = createHarness()
    h.open({ kind: "latest" }, history(150, 200), LIVE)
    h.scrollAndSettle(-10_000)
    const reading = h.reading()
    const before = h.top(reading)
    const rows = rendered(h)
    h.update(history(100, 200), LIVE)
    // A day's separator can go with the messages above it, or come.
    expect(Math.abs(rendered(h) - rows - GROW_ROWS)).toBeLessThanOrEqual(1)
    expect(Math.abs(h.top(reading) - before)).toBeLessThan(1)
    for (let i = 0; i < 40 && rendered(h) < h.items.length; i++) {
      expect(h.fake.offset()).toBeGreaterThan(200)
      h.scroll(-200)
    }
    expect(rendered(h)).toBe(h.items.length)
  })

  it("goes on where it was when the list is taken away and attached again", () => {
    const h = createHarness()
    h.openFirstFrame({ kind: "latest" }, history(1, 400))
    h.controller.detach()
    h.advance(400)
    const rows = rendered(h)
    h.controller.attach(h.fake.host)
    expect(rendered(h)).toBe(rows)
    bringInTheRest(h)
    expect(rendered(h)).toBeGreaterThanOrEqual(initialWindowSize(VIEW))
  })
})

describe("while the rest comes in", () => {
  for (let seed = 1; seed <= 200; seed++) {
    it(`keeps the place through pages, messages and sizes, seed ${seed}`, () => {
      const next = random(seed)
      const between = (low: number, high: number) => low + Math.floor(next() * (high - low + 1))
      const h = createHarness({ heightOf: (item) => (item.kind === "message" ? 24 + (Number(item.row.messageId) % 5) * 13.5 : 28) })
      let [from, to] = [200, 200 + between(30, 140)]
      const gone = new Set<number>()
      const rows = () => history(from, to).filter((row) => !gone.has(Number(row.messageId)))
      const latest = next() < 0.5
      const target = latest ? to : between(from + 10, to - 25)
      h.openFirstFrame(latest ? { kind: "latest" } : { kind: "place", place: { messageId: mid(target), offset: 0 } }, rows())
      const landed = h.controller.mode.peek()
      const top = latest ? 0 : h.top(key(target))
      for (let step = 0; step < 14; step++) {
        const what = between(0, 5)
        if (what === 0) h.update((from -= between(1, 50), rows()))
        else if (what === 1) h.update(((to += 1), rows()))
        else if (what === 2) {
          const id = between(from, to - 1)
          if (id !== target) h.update((gone.add(id), rows()))
        } else if (what === 3) {
          const row = h.fake.keys()[between(0, h.fake.keys().length - 1)]!
          if (row !== key(target)) h.resize(row, between(20, 400))
        }
        h.frame()
        h.frame()
        if (landed === "following") expect(h.distance(), `after ${what}`).toBeLessThanOrEqual(1)
        else if (h.distance() > 1) expect(Math.abs(h.top(key(target)) - top), `after ${what}`).toBeLessThanOrEqual(1)
        expectFilled(h)
      }
      h.advance(300)
      expect(waiting(h)).toBe(0)
    })
  }
})

describe("opening in steps lands where a full window would", () => {
  /** The top of the row a full window opens at, computed from the heights alone. */
  const expected = (
    items: readonly TimelineItem[],
    heightOf: (item: TimelineItem) => number,
    at: number,
    side: { before: number; after: number },
    view: number,
    place: { kind: "hold"; offset: number } | { kind: "center" },
  ) => {
    let start = Math.max(0, at - side.before)
    while (start > 0 && items[start - 1]!.kind !== "message") start--
    const window = items.slice(start, Math.min(items.length, at + side.after))
    const contentHeight = window.reduce((sum, item) => sum + heightOf(item), 0)
    const rowTop = window.slice(0, at - start).reduce((sum, item) => sum + heightOf(item), 0)
    const rowBottom = rowTop + heightOf(items[at]!)
    const max = Math.max(0, contentHeight - view)
    const offset =
      place.kind === "hold"
        ? (landingOffset({ offset: 0, rowTop, viewportHeight: view, contentHeight, insetTop: 0, hold: holdWithinRow(place.offset, rowBottom - rowTop) }) ?? max)
        : centeredOffset({ offset: 0, rowTop, rowBottom, viewportHeight: view, contentHeight, insetTop: 0, insetBottom: 0 })
    return rowTop - offset
  }

  for (let seed = 1; seed <= 300; seed++) {
    it(`seed ${seed}`, () => {
      const next = random(seed)
      const between = (low: number, high: number) => low + Math.floor(next() * (high - low + 1))
      const view = between(200, 1400)
      const count = between(1, 260)
      const small = between(16, 60)
      const tall = next() < 0.3 ? between(300, 2000) : between(20, 200)
      const heights = new Map<string, number>()
      const heightOf = (item: TimelineItem) => {
        let height = heights.get(item.key)
        if (height === undefined) heights.set(item.key, (height = next() < 0.8 ? small + next() * 8 : tall + next()))
        return height
      }
      const options: HarnessOptions = { viewportHeight: view, heightOf }
      const h = createHarness(options)
      const rows = history(1, count)
      const page = initialWindowSize(view)
      const target = between(1, count)
      const kind = (["latest", "unread", "place", "message"] as const)[between(0, 3)]!
      const placeOffset = -between(0, 40)
      const window = { ...LIVE, hasOlder: false }
      if (kind === "latest") h.openFirstFrame({ kind }, rows, window)
      else if (kind === "unread") h.openFirstFrame({ kind, boundary: mid(target) }, rows, window)
      else if (kind === "place") h.openFirstFrame({ kind, place: { messageId: mid(target), offset: placeOffset } }, rows, window)
      else h.openFirstFrame({ kind, messageId: mid(target) }, rows, window)

      expect(h.controller.debug().placement).toBeNull()
      expectFilled(h, view)

      const lineAt = h.items.findIndex((item) => item.key === UNREAD_LINE_KEY)
      const anchor = kind === "unread" ? (lineAt < 0 ? undefined : UNREAD_LINE_KEY) : kind === "latest" ? undefined : key(target)
      const check = () => {
        if (anchor === undefined) {
          expect(h.fake.contentHeight() - view - h.fake.offset()).toBeLessThanOrEqual(1)
          return
        }
        const at = h.items.findIndex((item) => item.key === anchor)
        const side =
          kind === "unread"
            ? { before: UNREAD_WINDOW_SIDE_ROWS, after: Math.max(UNREAD_WINDOW_SIDE_ROWS, page) }
            : { before: page, after: page }
        const top = expected(h.items, heightOf, at, side, view, kind === "message" ? { kind: "center" } : { kind: "hold", offset: kind === "place" ? placeOffset : 0 })
        expect(Math.abs(h.top(anchor) - top), `${kind} ${target} of ${count}, view ${view}`).toBeLessThanOrEqual(1)
      }
      check()
      while (waiting(h) > 0) {
        const before = visible(h)
        h.frame()
        expectNothingMoved(h, before)
      }
      check()
      // The same window as before, on both sides.
      const { start, end } = h.controller.range.peek()
      const at = anchor === undefined ? h.items.length : h.items.findIndex((item) => item.key === anchor)
      expect(at - start).toBeGreaterThanOrEqual(Math.min(at, anchor === undefined ? page : kind === "unread" ? UNREAD_WINDOW_SIDE_ROWS : page))
      if (anchor !== undefined) expect(end - at).toBeGreaterThanOrEqual(Math.min(h.items.length - at, kind === "unread" ? UNREAD_WINDOW_SIDE_ROWS : page))
    })
  }
})
