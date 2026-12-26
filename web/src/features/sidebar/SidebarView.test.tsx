// @vitest-environment happy-dom
/**
 * Render budgets for the mounted sidebar over a real `SidebarModel`, store
 * client and scripted core. In Solid a component runs once, so after mount
 * an update must run no component (`countRender`) and change only the DOM it
 * names. A budget that fails is a data-flow bug, not a number to raise.
 */

import type { ChatRow, DialogRow, QueryDescriptor, Row, RowKey, SubId } from "@inline/core-protocol"
import { rowKeyOf } from "@inline/core-protocol"
import type { ChatID, DialogID, UserID } from "@inline/ids"
import { createScheduler, createStoreClient, manualTime, signal } from "@inline/reactive"
import { createRenderCounter, mount, update, type Mounted, type RenderCounter } from "@inline/reactive/solid/testing"
import { scriptedEndpoint } from "@inline/reactive/testing"
import { Workspace } from "@inline/view"
import { SidebarModel, type SidebarItem } from "@inline/view/features"
import { createSignal, flush } from "solid-js"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { SidebarActivity } from "./activity"
import type { SidebarDensity } from "./geometry"
import { SidebarHandle } from "./handle"
import { SidebarAvatar } from "./SidebarRow"
import { SidebarView } from "./SidebarView"

// StyleX is compiled by the app's build, not by Vitest: a stand-in whose classes name the styles applied.

const cid = (n: number) => String(n) as ChatID
const did = (n: number) => String(n) as DialogID
const keyOf = (n: number) => `dialog:${n}` as RowKey

const dialog = (n: number, extra: Partial<DialogRow> = {}): DialogRow => ({
  kind: "dialog",
  id: did(n),
  chatId: cid(n),
  pinned: false,
  archived: false,
  open: true,
  unreadCount: 0,
  unreadMark: false,
  ...extra,
})
const chat = (n: number, extra: Partial<ChatRow> = {}): ChatRow => ({ kind: "chat", id: cid(n), title: `Chat ${n}`, ...extra })

/** 60 threads; every third one has one unread. */
const seed = () => {
  const rows: Row[] = []
  const dialogs: DialogRow[] = []
  for (let n = 1; n <= 60; n++) {
    const d = dialog(n, n % 3 === 0 ? { unreadCount: 1 } : {})
    dialogs.push(d)
    rows.push(d, chat(n))
  }
  return { rows, dialogs }
}

type Typing = ReturnType<typeof signal<SidebarActivity | undefined>>

let time: ReturnType<typeof manualTime>
let endpoint: ReturnType<typeof scriptedEndpoint>
let workspace: Workspace
let model: SidebarModel
let handle: SidebarHandle
let typing: Map<ChatID, Typing>
let counter: RenderCounter
let mounted: Mounted
let dialogs: DialogRow[]

const deliver = (rows: Row[], order?: DialogRow[]) => {
  const live = new Map<SubId, QueryDescriptor>()
  for (const command of endpoint.posted) {
    if (command.kind === "subscribe") live.set(command.sub, command.query)
    if (command.kind === "unsubscribe") live.delete(command.sub)
  }
  let sub: SubId | undefined
  for (const [id, query] of live) if (query.kind === "sidebar" && query.mode === "inbox") sub = id
  if (order && sub === undefined) throw new Error("no subscription")
  update(() => {
    endpoint.patch({
      rows: rows.map((row) => ({ op: "upsert" as const, row })),
      lists: order && sub !== undefined ? [{ sub, op: "replace", keys: order.map(rowKeyOf) }] : [],
    })
    time.frame()
  })
}

/** happy-dom has no layout: give the scroller a 400 px viewport (10 standard rows). */
const VIEWPORT = 400
let clientHeight: PropertyDescriptor | undefined

const scrollTo = (top: number) => {
  const scroller = mounted.container.querySelector('[role="listbox"]')!.parentElement!
  scroller.scrollTop = top
  update(() => scroller.dispatchEvent(new Event("scroll")))
}

/**
 * The view's own DOM changes while `fn` runs: text, nodes and the attributes the view binds. The
 * controller's placement (`transform`, `id`, `aria-posinset`, `aria-setsize`, `tabindex`), which it
 * rewrites on every row when the current row changes, is not the view's.
 */
