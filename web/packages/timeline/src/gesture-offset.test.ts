// @vitest-environment happy-dom
/**
 * The list on an iPhone, where a gesture undoes any scroll position a page sets while it lasts. The element stands
 * in for Safari: `scrollTop` moves only as the gesture says. What Safari itself does with it is checked by hand
 * (see the module).
 */
import { afterEach, describe, expect, it } from "vitest"
import { createDomHost, DEFAULT_KEY_ATTRIBUTE, type DomHost } from "./dom-host"
import { GESTURE_REACH_PX, GESTURE_REST_MS } from "./constants"
import type { HostEvent } from "./host"
import { createFakeHost } from "./testing/fake-host"

const hosts: DomHost[] = []
afterEach(() => {
  for (const host of hosts.splice(0)) host.dispose()
  document.body.replaceChildren()
})

const setup = (options: { scrollEnd?: boolean; frameMs?: number } = {}) => {
  const time = createFakeHost(options.frameMs === undefined ? {} : { frameMs: options.frameMs })
  const container = document.createElement("div")
  const content = document.createElement("div")
  content.setAttribute(DEFAULT_KEY_ATTRIBUTE, "content")
  container.append(content)
  document.body.append(container)
  if (options.scrollEnd !== false) Object.defineProperty(container, "onscrollend", { value: null, configurable: true })
  // The browser's scrollable height shrinks by a margin that lifts the content.
  const margin = () => Number.parseFloat(content.style.marginBlockStart || "0")
  Object.defineProperty(container, "scrollHeight", { get: () => 5000 + margin(), configurable: true })
  const overflows: string[] = []
  Object.defineProperty(container, "offsetHeight", { get: () => (overflows.push(container.style.overflowY), 700), configurable: true })
  const host = createDomHost(container, { content, clock: time.clock, frames: time.frames, gestureOwnsOffset: true })
  hosts.push(host)
  const events: HostEvent[] = []
  host.subscribe((event) => events.push(event))
  host.setScrollOffset(1000)
  const touch = (type: string, y?: number) =>
    container.dispatchEvent(new TouchEvent(type, { touches: y === undefined ? [] : ([{ clientY: y }] as unknown as Touch[]) }))
  /** The gesture moves the list, from where it had it. */
  const moveTo = (top: number) => {
    container.scrollTop = top
    container.dispatchEvent(new Event("scroll"))
  }
  const rest = () => container.dispatchEvent(new Event("scrollend"))
  return { time, container, content, host, events, touch, moveTo, rest, margin, overflows }
}

