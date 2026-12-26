// @vitest-environment happy-dom
import type { MessageRowId } from "@inline/core-protocol"
import { signal } from "@inline/reactive"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { MessageKeys } from "./message-keys"

/** A list 300 px tall over rows of the given heights ("day" and "unread" rows hold no message). */
type RowSpec = { key: string; height?: number; html?: string }

const setup = (rows: readonly RowSpec[], options: { offset?: number; insetBottom?: number; atEnd?: boolean } = {}) => {
  document.body.innerHTML = `
    <div id="area"><div id="scroller" tabindex="0" data-timeline-scroller>
      <div data-timeline-content><div class="edge"></div></div>
    </div></div>
    <textarea id="composer"></textarea>`
  const scroller = document.querySelector<HTMLElement>("#scroller")!
  const content = scroller.querySelector<HTMLElement>("[data-timeline-content]")!
  let offset = options.offset ?? 0
  const heights = new Map<Element, number>()
  const rect = (top: number, height: number) => ({ top, bottom: top + height, height, x: 0, y: top, left: 0, right: 100, width: 100 }) as DOMRect
  const add = (spec: RowSpec, before: Element | null = null) => {
    const item = document.createElement("div")
    item.setAttribute("data-timeline-key", spec.key)
    const message = spec.key.startsWith("m:")
    item.innerHTML = message ? `<div data-message-row="${spec.key.slice(2)}">${spec.html ?? "hi"}</div>` : "Today"
    heights.set(item, spec.height ?? 50)
    const top = () => {
      let y = -offset
      for (let at = item.previousElementSibling; at; at = at.previousElementSibling) y += heights.get(at) ?? 0
      return y
    }
    for (const element of [item, ...item.querySelectorAll("*")]) {
      ;(element as HTMLElement).getBoundingClientRect = () => rect(top(), heights.get(item)!)
    }
    content.insertBefore(item, before)
    return item
  }
  for (const spec of rows) add(spec)
  scroller.getBoundingClientRect = () => rect(0, 300)

  const shown: string[] = []
  const calls: string[] = []
  const newerEdge = signal<"none" | "loading">(options.atEnd === false ? "loading" : "none")
  let selecting = false
  const keys = new MessageKeys({
    surface: {
      focus: () => (scroller.focus(), true),
      insets: () => ({ top: 0, bottom: options.insetBottom ?? 0 }),
      newerEdge: newerEdge as never,
      controller: { showRow: (key, travel) => void shown.push(`${key} ${travel}`), jumpToLatest: () => void calls.push("latest") },
    },
    labelFor: (rowId) => `message ${rowId}`,
    openMenu: (rowId: MessageRowId) => void calls.push(`menu ${rowId}`),
    toggleSelected: (rowId) => {
      if (selecting) calls.push(`select ${rowId}`)
      return selecting
    },
    focusComposer: () => document.querySelector<HTMLElement>("#composer")!.focus(),
  })
  const detach = keys.attach(scroller)
  const press = (key: string, more: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...more })
    ;(document.activeElement ?? document.body).dispatchEvent(event)
    return event.defaultPrevented
  }
  scroller.focus()
  return {
    scroller,
    content,
    shown,
    calls,
    press,
    detach,
    add,
    row: (id: string) => content.querySelector<HTMLElement>(`[data-message-row="${id}"]`)!,
    item: (key: string) => content.querySelector<HTMLElement>(`[data-timeline-key="${key}"]`)!,
    focused: () => document.activeElement?.getAttribute("data-message-row") ?? document.activeElement?.id ?? "",
    scrollTo: (next: number) => void (offset = next),
    select: (on: boolean) => void (selecting = on),
  }
}

const history: RowSpec[] = [{ key: "day:1" }, { key: "m:a" }, { key: "m:b" }, { key: "unread" }, { key: "m:c" }, { key: "m:d" }]
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

let t: ReturnType<typeof setup> | undefined
beforeEach(() => void (t = undefined))
afterEach(() => t?.detach())

