// @vitest-environment happy-dom
import { signal } from "@inline/reactive"
import type { HostEvent, HostListener, ItemKey } from "@inline/timeline"
import { describe, expect, it } from "vitest"
import { REST_MS } from "./reader-motion"
import { createStickyChrome, HEADER_GAP, HEADER_HEIGHT, headerStays, headerTop, ownTitleHides, pinLift } from "./sticky"
import { DAY_PILL_ATTRIBUTE, PIN_ATTRIBUTE } from "./sticky-attributes"
import { CONTENT_ATTRIBUTE, type TimelineSurface } from "./surface"

describe("the sticky avatar", () => {
  it("rests in its row while its place is in sight", () => {
    expect(pinLift({ restBottom: 500, height: 36, edge: 600, spanTop: 100 })).toBe(0)
  })

  it("is lifted to keep its bottom on the edge while its place is below it", () => {
    expect(pinLift({ restBottom: 800, height: 36, edge: 600, spanTop: 100 })).toBe(200)
  })

  it("never rises above the top of its group", () => {
    // The group's top is 420; the pin is 36 tall, so it can rise until its top is there.
    expect(pinLift({ restBottom: 800, height: 36, edge: 400, spanTop: 420 })).toBe(800 - 36 - 420)
  })

  it("is not lifted when its group starts below the pin's top (a one-row group)", () => {
    expect(pinLift({ restBottom: 800, height: 36, edge: 600, spanTop: 780 })).toBe(0)
  })

  it("rises freely when its group started above the rendered rows", () => {
    expect(pinLift({ restBottom: 5000, height: 36, edge: 600, spanTop: Number.NEGATIVE_INFINITY })).toBe(4400)
  })
})

describe("a sender's avatar over a list", () => {
  it("stands on the edge while its place is below it, whatever is under its bubble", () => {
    const box = (element: HTMLElement, top: number, height: number) => {
      element.getBoundingClientRect = () => {
        const lift = Number(/translateY\((-?[\d.]+)px\)/.exec(element.style.transform)?.[1] ?? 0)
        return { top: top + lift, bottom: top + lift + height, height } as DOMRect
      }
    }
    const root = document.createElement("div")
    const scroller = document.createElement("div")
    const content = document.createElement("div")
    const header = document.createElement("div")
    content.setAttribute(CONTENT_ATTRIBUTE, "")
    scroller.append(content)
    root.append(scroller, header)
    // Two messages of one sender. The second has a bubble of 100 and, under it, 60 of buttons.
    const pin = document.createElement("span")
    pin.setAttribute(PIN_ATTRIBUTE, "")
    box(pin, 270, 30)
    const keys = ["m0", "m1"]
    for (const [index, key] of keys.entries()) {
      const row = document.createElement("div")
      row.dataset.timelineKey = key
      box(row, index * 200, index === 0 ? 200 : 160)
      if (index === 1) row.append(pin)
      content.append(row)
    }
    const surface = {
      controller: { hidden: signal(false), mode: signal("following") },
      keys: signal(keys),
      item: (key: ItemKey) => signal({ key, kind: "message", dayKey: "d1", firstInGroup: key === "m0", lastInGroup: key === "m1" }),
      element: () => scroller,
      insets: () => ({ top: 0, bottom: 0 }),
      subscribe: () => () => {},
    } as unknown as TimelineSurface
    let frame: (() => void) | undefined
    const chrome = createStickyChrome(surface, { request: (fn) => ((frame = () => fn(0)), () => (frame = undefined)) })
    const stop = chrome.part(header)
    /** Where the pin's bottom is with the visible part ending at `edge`. */
    const bottomAt = (edge: number) => {
      box(scroller, 0, edge)
      scroller.dispatchEvent(new Event("scroll"))
      frame?.()
      return pin.getBoundingClientRect().bottom
    }
    // Its place is 300: in sight at 340 with only its buttons cut off, and past the edge at 250.
    expect(bottomAt(340)).toBe(300)
    expect(bottomAt(250)).toBe(249)
    expect(bottomAt(20)).toBe(30)
    stop()
  })
})

describe("the floating day header", () => {
  const usableTop = 50

  it("floats at its place when its day's row is above the rows on screen", () => {
    expect(headerTop({ usableTop })).toBe(usableTop + HEADER_GAP)
    expect(headerTop({ usableTop, ownTop: usableTop - 300 })).toBe(usableTop + HEADER_GAP)
  })

  it("hides while its day's own row is in sight, and takes the pill over when the row reaches its place", () => {
    expect(headerTop({ usableTop, ownTop: usableTop + 1 })).toBeNull()
    expect(headerTop({ usableTop, ownTop: usableTop })).toBe(usableTop + HEADER_GAP)
  })

  it("is pushed up by the next day's row as it arrives", () => {
    // The next row's pill is still below the header: no push.
    expect(headerTop({ usableTop, nextTop: usableTop + 200 })).toBe(usableTop + HEADER_GAP)
    // The next row's pill meets the header's bottom: the header moves up with it.
    const nextTop = usableTop + 10
    expect(headerTop({ usableTop, nextTop })).toBe(nextTop + HEADER_GAP - HEADER_HEIGHT)
  })
})