const viewChanges = (fn: () => void): number => {
  const observer = new MutationObserver(() => {})
  observer.observe(mounted.container, {
    subtree: true,
    childList: true,
    characterData: true,
    attributeFilter: ["class", "hidden", "aria-label", "aria-selected", "aria-busy", "style"],
  })
  fn()
  const records = observer.takeRecords()
  observer.disconnect()
  return records.filter((record) => !(record.attributeName === "style" && (record.target as Element).getAttribute("role") === "option"))
    .length
}

const rowOf = (n: number) => mounted.container.querySelector<HTMLElement>(`[data-sidebar-key="${keyOf(n)}"]`)
const options = () => [...mounted.container.querySelectorAll<HTMLElement>('[role="option"]')]

/** The sidebar before the core has answered. */
const start = () => {
  time = manualTime()
  const scheduler = createScheduler({ clock: time, frames: time.frames, idleSource: time.idleSource })
  endpoint = scriptedEndpoint()
  const client = createStoreClient({ endpoint, scheduler })
  workspace = new Workspace({ createId: () => "w" })
  model = new SidebarModel({ client, workspace })
  handle = new SidebarHandle()
  typing = new Map([2, 3].map((n) => [cid(n), signal<SidebarActivity | undefined>(undefined)]))
  counter = createRenderCounter()
  mounted = mount(() => (
    <SidebarView model={model} os="mac" handle={handle} typingFor={(item) => typing.get(item.chatId)} />
  ))
}

beforeEach(() => {
  clientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight")
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => VIEWPORT })
  start()
  const seeded = seed()
  dialogs = seeded.dialogs
  deliver(seeded.rows, seeded.dialogs)
})

afterEach(() => {
  mounted.unmount()
  counter.dispose()
  if (clientHeight) Object.defineProperty(HTMLElement.prototype, "clientHeight", clientHeight)
  else delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight
})