describe("a list whose gestures own the scroll position", () => {
  it("holds a correction as a margin until the fling is over, then makes it the position", () => {
    const { container, host, touch, moveTo, rest, margin } = setup()
    touch("touchstart", 100)
    moveTo(900)
    touch("touchend")
    moveTo(600)
    // 1200 px of older rows came in above.
    host.setScrollOffset(1800, "correction")
    expect(container.scrollTop).toBe(600)
    expect(margin()).toBe(-1200)
    expect(host.scrollOffset()).toBe(1800)
    expect(host.contentHeight()).toBe(5000)
    moveTo(400)
    expect(host.scrollOffset()).toBe(1600)
    host.setScrollOffset(1900, "correction")
    expect(margin()).toBe(-1500)
    moveTo(300)
    rest()
    expect(margin()).toBe(0)
    expect(container.scrollTop).toBe(1800)
    expect(host.scrollOffset()).toBe(1800)
    // At rest a correction is written at once again.
    host.setScrollOffset(1850, "correction")
    expect(container.scrollTop).toBe(1850)
    expect(margin()).toBe(0)
  })

  it("settles before it says that scrolling ended", () => {
    const { container, host, touch, moveTo, rest } = setup()
    const tops: number[] = []
    host.subscribe((event) => event.kind === "scrollEnd" && tops.push(container.scrollTop))
    touch("touchstart", 100)
    moveTo(900)
    touch("touchend")
    host.setScrollOffset(1400, "correction")
    rest()
    expect(tops).toEqual([1400])
  })

  it("holds while a finger drags, in both directions, and through the next fling", () => {
    const { container, host, touch, moveTo, rest, margin } = setup()
    touch("touchstart", 100)
    moveTo(980)
    host.setScrollOffset(1180, "correction")
    expect(margin()).toBe(-200)
    // Rows above got shorter by more than came in.
    host.setScrollOffset(880, "correction")
    expect(margin()).toBe(100)
    touch("touchend")
    moveTo(800)
    // Caught, and thrown again, before it came to rest.
    touch("touchstart", 100)
    moveTo(700)
    touch("touchend")
    expect(host.scrollOffset()).toBe(600)
    moveTo(650)
    rest()
    expect(margin()).toBe(0)
    expect(container.scrollTop).toBe(550)
  })

  it("waits for a tap to end, and for a drag the list came to rest under", () => {
    const { container, host, time, touch, moveTo, rest, margin } = setup()
    touch("touchstart", 100)
    host.setScrollOffset(1100, "correction")
    expect(container.scrollTop).toBe(1000)
    // A lifted finger may have thrown the list: that is known a moment later.
    touch("touchend")
    host.setScrollOffset(1150, "correction")
    expect(margin()).toBe(-150)
    time.advance(GESTURE_REST_MS + 20)
    expect(margin()).toBe(0)
    expect(container.scrollTop).toBe(1150)

    touch("touchstart", 100)
    moveTo(1050)
    host.setScrollOffset(1250, "correction")
    rest()
    time.advance(GESTURE_REST_MS + 20)
    expect(container.scrollTop).toBe(1050)
    touch("touchend")
    time.advance(GESTURE_REST_MS + 20)
    expect(container.scrollTop).toBe(1250)
  })

  it("is not taken for resting after a busy moment, when the timer comes before the list's new position", () => {
    const { container, host, time, touch, moveTo, rest, margin } = setup({ frameMs: GESTURE_REST_MS * 1.5 })
    touch("touchstart", 100)
    moveTo(900)
    touch("touchend")
    host.setScrollOffset(2100, "correction")
    // One long frame: whatever was due runs late, then the page hears where the fling got to.
    time.frame()
    expect(margin()).toBe(-1200)
    moveTo(300)
    time.frame()
    expect(margin()).toBe(-1200)
    moveTo(250)
    rest()
    expect(margin()).toBe(0)
    expect(container.scrollTop).toBe(1450)
  })

  it("ends a fling at the first row there was when it began, and the next one goes on", () => {
    const { container, host, touch, moveTo, rest, margin, overflows } = setup()
    touch("touchstart", 100)
    moveTo(900)
    host.setScrollOffset(2100, "correction")
    // Pulled past it: the finger still holds the list.
    moveTo(-30)
    expect(overflows).toEqual([])
    touch("touchend")
    moveTo(-24)
    expect(overflows).toEqual(["hidden"])
    expect(margin()).toBe(0)
    expect(container.scrollTop).toBe(1176)

    touch("touchstart", 100)
    moveTo(1100)
    touch("touchend")
    moveTo(700)
    rest()
    expect(container.scrollTop).toBe(700)
    // With nothing held the list bounces at its top as ever.
    moveTo(-10)
    expect(overflows).toHaveLength(1)
  })

  it("settles some time after the last movement where the end is not announced", () => {
    const { container, host, time, touch, moveTo, margin } = setup({ scrollEnd: false })
    touch("touchstart", 100)
    moveTo(900)
    touch("touchend")
    host.setScrollOffset(1500, "correction")
    // The end of a fling moves a pixel now and then.
    time.advance(GESTURE_REST_MS - 40)
    moveTo(899)
    time.advance(GESTURE_REST_MS - 40)
    expect(margin()).toBe(-600)
    time.advance(60)
    expect(margin()).toBe(0)
    expect(container.scrollTop).toBe(1499)
  })

  it("takes any movement it did not make for a gesture: a trackpad on an iPad sends no touches", () => {
    const { container, host, moveTo, rest, margin } = setup()
    // The scroll event of its own write is not one.
    container.dispatchEvent(new Event("scroll"))
    host.setScrollOffset(1200, "correction")
    expect(container.scrollTop).toBe(1200)
    moveTo(1100)
    host.setScrollOffset(1600, "correction")
    expect(container.scrollTop).toBe(1100)
    expect(margin()).toBe(-500)
    rest()
    expect(container.scrollTop).toBe(1600)
  })

  it("stops a fling to go somewhere, at once or animated", () => {
    const { container, host, time, touch, moveTo, margin, overflows } = setup()
    const fling = () => {
      touch("touchstart", 100)
      moveTo(900)
      touch("touchend")
      moveTo(800)
      host.setScrollOffset(1300, "correction")
    }
    fling()
    host.setScrollOffset(4300)
    // An element that cannot scroll has no fling, and it can scroll again right after.
    expect(overflows).toEqual(["hidden"])
    expect(container.style.overflowY).toBe("")
    expect(margin()).toBe(0)
    expect(container.scrollTop).toBe(4300)

    fling()
    let done = 0
    host.animateScroll(4300, { duration: 200, easing: "linear" }, () => done++)
    expect(overflows).toEqual(["hidden", "hidden"])
    expect(margin()).toBe(0)
    expect(container.scrollTop).toBe(1300)
    time.advance(240)
    expect(container.scrollTop).toBe(4300)
    expect(done).toBe(1)

    // Nothing to stop.
    host.setScrollOffset(4000)
    expect(overflows).toHaveLength(2)
  })

  it("asks for more rows ahead, and leaves other engines alone", () => {
    const { host } = setup()
    expect(host.gestureReach).toBe(GESTURE_REACH_PX)
    const container = document.createElement("div")
    const content = document.createElement("div")
    container.append(content)
    const plain = createDomHost(container, { content })
    hosts.push(plain)
    expect(plain.gestureReach).toBeUndefined()
    container.dispatchEvent(new TouchEvent("touchstart", { touches: [{ clientY: 1 }] as unknown as Touch[] }))
    container.scrollTop = 900
    container.dispatchEvent(new Event("scroll"))
    plain.setScrollOffset(1200, "correction")
    expect(container.scrollTop).toBe(1200)
    expect(content.style.marginBlockStart).toBe("")
  })
})
