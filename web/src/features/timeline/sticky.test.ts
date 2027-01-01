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

describe("a sender's avatar at the top of a run (minimal style)", () => {
  /** Rows of 100 with an avatar of 30 in each run's first row, 11 down, in a list of 400 scrolled by moving the boxes. */
  const setup = (runs: readonly number[], { hidden = false, unreadAt }: { hidden?: boolean; unreadAt?: number } = {}) => {
    let offset = 0
    const lift = (element: HTMLElement) => Number(/translateY\((-?[\d.]+)px\)/.exec(element.style.transform)?.[1] ?? 0)
    const box = (element: HTMLElement, top: () => number, height: number) => {
      element.getBoundingClientRect = () => ({ top: top() + lift(element), bottom: top() + lift(element) + height, height }) as DOMRect
    }
    const root = document.createElement("div")
    const scroller = document.createElement("div")
    const content = document.createElement("div")
    const header = document.createElement("div")
    content.setAttribute(CONTENT_ATTRIBUTE, "")
    box(scroller, () => 0, 400)
    scroller.append(content)
    root.append(scroller, header)
    const items = runs.flatMap((length, run) =>
      Array.from({ length }, (_, i) => ({ key: `${run}.${i}`, kind: "message", dayKey: "d1", firstInGroup: i === 0, lastInGroup: i === length - 1 })),
    )
    if (unreadAt !== undefined) items.splice(unreadAt, 0, { key: "unread", kind: "unread", dayKey: "d1", firstInGroup: false, lastInGroup: false })
    const pins = new Map<string, HTMLElement>()
    const rows = new Map<string, HTMLElement>()
    const putPin = (key: string, index: number) => {
      const pin = document.createElement("span")
      pin.setAttribute(PIN_ATTRIBUTE, "top")
      box(pin, () => index * 100 + 11 - offset, 30)
      pins.set(key, pin)
      rows.get(key)!.replaceChildren(pin)
      return pin
    }
    for (const [index, item] of items.entries()) {
      const row = document.createElement("div")
      row.dataset.timelineKey = item.key
      box(row, () => index * 100 - offset, 100)
      rows.set(item.key, row)
      if (item.firstInGroup) putPin(item.key, index)
      content.append(row)
    }
    const isHidden = signal(hidden)
    const surface = {
      controller: { hidden: isHidden, mode: signal("following") },
      keys: signal(items.map((item) => item.key)),
      item: (key: ItemKey) => signal(items.find((item) => item.key === key)),
      element: () => scroller,
      insets: () => ({ top: 0, bottom: 0 }),
      subscribe: () => () => {},
    } as unknown as TimelineSurface
    let frame: (() => void) | undefined
    const chrome = createStickyChrome(surface, { request: (fn) => ((frame = () => fn(0)), () => (frame = undefined)) })
    const stop = chrome.part(header)
    const draw = () => {
      const next = frame
      frame = undefined
      next?.()
    }
    draw()
    const scrollTo = (next: number) => {
      offset = next
      scroller.dispatchEvent(new Event("scroll"))
      draw()
    }
    /** The row's content made again. */
    const redrawn = (key: string) => {
      const pin = putPin(key, items.findIndex((item) => item.key === key))
      chrome.schedule()
      return pin
    }
    return { scrollTo, draw, stop, redrawn, reveal: () => isHidden.set(false), top: (key: string) => pins.get(key)!.getBoundingClientRect().top, row: (key: string) => rows.get(key)! }
  }

  it("is held under the list's top while its run is there, and leaves with the run's end", () => {
    const { scrollTo, top } = setup([4, 6])
    expect(top("0.0")).toBe(11)
    // A pixel lower than where it is held: it still rests.
    scrollTo(2)
    expect(top("0.0")).toBe(9)
    scrollTo(150)
    expect(top("0.0")).toBe(8)
    // The run ends at 30 from the top, and so does the avatar.
    scrollTo(370)
    expect(top("0.0")).toBe(0)
    expect(top("1.0")).toBe(41)
    scrollTo(450)
    expect(top("1.0")).toBe(8)
    expect(top("0.0")).toBe(11 - 450)
  })

  it("stands over the later rows of its run while held, for the pointer too", () => {
    const { scrollTo, stop, row } = setup([4, 6])
    scrollTo(150)
    expect(row("0.0").style.zIndex).toBe("1")
    scrollTo(450)
    expect(row("0.0").style.zIndex).toBe("")
    expect(row("1.0").style.zIndex).toBe("1")
    stop()
    expect(row("1.0").style.zIndex).toBe("")
    expect(row("1.0").querySelector<HTMLElement>("span")!.style.transform).toBe("")
  })

  it("still stands over the later rows when its row is drawn anew, with another avatar", () => {
    const { scrollTo, draw, row, redrawn } = setup([4, 6])
    scrollTo(150)
    const pin = redrawn("0.0")
    draw()
    expect(pin.getBoundingClientRect().top).toBe(8)
    expect(row("0.0").style.zIndex).toBe("1")
  })

  it("is held through an unread line inside its run", () => {
    const { scrollTo, top } = setup([4, 6], { unreadAt: 2 })
    scrollTo(250)
    expect(top("0.0")).toBe(8)
  })

  it("is in its place in the frame a hidden list shows", () => {
    const { scrollTo, reveal, top } = setup([4, 6], { hidden: true })
    scrollTo(150)
    reveal()
    expect(top("0.0")).toBe(8)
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