describe("SidebarView", () => {
  it("mounts the list once and a row per slot, each attached to its slot", () => {
    expect(counter.count("sidebar:list")).toBe(1)
    const slots = handle.snapshot()!.slots
    expect(slots).toBeGreaterThan(0)
    expect(counter.count("sidebar:row")).toBe(slots)
    expect(mounted.container.querySelector('[role="listbox"]')).not.toBeNull()
    expect(rowOf(1)?.getAttribute("aria-label")).toContain("Chat 1")
    expect(rowOf(3)?.textContent).toContain("1")
  })

  it("updating one chat changes that row's text and attributes and runs no component", () => {
    counter.reset()
    mounted.mutations()
    const before = rowOf(3)
    deliver([dialog(3, { unreadCount: 5 })])
    expect(counter.total()).toBe(0)
    expect(rowOf(3)).toBe(before)
    expect(rowOf(3)?.textContent).toContain("5")
    // The badge's text and the row's accessible name.
    expect(mounted.mutations()).toBe(2)
  })

  it("an equal write changes nothing", () => {
    counter.reset()
    mounted.mutations()
    deliver([{ ...dialogs[4]! }])
    expect(counter.total()).toBe(0)
    expect(mounted.mutations()).toBe(0)
  })

  it("a reorder runs no component and touches no row content: the controller moves the elements", () => {
    counter.reset()
    const one = rowOf(1)
    const two = rowOf(2)
    const textOne = one?.textContent
    deliver([], [dialogs[1]!, dialogs[0]!, ...dialogs.slice(2)])
    expect(counter.total()).toBe(0)
    expect(rowOf(1)).toBe(one)
    expect(rowOf(2)).toBe(two)
    expect(one?.textContent).toBe(textOne)
    expect(one?.getAttribute("aria-posinset")).toBe("2")
    expect(two?.getAttribute("aria-posinset")).toBe("1")
  })

  it("loads the chat the pointer rests on, not the ones it crosses, and nothing for a finger", () => {
    vi.useFakeTimers()
    try {
      const warm = vi.spyOn(model, "warm")
      const over = (n: number, pointerType = "mouse") =>
        rowOf(n)!.dispatchEvent(Object.assign(new MouseEvent("pointerover", { bubbles: true }), { pointerType }))
      over(1)
      vi.advanceTimersByTime(20)
      over(2)
      vi.advanceTimersByTime(30)
      // Moving within the row does not start over.
      over(2)
      vi.advanceTimersByTime(10)
      expect(warm.mock.calls).toEqual([[keyOf(2)]])
      over(3)
      mounted.container.querySelector('[role="listbox"]')!.dispatchEvent(new MouseEvent("pointerleave"))
      over(4, "touch")
      vi.advanceTimersByTime(1000)
      expect(warm).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it("opens a chat as the mouse goes down, once, and leaves presses with a modifier to the click", () => {
    const opened = () => workspace.focusedDestination.peek()
    const mouse = (type: string, n: number, init: MouseEventInit = {}) =>
      update(() => rowOf(n)!.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, detail: 1, ...init })))

    mouse("mousedown", 2)
    expect(opened()).toMatchObject({ kind: "chat", chatId: cid(2) })
    // The rest of the same click does nothing: the user may already be elsewhere.
    update(() => workspace.open({ kind: "chat", chatId: cid(7) }))
    mouse("click", 2)
    expect(opened()).toMatchObject({ chatId: cid(7) })

    // Control-press is the Mac's secondary click; a screen reader's click has no press.
    mouse("mousedown", 3, { ctrlKey: true })
    expect(opened()).toMatchObject({ chatId: cid(7) })
    mouse("click", 4, { detail: 0 })
    expect(opened()).toMatchObject({ chatId: cid(4) })
    // Cmd-click opens a new tab from the click, not the press.
    mouse("mousedown", 5, { metaKey: true })
    expect(opened()).toMatchObject({ chatId: cid(4) })
  })

  it("leaves the caret where it is for a press that asks for the row's menu", () => {
    const press = (init: MouseEventInit) => {
      const event = new MouseEvent("mousedown", { bubbles: true, cancelable: true, ...init })
      update(() => rowOf(2)!.dispatchEvent(event))
      return event.defaultPrevented
    }
    expect(press({ button: 2 })).toBe(true)
    expect(press({ button: 0, ctrlKey: true })).toBe(true)
    expect(workspace.focusedDestination.peek()).toEqual({ kind: "empty" })
  })

  it("closes an unpinned open chat from its button or with Delete, without opening it", () => {
    mounted.unmount()
    const closed: ChatID[] = []
    const actions = (item: SidebarItem) => [{ id: "close", label: "Close from Sidebar", run: () => void closed.push(item.chatId) }]
    mounted = mount(() => <SidebarView model={model} os="mac" handle={handle} actions={actions} />)
    update(() => time.frame())
    const button = (n: number) => rowOf(n)!.querySelector<HTMLElement>("[data-row-close]")
    const mouse = (target: HTMLElement, type: string) =>
      update(() => target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, detail: 1 })))

    mouse(button(2)!, "mousedown")
    expect(closed).toEqual([])
    mouse(button(2)!, "click")
    expect(closed).toEqual([cid(2)])
    // Let go beside the button: nothing closes, and the row does not open.
    mouse(button(3)!, "mousedown")
    mouse(rowOf(3)!, "click")
    expect(closed).toEqual([cid(2)])
    expect(workspace.focusedDestination.peek()).toEqual({ kind: "empty" })

    const press = (n: number) =>
      update(() => {
        rowOf(n)!.focus()
        rowOf(n)!.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true }))
      })
    press(4)
    expect(closed).toEqual([cid(2), cid(4)])
    // A pinned chat is kept on purpose: unpin it first (the Mac's rule).
    deliver([dialog(4, { pinned: true })])
    expect(button(4)).toBeNull()
    press(4)
    expect(closed).toEqual([cid(2), cid(4)])
  })

  it("selecting a chat updates the two rows involved and runs no component", () => {
    update(() => workspace.open({ kind: "chat", chatId: cid(2) }))
    expect(rowOf(2)?.getAttribute("aria-selected")).toBe("true")
    counter.reset()
    const changes = viewChanges(() => update(() => workspace.open({ kind: "chat", chatId: cid(5) })))
    expect(counter.total()).toBe(0)
    expect(rowOf(2)?.getAttribute("aria-selected")).toBe("false")
    expect(rowOf(5)?.getAttribute("aria-selected")).toBe("true")
    const selected = options().filter((row) => row.getAttribute("aria-selected") === "true")
    expect(selected).toEqual([rowOf(5)])
    // Each row: aria-selected and its class.
    expect(changes).toBe(4)
  })

  it("a list that arrives with a chat far down open is scrolled to it, with its rows in view", () => {
    mounted.unmount()
    counter.dispose()
    start()
    workspace.open({ kind: "chat", chatId: cid(50) })
    // A browser cuts a scroll to the room the list has at that moment, without a scroll event; happy-dom keeps any number.
    const listbox = mounted.container.querySelector<HTMLElement>('[role="listbox"]')!
    const scroller = listbox.parentElement!
    let top = 0
    Object.defineProperty(scroller, "scrollTop", {
      get: () => top,
      set: (value: number) => (top = Math.max(0, Math.min(value, (Number.parseFloat(listbox.style.height) || 0) - VIEWPORT))),
    })
    const seeded = seed()
    deliver(seeded.rows, seeded.dialogs)
    const at = Number(/translateY\((\d+)px\)/.exec(rowOf(50)!.style.transform)?.[1])
    expect(at).toBeGreaterThan(VIEWPORT)
    expect(top).toBeGreaterThan(at - VIEWPORT)
    expect(top).toBeLessThanOrEqual(at)
  })

  it("a new current row writes attributes on those two rows only", () => {
    update(() => workspace.open({ kind: "chat", chatId: cid(2) }))
    const observer = new MutationObserver(() => {})
    observer.observe(mounted.container, { subtree: true, attributes: true })
    update(() => workspace.open({ kind: "chat", chatId: cid(5) }))
    const touched = new Set(observer.takeRecords().map((record) => record.target))
    observer.disconnect()
    expect(touched).toEqual(new Set([rowOf(2), rowOf(5)]))
    expect(rowOf(2)?.tabIndex).toBe(-1)
    expect(rowOf(5)?.tabIndex).toBe(0)
  })

  it("scrolling slowly reuses the rows: a slot that shows another chat runs no component", () => {
    // Settle the slot count first: the window grows while the first row stays as the current row.
    for (const row of [4, 8, 12]) scrollTo(row * 40)
    const slots = handle.snapshot()!.slots
    counter.reset()
    const elements = options()
    for (const row of [16, 20, 24]) scrollTo(row * 40)
    expect(handle.snapshot()!.slots).toBe(slots)
    expect(handle.snapshot()!.lite).toBe(0)
    expect(counter.total()).toBe(0)
    expect(options()).toEqual(elements)
    expect(rowOf(34)?.textContent).toContain("Chat 34")
    expect(rowOf(34)?.hidden).toBe(false)
  })

  it("a fling draws entering rows lite, then fills them in where they are", async () => {
    const slots = handle.snapshot()!.slots
    counter.reset()
    scrollTo(40 * 40)
    const lite = handle.snapshot()!.lite
    expect(lite).toBeGreaterThan(0)
    // Lite: the picture and the title, no badge or preview line.
    const row = rowOf(42)!
    expect(row.querySelector("svg")).not.toBeNull()
    expect(row.textContent).toBe("Chat 42")
    expect(row.getAttribute("aria-label")).toBe("Chat 42")
    expect(counter.counts()).toEqual(handle.snapshot()!.slots > slots ? { "sidebar:row": handle.snapshot()!.slots - slots } : {})
    counter.reset()
    // Settles 120 ms after the last fast scroll, then fills in a few rows per frame.
    await vi.waitFor(() => {
      update(() => {})
      expect(handle.snapshot()!.lite).toBe(0)
    }, 5_000)
    expect(rowOf(42)).toBe(row)
    expect(row.getAttribute("aria-label")).toBe("Chat 42, 1 unread")
    // Title and badge.
    expect(row.textContent).toBe("Chat 421")
    expect(counter.total()).toBe(0)
  })

  it("compose activity changes one row's preview line, and the same activity again changes nothing", () => {
    counter.reset()
    mounted.mutations()
    update(() => typing.get(cid(2))!.set({ status: { kind: "typing", text: "Ada is typing" } }))
    expect(counter.total()).toBe(0)
    expect(rowOf(2)?.textContent).toContain("Ada is typing")
    expect(rowOf(3)?.textContent).not.toContain("typing")
    mounted.mutations()
    update(() => typing.get(cid(2))!.set({ status: { kind: "typing", text: "Ada is typing" } }))
    expect(mounted.mutations()).toBe(0)
    update(() => typing.get(cid(2))!.set(undefined))
    expect(rowOf(2)?.textContent).not.toContain("typing")
    expect(counter.total()).toBe(0)
  })

  it("an unrelated signal write changes nothing", () => {
    counter.reset()
    mounted.mutations()
    const unrelated = signal(0)
    update(() => unrelated.set(1))
    expect(counter.total()).toBe(0)
    expect(mounted.mutations()).toBe(0)
  })

  it("a new density builds a new list over the same model", () => {
    mounted.unmount()
    const [density, setDensity] = createSignal<SidebarDensity>("standard")
    mounted = mount(() => <SidebarView model={model} os="mac" handle={handle} density={density()} />)
    const before = rowOf(1)
    expect(before?.textContent).toBe("Chat 1")
    counter.reset()
    setDensity("compact")
    flush()
    expect(counter.count("sidebar:list")).toBe(1)
    expect(counter.count("sidebar:row")).toBe(handle.snapshot()!.slots)
    expect(rowOf(1)).not.toBe(before)
    expect(before?.isConnected).toBe(false)
    expect(handle.attached).toBe(true)
  })

  it("follows a density read from one of our signals, as the app passes it", () => {
    mounted.unmount()
    const density = signal<SidebarDensity>("compact")
    mounted = mount(() => <SidebarView model={model} os="mac" handle={handle} density={density.get()} />)
    const slots = handle.snapshot()!.slots
    update(() => density.set("standard"))
    // Taller rows: fewer fit.
    expect(handle.snapshot()!.slots).toBeLessThan(slots)
  })

  it("sets the pinned chats apart with a line, and \"New thread\" stands below it, not in the list", () => {
    mounted.unmount()
    const pressed = vi.fn()
    mounted = mount(() => <SidebarView model={model} os="mac" handle={handle} onNewThread={pressed} />)
    const line = () => mounted.container.querySelector<HTMLElement>(".separator")
    const newThread = () => [...mounted.container.querySelectorAll("button")].find((button) => button.textContent === "New thread")!
    const pins = () => options().filter((row) => row.querySelector(".pin")).length
    const place = (element: HTMLElement) => element.style.transform
    // Nothing pinned: on top, with no line.
    expect(line()).toBeNull()
    expect(place(newThread())).toBe("translateY(6px)")
    expect(place(rowOf(1)!)).toBe("translateY(46px)")
    expect(newThread().closest('[role="listbox"]')).toBeNull()
    newThread().click()
    expect(pressed).toHaveBeenCalledTimes(1)

    counter.reset()
    deliver([dialog(1, { pinned: true }), dialog(2, { pinned: true })])
    expect(counter.total()).toBe(0)
    expect(place(rowOf(2)!)).toBe("translateY(46px)")
    expect(place(line()!)).toBe("translateY(86px)")
    expect(place(newThread())).toBe("translateY(100px)")
    expect(place(rowOf(3)!)).toBe("translateY(140px)")
    // The line says it, so the rows need no pin.
    expect(pins()).toBe(0)
    expect(rowOf(1)?.getAttribute("aria-label")).toContain("pinned")

    // Among all chats no line sets them apart.
    update(() => model.setMode("all"))
    const all = endpoint.posted.findLast((command) => command.kind === "subscribe" && command.query.kind === "sidebar")
    update(() => {
      endpoint.patch({ lists: [{ sub: (all as { sub: SubId }).sub, op: "replace", keys: dialogs.map(rowKeyOf) }] })
      time.frame()
    })
    expect(line()).toBeNull()
    expect(place(newThread())).toBe("translateY(6px)")
    expect(place(rowOf(3)!)).toBe("translateY(126px)")
    expect(pins()).toBe(2)
  })

  it("keeps keyboard focus in the list when the focused chat closes", async () => {
    update(() => rowOf(4)!.focus())
    dialogs = dialogs.filter((row) => row.id !== did(4))
    update(() => {
      deliver([dialog(4, { open: false })], dialogs)
      // A browser drops focus from the emptied row's element as soon as it is hidden.
      ;(document.activeElement as HTMLElement).blur()
    })
    await Promise.resolve()
    expect(document.activeElement).toBe(rowOf(5))
  })

  it("leaves the focus where it went when the focused chat closes", async () => {
    const elsewhere = document.body.appendChild(document.createElement("input"))
    update(() => rowOf(4)!.focus())
    dialogs = dialogs.filter((row) => row.id !== did(4))
    update(() => {
      deliver([dialog(4, { open: false })], dialogs)
      elsewhere.focus()
    })
    await Promise.resolve()
    expect(document.activeElement).toBe(elsewhere)
    elsewhere.remove()
  })

  it("lets go of the handle when unmounted", () => {
    expect(handle.attached).toBe(true)
    mounted.unmount()
    expect(handle.attached).toBe(false)
    mounted = mount(() => <span />)
  })
})

it("a person's letter stands in for a photo that cannot be shown", () => {
  const view = mount(() => (
    <SidebarAvatar avatar={{ kind: "user", userId: "7" as UserID, seed: "Ada", photoUrl: "https://example.com/gone.png", photoTransparent: false }} title="Ada" compact={false} />
  ))
  expect(view.container.textContent).toBe("")
  update(() => view.container.querySelector("img")!.dispatchEvent(new Event("error")))
  expect(view.container.textContent).toBe("A")
  view.unmount()
})