describe("moving between messages", () => {
  it("begins with the last message on screen for Up, and the first for Down", () => {
    t = setup(history)
    expect(t.press("ArrowUp")).toBe(true)
    expect(t.focused()).toBe("d")
    t.scroller.focus()
    t.press("ArrowDown")
    expect(t.focused()).toBe("a")
  })

  it("goes from message to message, past day and unread rows, and brings each into view", () => {
    t = setup(history)
    for (const _ of [1, 2, 3, 4]) t.press("ArrowUp")
    expect(t.focused()).toBe("a")
    expect(t.shown).toEqual(["m:d up", "m:c up", "m:b up", "m:a up"])
    t.press("ArrowDown")
    t.press("ArrowDown")
    expect(t.focused()).toBe("c")
  })

  it("gives the message in focus its name and the list's only tab stop", () => {
    t = setup(history)
    t.press("ArrowUp")
    expect(t.row("d").getAttribute("aria-label")).toBe("message d")
    t.press("ArrowUp")
    expect(t.row("d").hasAttribute("aria-label")).toBe(false)
    expect(t.row("d").hasAttribute("tabindex")).toBe(false)
    expect(t.row("c").getAttribute("tabindex")).toBe("0")
  })

  it("lets the list scroll at the oldest message, which asks for more", () => {
    t = setup(history)
    t.row("a").setAttribute("tabindex", "0")
    t.row("a").focus()
    expect(t.press("ArrowUp")).toBe(false)
    expect(t.focused()).toBe("a")
  })

  it("goes to the composer after the newest message, and scrolls while newer ones are not loaded", () => {
    t = setup(history)
    t.press("ArrowUp")
    expect(t.press("ArrowDown")).toBe(true)
    expect(t.focused()).toBe("composer")
    t.detach()
    t = setup(history, { atEnd: false })
    t.press("ArrowUp")
    expect(t.press("ArrowDown")).toBe(false)
    expect(t.focused()).toBe("d")
  })

  it("scrolls through a message taller than the list before going on", () => {
    t = setup([{ key: "m:a" }, { key: "m:long", height: 900 }, { key: "m:b" }], { offset: 50 })
    t.press("ArrowDown")
    expect(t.focused()).toBe("long")
    // Its end is below the list: the browser scrolls.
    expect(t.press("ArrowDown")).toBe(false)
    t.scrollTo(650)
    expect(t.press("ArrowDown")).toBe(true)
    expect(t.focused()).toBe("b")
  })

  it("counts what covers the list as off screen", () => {
    t = setup(history, { insetBottom: 60 })
    t.press("ArrowUp")
    // d (250 to 300) is behind the overlay, which begins at 240.
    expect(t.focused()).toBe("c")
  })

  it("begins again from what is on screen when the message was scrolled away", () => {
    t = setup(history)
    t.press("ArrowDown")
    expect(t.focused()).toBe("a")
    t.scrollTo(150)
    t.press("ArrowDown")
    expect(t.focused()).toBe("c")
  })
})

describe("keys that are someone else's", () => {
  it("leaves shortcuts, fields and controls that use arrows alone", () => {
    t = setup([{ key: "m:a", html: '<input id="field"><div id="seek" role="slider" tabindex="0"></div><button id="chip">2</button>' }, { key: "m:b" }])
    expect(t.press("ArrowUp", { altKey: true })).toBe(false)
    for (const id of ["field", "seek"]) {
      document.querySelector<HTMLElement>(`#${id}`)!.focus()
      expect(t.press("ArrowDown")).toBe(false)
    }
    // From a button in a message the keys go on from that message.
    document.querySelector<HTMLElement>("#chip")!.focus()
    t.press("ArrowDown")
    expect(t.focused()).toBe("b")
  })

  it("opens the menu with Enter on a message, and leaves Enter on a control in it to the control", () => {
    t = setup([{ key: "m:a", html: '<button id="chip">2</button>' }])
    t.press("ArrowUp")
    expect(t.press("Enter")).toBe(true)
    expect(t.calls).toEqual(["menu a"])
    document.querySelector<HTMLElement>("#chip")!.focus()
    expect(t.press("Enter")).toBe(false)
    expect(t.calls).toEqual(["menu a"])
  })

  it("picks messages with Enter while selecting", () => {
    t = setup(history)
    t.select(true)
    t.press("ArrowUp")
    t.press("Enter")
    expect(t.calls).toEqual(["select d"])
  })
})