describe("the floating day header at rest", () => {
  const usableTop = 50

  it("stays only where its day's own title is less than half past its place", () => {
    const top = usableTop + HEADER_GAP
    expect(headerStays({ top, ownTop: usableTop - HEADER_HEIGHT / 2 + 1 })).toBe(true)
    expect(headerStays({ top, ownTop: usableTop - HEADER_HEIGHT / 2 })).toBe(false)
    expect(headerStays({ top })).toBe(false)
  })

  it("leaves a title in its own row until half of it is past the header's place", () => {
    const halfPast = usableTop - HEADER_HEIGHT / 2
    expect(ownTitleHides({ usableTop, ownTop: usableTop + 1, raised: true })).toBe(false)
    expect(ownTitleHides({ usableTop, ownTop: usableTop - 1, raised: true })).toBe(true)
    expect(ownTitleHides({ usableTop, ownTop: halfPast + 1, raised: false })).toBe(false)
    expect(ownTitleHides({ usableTop, ownTop: halfPast, raised: false })).toBe(true)
  })
})

describe("the floating day header over a list", () => {
  /** A day row (34 px) and ten messages (100 px each) in a 400 px list, scrolled by moving the boxes. */
  const setup = () => {
    const box = (element: HTMLElement, top: () => number, height: number) => {
      element.getBoundingClientRect = () => ({ top: top(), bottom: top() + height, height }) as DOMRect
    }
    let offset = 0
    const root = document.createElement("div")
    const scroller = document.createElement("div")
    const content = document.createElement("div")
    const header = document.createElement("div")
    content.setAttribute(CONTENT_ATTRIBUTE, "")
    box(scroller, () => 0, 400)
    scroller.append(content)
    root.append(scroller, header)
    const items = [
      { key: "day", kind: "day", dayKey: "d1" },
      ...Array.from({ length: 10 }, (_, i) => ({ key: `m${i}`, kind: "message", dayKey: "d1", firstInGroup: true, lastInGroup: true })),
    ]
    const pill = document.createElement("span")
    pill.setAttribute(DAY_PILL_ATTRIBUTE, "")
    for (const [index, item] of items.entries()) {
      const row = document.createElement("div")
      row.dataset.timelineKey = item.key
      box(row, () => (index === 0 ? 0 : 34 + (index - 1) * 100) - offset, index === 0 ? 34 : 100)
      if (index === 0) row.append(pill)
      content.append(row)
    }

    const listeners = new Set<HostListener>()
    const surface = {
      controller: { hidden: signal(false), mode: signal("following") },
      keys: signal(items.map((item) => item.key)),
      item: (key: ItemKey) => signal(items.find((item) => item.key === key)),
      element: () => scroller,
      insets: () => ({ top: 0, bottom: 0 }),
      subscribe: (listener: HostListener) => {
        listeners.add(listener)
        return () => void listeners.delete(listener)
      },
    } as unknown as TimelineSurface

    let frame: (() => void) | undefined
    let timer: { at: number; fn: () => void } | undefined
    let now = 1_000
    const chrome = createStickyChrome(
      surface,
      { request: (fn) => ((frame = () => fn(now)), () => (frame = undefined)) },
      { now: () => now, setTimeout: (fn, ms) => ((timer = { at: now + ms, fn }), () => (timer = undefined)) },
    )
    const draw = () => {
      const next = frame
      frame = undefined
      next?.()
    }
    const stop = chrome.part(header)
    draw()
    const emit = (event: HostEvent) => {
      for (const listener of listeners) listener(event)
    }
    const scrollTo = (next: number, byReader: boolean) => {
      if (byReader) emit({ kind: "input", source: "wheel", direction: "down" })
      offset = next
      scroller.dispatchEvent(new Event("scroll"))
      emit({ kind: "scroll" })
      draw()
      emit({ kind: "scrollEnd" })
    }
    const wait = (ms: number) => {
      now += ms
      if (timer && timer.at <= now) {
        const due = timer
        timer = undefined
        due.fn()
      }
      draw()
    }
    return { chrome, header, pill, scrollTo, wait, stop, listeners }
  }

  it("shows while the reader scrolls and fades once the list rests", () => {
    const { chrome, header, pill, scrollTo, wait } = setup()
    expect(chrome.raised.peek()).toBe(false)
    scrollTo(300, true)
    expect(chrome.raised.peek()).toBe(true)
    expect(header.style.visibility).toBe("")
    expect(pill.style.visibility).toBe("hidden")
    wait(REST_MS)
    expect(chrome.raised.peek()).toBe(false)
  })

  it("stays away while the list moves itself", () => {
    const { chrome, scrollTo } = setup()
    scrollTo(300, false)
    scrollTo(350, false)
    expect(chrome.raised.peek()).toBe(false)
  })

  it("stands in for a title it only just took over, until the list moves on", () => {
    const { chrome, pill, scrollTo, wait } = setup()
    scrollTo(5, true)
    wait(REST_MS)
    expect(chrome.raised.peek()).toBe(true)
    expect(pill.style.visibility).toBe("hidden")
    scrollTo(300, false)
    expect(chrome.raised.peek()).toBe(false)
  })

  it("gives the row its title back when the reader returns to it, and lets go when it leaves", () => {
    const { pill, scrollTo, stop, listeners } = setup()
    scrollTo(300, true)
    scrollTo(0, true)
    // At its own place the header carries the title; below it the row does.
    scrollTo(-1, true)
    expect(pill.style.visibility).toBe("")
    scrollTo(300, true)
    stop()
    expect(pill.style.visibility).toBe("")
    expect(listeners.size).toBe(0)
  })
})
