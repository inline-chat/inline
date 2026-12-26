/** Movement that is not a wheel, a finger or a scroll key on the list: how it loads, pages, trims and jumps. */
import { describe, expect, it } from "vitest"
import { messageItemKey } from "./items"
import { history, mid, msg } from "./testing/fixtures"
import { createHarness, LIVE } from "./testing/harness"

const key = (id: number) => messageItemKey(msg(id))

describe("a scroll without any input the list knows (middle-button autoscroll, an assistive tool)", () => {
  it("renders and asks for older messages near the top, and saves the place once it rests", () => {
    const h = createHarness()
    h.open({ kind: "latest" }, history(150, 200), LIVE)
    for (let n = 0; n < 200 && h.requests.length === 0; n++) {
      h.fake.host.setScrollOffset(Math.max(0, h.fake.offset() - 40))
      h.frame()
    }
    expect(h.requests).toEqual(["older"])
    h.advance(400)
    expect(h.places.at(-1)).toMatchObject({ messageId: expect.any(String) })
    expect(h.controller.debug().userScrolling).toBe(false)
  })

  it("is not what the browser does to a list that got shorter", () => {
    const h = createHarness()
    h.open({ kind: "latest" }, history(1, 60), LIVE)
    h.scrollAndSettle(-300)
    h.update(history(1, 50))
    h.frame()
    expect(h.controller.debug().userScrolling).toBe(false)
  })
})

describe("page keys from the composer", () => {
  it("move the list by most of a view, as the reader's own scroll", () => {
    const h = createHarness({ insets: { top: 40, bottom: 60 } })
    h.open({ kind: "latest" }, history(1, 200), LIVE)
    const before = h.fake.offset()
    h.act(() => h.controller.scrollPage("up"))
    expect(before - h.fake.offset()).toBe(450)
    expect(h.controller.mode.peek()).toBe("reading")
    h.advance(400)
    expect(h.places.at(-1)).not.toBeNull()
    h.act(() => h.controller.scrollPage("down"))
    expect(Math.abs(h.distance())).toBeLessThanOrEqual(1)
    expect(h.controller.mode.peek()).toBe("following")
  })
})

describe("trimming", () => {
  it("waits while text in the list is selected, and comes with the next rest after", () => {
    const h = createHarness()
    let selected = true
    ;(h.fake.host as { holdsSelection?: () => boolean }).holdsSelection = () => selected
    h.open({ kind: "latest" }, history(1, 900), LIVE)
    for (let n = 0; n < 60; n++) h.scrollAndSettle(-400)
    expect(h.controller.rendered.peek().length).toBeGreaterThan(300)
    expect(h.trims).toHaveLength(0)
    selected = false
    h.scrollAndSettle(-10)
    expect(h.trims.length).toBeGreaterThan(0)
  })
})

describe("a jump to a message that is gone", () => {
  const open = () => {
    const h = createHarness()
    h.open({ kind: "latest" }, history(1, 100), { ...LIVE, hasOlder: false })
    return h
  }

  it("says so once, and lands on the nearest one", () => {
    const h = open()
    h.act(() => h.controller.jumpToMessage(mid(999)))
    h.update(history(1, 100), { ...LIVE, hasOlder: false, loading: "initial" })
    h.update(history(1, 100), { ...LIVE, hasOlder: false })
    h.advance(1500)
    expect(h.gone).toEqual([mid(999)])
    expect(h.fake.host.visibleKeys()).toContain(key(100))
  })

  it("does not when the message was only not reached, nor for a saved place", () => {
    const h = createHarness()
    h.open({ kind: "latest" }, history(50, 100), LIVE)
    h.act(() => h.controller.jumpToMessage(mid(5)))
    h.advance(60_000)
    const place = createHarness()
    place.open({ kind: "place", place: { messageId: mid(999), offset: 0 } }, history(1, 100), { ...LIVE, hasOlder: false })
    place.advance(60_000)
    expect([...h.gone, ...place.gone]).toEqual([])
  })
})