describe("losing the message in focus", () => {
  it("passes focus to the message after a deleted one, else the one before", async () => {
    t = setup(history)
    t.press("ArrowUp")
    t.press("ArrowUp")
    expect(t.focused()).toBe("c")
    t.item("m:c").remove()
    ;(document.activeElement as HTMLElement | null)?.blur?.()
    await settle()
    expect(t.focused()).toBe("d")
    t.item("m:d").remove()
    ;(document.activeElement as HTMLElement | null)?.blur?.()
    await settle()
    expect(t.focused()).toBe("b")
  })

  it("passes focus to the list when it let the message go, without scrolling back", async () => {
    t = setup(history)
    t.press("ArrowDown")
    expect(t.focused()).toBe("a")
    t.scrollTo(1000)
    t.item("m:a").remove()
    ;(document.activeElement as HTMLElement | null)?.blur?.()
    await settle()
    expect(t.focused()).toBe("scroller")
    expect(t.shown).toEqual(["m:a down"])
  })

  it("leaves focus where the user has put it", async () => {
    t = setup(history)
    t.press("ArrowUp")
    document.querySelector<HTMLElement>("#composer")!.focus()
    t.item("m:d").remove()
    await settle()
    expect(t.focused()).toBe("composer")
  })

  it("goes to the newest message on End when the list does not hold it, and leaves End to the browser when it does", () => {
    t = setup(history, { atEnd: false })
    expect(t.press("End")).toBe(true)
    expect(t.press("End", { metaKey: true })).toBe(false)
    expect(t.calls).toEqual(["latest"])
    t.detach()
    t = setup(history)
    expect(t.press("End")).toBe(false)
    expect(t.calls).toEqual([])
  })

  it("gives the tab stop up on a press, so a click never focuses a message", () => {
    t = setup(history)
    t.press("ArrowUp")
    t.row("d").dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 2 }))
    expect(t.row("d").hasAttribute("tabindex")).toBe(true)
    expect(t.focused()).toBe("d")
    t.row("b").dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }))
    expect(t.row("d").hasAttribute("tabindex")).toBe(false)
    expect(document.activeElement).toBe(t.scroller)
  })
})

describe("Tab", () => {
  const rows: RowSpec[] = [
    { key: "m:a", html: `<a href="#1">one</a>` },
    { key: "m:b", html: `<button id="first">1</button><button id="last">2</button>` },
    { key: "m:c", html: `<a href="#2">two</a>` },
  ]
  /** Which messages the browser would skip while it looks for the next stop. */
  const skipped = () => [...t!.content.querySelectorAll<HTMLElement>("[data-timeline-key]")].map((item) => item.inert)
  const start = () => {
    t = setup(rows)
    for (const control of t.content.querySelectorAll("a, button")) control.getClientRects = () => [{}] as unknown as DOMRectList
    return t
  }

  it("goes past every message from the list, and comes back to the list from the composer", async () => {
    const { press } = start()
    expect(press("Tab")).toBe(false)
    expect(skipped()).toEqual([true, true, true])
    await settle()
    expect(skipped()).toEqual([false, false, false])
    document.querySelector<HTMLElement>("#composer")!.focus()
    press("Tab", { shiftKey: true })
    expect(skipped()).toEqual([true, true, true])
    await settle()
  })

  it("goes through what the message the keys are on holds, then leaves the list", async () => {
    const { press, focused } = start()
    press("ArrowUp")
    press("ArrowUp")
    expect(focused()).toBe("b")
    expect(press("Tab")).toBe(false)
    document.querySelector<HTMLElement>("#first")!.focus()
    expect(press("Tab")).toBe(false)
    expect(skipped()).toEqual([false, false, false])
    document.querySelector<HTMLElement>("#last")!.focus()
    expect(press("Tab")).toBe(false)
    expect(focused()).toBe("scroller")
    expect(skipped()).toEqual([true, true, true])
    await settle()
    // Back in the list, the message is the next stop; Shift+Tab leaves it for the list.
    expect(press("Tab")).toBe(true)
    expect(focused()).toBe("b")
    expect(press("Tab", { shiftKey: true })).toBe(true)
    expect(focused()).toBe("scroller")
  })
})
