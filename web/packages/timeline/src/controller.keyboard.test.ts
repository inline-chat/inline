import { describe, expect, it } from "vitest"
import { KEYBOARD_ROW_MARGIN_PX } from "./constants"
import { messageItemKey } from "./items"
import { rowInViewOffset } from "./policy"
import { history, mid, msg } from "./testing/fixtures"
import { createHarness, LIVE, type Harness, type HarnessOptions } from "./testing/harness"

const key = (id: number) => messageItemKey(msg(id))
const openAtLatest = (options: HarnessOptions = {}) => {
  const h = createHarness({ paddingBottom: 10, ...options })
  h.open({ kind: "latest" }, history(1, 200))
  return h
}
const bottomOf = (h: Harness, id: number) => h.fake.host.rowRect(key(id))!.bottom
/** The newest message whose top is above the viewport. */
const firstAbove = (h: Harness) => {
  let id = 200
  while (h.top(key(id)) >= 0) id--
  return id
}

describe("a row the arrow keys moved to", () => {
  it("does not scroll for a row in view, and stays at latest", () => {
    const h = openAtLatest()
    const before = h.fake.offset()
    h.act(() => h.controller.showRow(key(199), "up"))
    h.advance(300)
    expect(h.fake.offset()).toBe(before)
    expect(h.controller.mode.peek()).toBe("following")
    h.update(history(1, 201))
    expect(Math.abs(h.distance())).toBeLessThanOrEqual(1)
  })

  it("comes in from above with a little room, at once, and the list stops following", () => {
    const h = openAtLatest()
    const id = firstAbove(h)
    h.act(() => h.controller.showRow(key(id), "up"))
    expect(Math.abs(h.top(key(id)) - KEYBOARD_ROW_MARGIN_PX)).toBeLessThanOrEqual(1)
    expect(h.controller.mode.peek()).toBe("reading")
    expect(h.controller.latestButton.peek().visible).toBe(true)
    // What arrives below moves nothing, and the place (the row cut by the top edge) is saved.
    h.advance(300)
    expect(h.places.at(-1)).toMatchObject({ messageId: mid(id - 1) })
    const top = h.top(key(id))
    h.update(history(1, 203))
    expect(Math.abs(h.top(key(id)) - top)).toBeLessThan(1)
  })

  it("comes in from below, and the newest one brings the list back to latest", () => {
    const h = openAtLatest()
    h.scrollAndSettle(-900)
    const below = [...Array(200).keys()].map((n) => n + 1).find((id) => (h.fake.rowTop(key(id)) ?? -1) > 600)!
    h.act(() => h.controller.showRow(key(below), "down"))
    expect(Math.abs(bottomOf(h, below) - (600 - KEYBOARD_ROW_MARGIN_PX))).toBeLessThanOrEqual(1)
    expect(h.controller.mode.peek()).toBe("reading")
    h.act(() => h.controller.showRow(key(200), "down"))
    expect(Math.abs(h.distance())).toBeLessThanOrEqual(1)
    expect(h.controller.mode.peek()).toBe("following")
  })

  it("asks for older messages when it nears the start of what is loaded", () => {
    const h = createHarness()
    h.open({ kind: "latest" }, history(150, 200), LIVE)
    let id = 200
    while (id > 150 && h.requests.length === 0) h.act(() => h.controller.showRow(key(--id), "up"))
    expect(h.requests).toEqual(["older"])
    const top = h.top(key(id))
    h.update(history(100, 200))
    expect(Math.abs(h.top(key(id)) - top)).toBeLessThan(1)
  })

  it("ends a jump in progress", () => {
    const h = openAtLatest()
    h.act(() => h.controller.jumpToMessage(mid(180)))
    h.advance(100)
    expect(h.controller.debug().animating).toBe(true)
    h.act(() => h.controller.showRow(key(195), "up"))
    expect(h.controller.debug().animating).toBe(false)
    expect(h.controller.mode.peek()).not.toBe("target")
  })
})

describe("rowInViewOffset", () => {
  const input = { offset: 1000, viewportHeight: 600, contentHeight: 5000, insetTop: 0, insetBottom: 0 }
  const to = (rowTop: number, rowBottom: number, travel: "up" | "down", more = {}) =>
    rowInViewOffset({ ...input, rowTop, rowBottom, travel, ...more }) - input.offset

  it("moves as little as possible", () => {
    expect(to(100, 200, "up")).toBe(0)
    expect(to(-50, 50, "up")).toBe(-62)
    expect(to(580, 640, "down")).toBe(52)
  })

  it("shows the end a tall message was reached from", () => {
    expect(to(-900, 100, "up")).toBe(-488)
    expect(to(500, 1500, "down")).toBe(488)
  })

  it("keeps clear of what covers the list", () => {
    expect(to(20, 80, "up", { insetTop: 40 })).toBe(-32)
    expect(to(480, 560, "down", { insetBottom: 100 })).toBe(72)
  })
})
