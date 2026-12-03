// @vitest-environment happy-dom
/**
 * Render budgets for the mounted sidebar over a real `SidebarModel`, store
 * client and scripted core. In Solid a component runs once, so after mount
 * an update must run no component (`countRender`) and change only the DOM it
 * names. A budget that fails is a data-flow bug, not a number to raise.
 */

import type { ChatRow, DialogRow, QueryDescriptor, Row, RowKey, SubId } from "@inline/core-protocol"
import { rowKeyOf } from "@inline/core-protocol"
import type { ChatID, DialogID } from "@inline/ids"
import { createScheduler, createStoreClient, manualTime, signal } from "@inline/reactive"
import { createRenderCounter, mount, update, type Mounted, type RenderCounter } from "@inline/reactive/solid/testing"
import { scriptedEndpoint } from "@inline/reactive/testing"
import { Workspace } from "@inline/view"
import { SidebarModel } from "@inline/view/features"
import { createSignal, flush } from "solid-js"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { SidebarActivity } from "./activity"
import type { SidebarDensity } from "./geometry"
import { SidebarHandle } from "./handle"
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

beforeEach(() => {
  clientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight")
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => VIEWPORT })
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
    // Lite: the avatar's color and the title, no preview line.
    const row = rowOf(42)!
    expect(row.textContent).toBe("Chat 42")
    expect(row.getAttribute("aria-label")).toBe("Chat 42")
    expect(counter.counts()).toEqual(handle.snapshot()!.slots > slots ? { "sidebar:row": handle.snapshot()!.slots - slots } : {})
    counter.reset()
    // Settles 120 ms after the last fast scroll, then fills in a few rows per frame.
    await new Promise((resolve) => setTimeout(resolve, 400))
    update(() => {})
    expect(handle.snapshot()!.lite).toBe(0)
    expect(rowOf(42)).toBe(row)
    expect(row.getAttribute("aria-label")).toBe("Chat 42, 1 unread")
    // Initials, title, badge.
    expect(row.textContent).toBe("C4Chat 421")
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
    expect(before?.textContent).toBe("C1Chat 1")
    counter.reset()
    setDensity("compact")
    flush()
    expect(counter.count("sidebar:list")).toBe(1)
    expect(counter.count("sidebar:row")).toBe(handle.snapshot()!.slots)
    expect(rowOf(1)).not.toBe(before)
    expect(before?.isConnected).toBe(false)
    expect(handle.attached).toBe(true)
  })

  it("lets go of the handle when unmounted", () => {
    expect(handle.attached).toBe(true)
    mounted.unmount()
    expect(handle.attached).toBe(false)
    mounted = mount(() => <span />)
  })
})
