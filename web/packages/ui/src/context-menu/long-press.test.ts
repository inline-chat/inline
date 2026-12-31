// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { h, mount, pointer } from "../testing/dom"
import { type ContextMenuInvocation, ContextMenuTrigger } from "./trigger"

/** Synthetic touches in the order Safari on iPhone sends them. No device takes part. */
const device = (platform: string, maxTouchPoints: number) => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue(platform)
  vi.spyOn(navigator, "maxTouchPoints", "get").mockReturnValue(maxTouchPoints)
}
const touch = (target: Element, type: string, points: [number, number][] = []) => {
  const event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
    touches: points.map(([clientX, clientY]) => ({ clientX, clientY })),
  })
  target.dispatchEvent(event)
  return event
}
const down = (target: Element, x = 40, y = 50) => {
  pointer(target, "pointerdown", { pointerType: "touch", clientX: x, clientY: y })
  touch(target, "touchstart", [[x, y]])
}

let invoked: ContextMenuInvocation[]
let region: HTMLElement
let row: HTMLElement
let stop: () => void
let open = true

beforeEach(() => {
  vi.useFakeTimers()
  device("iPhone", 5)
  invoked = []
  open = true
  row = h("p", {}, "A message")
  region = mount(h("div", {}, row))
  const trigger = new ContextMenuTrigger({ shouldOpen: () => open, onInvoke: (invocation) => void invoked.push(invocation) })
  stop = trigger.target.attach(region) as () => void
})
afterEach(() => {
  stop()
  document.body.replaceChildren()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("a long press on iPhone and iPad", () => {
  test.each([
    ["iPhone", 5],
    ["MacIntel", 5],
  ])("opens the menu at the finger, once, and letting go presses nothing (%s)", (platform, points) => {
    device(platform, points)
    down(row)
    vi.advanceTimersByTime(440)
    expect(invoked).toHaveLength(0)
    vi.advanceTimersByTime(20)
    expect(invoked).toMatchObject([{ anchor: { x: 40, y: 50, width: 0, height: 0 }, keyboard: false, target: row }])
    expect(touch(row, "touchend").defaultPrevented).toBe(true)
    vi.advanceTimersByTime(2000)
    expect(invoked).toHaveLength(1)
  })

  test("a tap is left alone", () => {
    down(row)
    vi.advanceTimersByTime(200)
    expect(touch(row, "touchend").defaultPrevented).toBe(false)
    vi.advanceTimersByTime(1000)
    expect(invoked).toHaveLength(0)
  })

  test.each<[string, () => void]>([
    ["moves away", () => touch(row, "touchmove", [[40, 65]])],
    ["scrolls it away", () => vi.spyOn(document, "elementFromPoint").mockReturnValue(document.body.appendChild(h("p", {}, "next")))],
    ["is joined by a second", () => touch(document.body, "touchstart", [[40, 50], [90, 90]])],
    ["is taken over by the system", () => touch(row, "touchcancel")],
  ])("is called off when the finger %s", (_what, then) => {
    down(row)
    vi.advanceTimersByTime(200)
    then()
    vi.advanceTimersByTime(1000)
    expect(invoked).toHaveLength(0)
    expect(touch(row, "touchend").defaultPrevented).toBe(false)
  })

  test("the list moving by itself, as while an answer is written, calls nothing off", () => {
    down(row)
    region.dispatchEvent(new Event("scroll"))
    vi.advanceTimersByTime(460)
    expect(invoked).toHaveLength(1)
  })

  test("a finger held still may tremble", () => {
    down(row)
    touch(row, "touchmove", [[44, 46]])
    vi.advanceTimersByTime(460)
    expect(invoked).toHaveLength(1)
  })

  test("selecting text and the callout are off for the press alone, and stay on for a link", () => {
    // happy-dom keeps no property it does not know.
    const set = vi.spyOn(row.style, "setProperty")
    down(row)
    expect(set.mock.calls).toEqual([["-webkit-touch-callout", "none"], ["-webkit-user-select", "none"]])
    set.mockClear()
    touch(row, "touchend")
    expect(set.mock.calls).toEqual([["-webkit-touch-callout", ""], ["-webkit-user-select", ""]])
    const link = h("a", { href: "https://example.com" }, "link")
    row.append(link)
    down(link)
    expect(link.getAttribute("style")).toBeNull()
    expect(set).toHaveBeenCalledTimes(2)
    // Unless the link has a menu of its own.
    link.setAttribute("data-own-menu", "")
    const onLink = vi.spyOn(link.style, "setProperty")
    down(link)
    expect(onLink).toHaveBeenCalledWith("-webkit-touch-callout", "none")
  })

  test("a picture keeps them off: Safari drops the tap on one whose style changes as the finger lifts", () => {
    const picture = h("img", {})
    row.append(picture)
    const set = vi.spyOn(picture.style, "setProperty")
    down(picture)
    touch(picture, "touchend")
    expect(set.mock.calls).toEqual([["-webkit-touch-callout", "none"], ["-webkit-user-select", "none"]])
  })

  test("a region that declines leaves the touch to the browser", () => {
    open = false
    down(row)
    vi.advanceTimersByTime(460)
    expect(invoked).toHaveLength(0)
    expect(touch(row, "touchend").defaultPrevented).toBe(false)
  })

  test("a region inside another is asked once", () => {
    const outer = vi.fn()
    const stopOuter = new ContextMenuTrigger({ onInvoke: outer }).target.attach(document.body) as () => void
    down(row)
    vi.advanceTimersByTime(460)
    expect(invoked).toHaveLength(1)
    expect(outer).not.toHaveBeenCalled()
    stopOuter()
  })
})

test("Android opens on the platform's event alone", () => {
  device("Linux armv81", 5)
  down(row)
  vi.advanceTimersByTime(1000)
  expect(invoked).toHaveLength(0)
  row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 50 }))
  expect(invoked).toHaveLength(1)
})
