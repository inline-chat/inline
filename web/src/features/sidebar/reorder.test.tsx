// @vitest-environment happy-dom
/** Dragging a row: the real view, controller, model and store over a scripted core; only layout and time are made up. */

import type { ChatRow, DialogRow, QueryDescriptor, RowKey, SubId } from "@inline/core-protocol"
import { rowKeyOf } from "@inline/core-protocol"
import type { ChatID, DialogID } from "@inline/ids"
import { createScheduler, createStoreClient, manualTime } from "@inline/reactive"
import { mount, update, type Mounted } from "@inline/reactive/solid/testing"
import { scriptedEndpoint } from "@inline/reactive/testing"
import { Workspace } from "@inline/view"
import { SidebarModel, type SidebarItem, type SidebarPlace } from "@inline/view/features"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { LINE_HEIGHT, listGap, rowTop } from "./geometry"
import { placeAt, slotAt, withKeyAt } from "./reorder"
import { sidebarReorder } from "./sidebar-controller"
import { SidebarView } from "./SidebarView"

const cid = (n: number) => String(n) as ChatID
const keyOf = (n: number) => `dialog:${n}` as RowKey
const dialog = (n: number, extra: Partial<DialogRow> = {}): DialogRow => ({
  kind: "dialog",
  id: String(n) as DialogID,
  chatId: cid(n),
  pinned: false,
  archived: false,
  open: true,
  unreadCount: 0,
  unreadMark: false,
  ...extra,
})
const chat = (n: number): ChatRow => ({ kind: "chat", id: cid(n), title: `Chat ${n}`, dialogId: String(n) as DialogID })

describe("where a row let go goes", () => {
  const items = (...all: (Partial<SidebarItem> | undefined)[]) => {
    const keys = all.map((_, index) => keyOf(index + 1))
    const item = (key: RowKey) => {
      const index = keys.indexOf(key)
      return all[index] && ({ key, chatId: cid(index + 1), pinned: false, ...all[index] } as SidebarItem)
    }
    return { keys, item }
  }
  const pin = { pinned: true }
  const open = (index: number) => ({ index, pinned: false })
  const pinned = (index: number) => ({ index, pinned: true })

  it("is between the chats beside it, and an end leaves one out", () => {
    const { keys, item } = items({}, {}, {})
    expect(placeAt(keys, open(1), item)).toEqual({ pinned: false, after: cid(1), before: cid(3) })
    expect(placeAt(keys, open(0), item)).toEqual({ pinned: false, before: cid(2) })
    expect(placeAt(keys, open(2), item)).toEqual({ pinned: false, after: cid(2) })
  })

  it("is beside the chats on its side of the line alone", () => {
    const { keys, item } = items(pin, {}, {})
    expect(placeAt(keys, pinned(1), item)).toEqual({ pinned: true, after: cid(1) })
    expect(placeAt(keys, open(1), item)).toEqual({ pinned: false, before: cid(3) })
    expect(placeAt(items({}, {}).keys, pinned(0), items({}, {}).item)).toEqual({ pinned: true })
  })

  it("is not beside a chat that is only being looked at", () => {
    const { keys, item } = items(pin, { temporary: true }, {}, {})
    expect(placeAt(keys, open(2), item)).toEqual({ pinned: false, before: cid(4) })
  })

  it("is nowhere beside a chat that is not known", () => {
    const { keys, item } = items({}, undefined, {}, {})
    expect(placeAt(keys, open(0), item)).toBeUndefined()
    expect(placeAt(keys, open(2), item)).toBeUndefined()
    expect(placeAt(keys, open(3), item)).toEqual({ pinned: false, after: cid(3) })
  })

  it("is the nearest one to the row: above the line until half the room between the two sides is crossed", () => {
    const gap = (pinned: number) => listGap({ mode: "inbox", pinned, rowHeight: 40, newThread: true })
    const slot = (top: number, pinned: number, held = false) => slotAt(top, { count: 5, pinned, held }, 40, gap(pinned))
    expect(slot(rowTop(0, 40), 2)).toEqual({ index: 0, pinned: true })
    expect(slot(rowTop(1, 40) + 19, 2)).toEqual({ index: 1, pinned: true })
    // The last place above the line, and the first below it.
    expect(slot(rowTop(2, 40), 2)).toEqual({ index: 2, pinned: true })
    expect(slot(rowTop(2, 40) + 26, 2)).toEqual({ index: 2, pinned: true })
    expect(slot(rowTop(2, 40) + 28, 2)).toEqual({ index: 2, pinned: false })
    expect(slot(rowTop(2, 40, gap(2)), 2)).toEqual({ index: 2, pinned: false })
    expect(slot(rowTop(5, 40, gap(2)), 2)).toEqual({ index: 5, pinned: false })
    // Nothing pinned: above "New thread" is.
    expect(slot(rowTop(0, 40), 0)).toEqual({ index: 0, pinned: true })
    expect(slot(rowTop(0, 40, gap(0)), 0)).toEqual({ index: 0, pinned: false })
    // The chat being looked at stays first.
    expect(slot(rowTop(2, 40, gap(2)), 2, true)).toEqual({ index: 3, pinned: false })
    // Without a gap there is no line to cross.
    expect(slotAt(rowTop(0, 40), { count: 5, pinned: 0, held: false }, 40, { at: 0, line: 0, size: 0 })).toEqual({ index: 0, pinned: false })
  })

  it("is one more order of the same keys", () => {
    const keys = [1, 2, 3].map(keyOf)
    expect(withKeyAt(keys, keyOf(3), 0)).toEqual([3, 1, 2].map(keyOf))
    expect(withKeyAt(keys, keyOf(1), 2)).toEqual([2, 3, 1].map(keyOf))
    expect(withKeyAt(keys, keyOf(9), 0)).toBe(keys)
  })
})

describe("dragging a row", () => {
  const LIST_TOP = 100
  let mounted: Mounted
  let model: SidebarModel
  let deliver: (order: DialogRow[]) => void
  let moves: { chat: ChatID; place: SidebarPlace }[]
  let answer: boolean
  let clientHeight: PropertyDescriptor | undefined

  const row = (n: number) => mounted.container.querySelector<HTMLElement>(`[data-sidebar-key="${keyOf(n)}"]`)!
  const listbox = () => mounted.container.querySelector<HTMLElement>('[role="listbox"]')!
  const y = (n: number) => Number(/translateY\((-?[\d.]+)px\)/.exec(row(n).style.transform)![1])
  /** The chats from top to bottom, by where their rows stand. */
  const shown = () => [1, 2, 3, 4, 5].filter((n) => row(n)).sort((a, b) => y(a) - y(b))
  const frame = () => update(() => vi.advanceTimersByTime(16))
  const pointer = (type: string, target: EventTarget, clientY: number, init: PointerEventInit = {}) =>
    update(() => target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, pointerType: "mouse", button: 0, buttons: 1, clientX: 60, clientY, ...init })))

  /** Press `n`'s row 10 px below its top; the result moves the pointer by whole rows from there. */
  const press = async (n: number, init: PointerEventInit = {}) => {
    const top = LIST_TOP + y(n)
    row(n).getBoundingClientRect = () => new DOMRect(8, top, 224, 39)
    pointer("pointerdown", row(n), top + 10, init)
    await sidebarReorder.load()
    await Promise.resolve()
    return (rows: number, more: PointerEventInit = {}) => {
      pointer("pointermove", window, top + 10 + rows * 40, { ...init, ...more })
      frame()
    }
  }
  const release = async () => {
    pointer("pointerup", window, 0, { buttons: 0 })
    await vi.advanceTimersByTimeAsync(0)
    update(() => {})
  }
  const later = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms)
    update(() => {})
  }
  const lifted = () => [1, 2, 3, 4, 5].filter((n) => row(n)?.style.zIndex)
  /** Where row `index` stands: the first chat is pinned, so the line is under it. */
  const top = (index: number) => rowTop(index, 40, { at: 1, line: LINE_HEIGHT, size: LINE_HEIGHT })

  const one = dialog(1, { pinned: true })
  const [two, three, four, five] = [2, 3, 4, 5].map((n) => dialog(n)) as [DialogRow, DialogRow, DialogRow, DialogRow]

  beforeEach(async () => {
    await sidebarReorder.load()
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame", "performance"] })
    clientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight")
    Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 400 })
    const time = manualTime()
    const endpoint = scriptedEndpoint()
    const client = createStoreClient({ endpoint, scheduler: createScheduler({ clock: time, frames: time.frames, idleSource: time.idleSource }) })
    model = new SidebarModel({ client, workspace: new Workspace({ createId: () => "w" }) })
    moves = []
    answer = true
    mounted = mount(() => (
      <SidebarView
        model={model}
        os="mac"
        onMove={async (item, place) => {
          moves.push({ chat: item.chatId, place })
          return answer
        }}
      />
    ))
    listbox().parentElement!.getBoundingClientRect = () => new DOMRect(0, LIST_TOP, 240, 400)
    deliver = (order) => {
      const live = new Map<SubId, QueryDescriptor>()
      for (const command of endpoint.posted) if (command.kind === "subscribe") live.set(command.sub, command.query)
      // The list on screen: the last one asked for.
      const sub = [...live].findLast(([, query]) => query.kind === "sidebar")![0]
      update(() => {
        endpoint.patch({
          rows: order.flatMap((entry) => [entry, chat(Number(entry.chatId))]).map((entry) => ({ op: "upsert" as const, row: entry })),
          lists: [{ sub, op: "replace", keys: order.map(rowKeyOf) }],
        })
        time.frame()
      })
    }
    deliver([one, two, three, four, five])
  })

  afterEach(() => {
    mounted.unmount()
    vi.useRealTimers()
    if (clientHeight) Object.defineProperty(HTMLElement.prototype, "clientHeight", clientHeight)
    else delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight
  })

  it("follows the pointer while the others make room, and lands where it is let go", async () => {
    const move = await press(4)
    move(-0.7)
    expect(y(4)).toBe(top(3) - 28)
    expect(lifted()).toEqual([4])
    expect(shown()).toEqual([1, 2, 4, 3, 5])
    expect(y(3)).toBe(top(3))
    expect(row(3).style.transition).not.toBe("")
    // The dragged one is where the pointer is, not on its way there.
    expect(row(4).style.transition).toBe("")
    expect(moves).toEqual([])
    move(-2)
    await release()
    expect(moves).toEqual([{ chat: cid(4), place: { pinned: false, before: cid(2) } }])
    // Before the core says so too.
    expect(shown()).toEqual([1, 4, 2, 3, 5])
    expect(y(4)).toBe(top(1))
    await later(200)
    expect(lifted()).toEqual([])
    deliver([one, four, two, three, five])
    await later(20)
    expect(shown()).toEqual([1, 4, 2, 3, 5])
    // From now on the core's order is what shows.
    deliver([one, two, three, four, five])
    expect(shown()).toEqual([1, 2, 3, 4, 5])
    expect(row(4).style.transition).toBe("")
  })

  it("stays under the pointer when the press closes the chat above it that was only being looked at", async () => {
    deliver([one, two, three, four, { ...five, open: false }])
    deliver([one, two, three, four])
    update(() => model.open(keyOf(5)))
    expect(shown()).toEqual([1, 5, 2, 3, 4])
    // Where it stands at the time, as in a browser.
    row(2).getBoundingClientRect = () => new DOMRect(8, LIST_TOP + y(2), 224, 39)
    const pressed = LIST_TOP + y(2) + 10
    pointer("pointerdown", row(2), pressed)
    update(() => row(2).dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 })))
    expect([1, 2, 3, 4].map(y)).toEqual([0, 1, 2, 3].map(top))
    await Promise.resolve()
    pointer("pointermove", window, pressed + 20)
    frame()
    expect(LIST_TOP + y(2)).toBe(pressed + 20 - 10)
    await release()
  })

  it("follows the last press when two come before the code for it is here", async () => {
    vi.spyOn(sidebarReorder, "load").mockImplementation(() => arrived)
    let arrive: (code: Awaited<ReturnType<typeof sidebarReorder.load>>) => void = () => {}
    const arrived = new Promise<Awaited<ReturnType<typeof sidebarReorder.load>>>((resolve) => (arrive = resolve))
    for (const n of [2, 4]) {
      row(n).getBoundingClientRect = () => new DOMRect(8, LIST_TOP + top(n - 1), 224, 39)
      pointer("pointerdown", row(n), LIST_TOP + top(n - 1) + 10)
    }
    arrive(await import("./reorder"))
    await arrived
    pointer("pointermove", window, LIST_TOP + top(3) + 10 - 20)
    frame()
    expect(lifted()).toEqual([4])
    vi.restoreAllMocks()
    await release()
  })

  it("pins a chat put above the line, though the order stays the same, and unpins one put below it", async () => {
    const line = () => Number(/translateY\((-?[\d.]+)px\)/.exec(mounted.container.querySelector<HTMLElement>(".separator")!.style.transform)![1])
    expect(line()).toBe(rowTop(1, 40))
    const move = await press(2)
    move(-0.3)
    // The line makes room below the chat it now stands under.
    expect(line()).toBe(rowTop(2, 40))
    expect(shown()).toEqual([1, 2, 3, 4, 5])
    expect(y(3)).toBe(rowTop(2, 40) + LINE_HEIGHT)
    await release()
    expect(moves).toEqual([{ chat: cid(2), place: { pinned: true, after: cid(1) } }])
    expect(y(2)).toBe(rowTop(1, 40))
    await later(200)
    expect(line()).toBe(rowTop(2, 40))
    deliver([one, { ...two, pinned: true }, three, four, five])
    await later(20)
    expect(line()).toBe(rowTop(2, 40))
    // From now on the core's word is what shows.
    deliver([one, two, three, four, five])
    expect(line()).toBe(rowTop(1, 40))
    expect(y(2)).toBe(top(1))

    const back = await press(1)
    back(0.3)
    await release()
    expect(moves[1]).toEqual({ chat: cid(1), place: { pinned: false, before: cid(2) } })
    expect(mounted.container.querySelector(".separator")).toBeNull()
    expect(y(1)).toBe(rowTop(0, 40))
  })

  it("keeps its place beside its neighbor when the list changes before the core has the move", async () => {
    const move = await press(5)
    move(-2)
    await release()
    expect(shown()).toEqual([1, 2, 5, 3, 4])
    deliver([one, three, two, four, five])
    expect(shown()).toEqual([1, 3, 2, 5, 4])
  })

  it("goes back when the move is refused, and when it was let go where it was", async () => {
    answer = false
    const move = await press(4)
    move(-2)
    await release()
    await later(400)
    expect(moves).toHaveLength(1)
    expect(shown()).toEqual([1, 2, 3, 4, 5])
    const again = await press(4)
    again(-1)
    again(0.2)
    await release()
    await later(400)
    expect(moves).toHaveLength(1)
    expect(shown()).toEqual([1, 2, 3, 4, 5])
    expect(lifted()).toEqual([])
  })

  it("Escape puts it back and goes no further; letting go then does nothing", async () => {
    const heard = vi.fn()
    document.addEventListener("keydown", heard)
    const move = await press(4)
    move(-2)
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
    update(() => document.body.dispatchEvent(escape))
    document.removeEventListener("keydown", heard)
    expect(heard).not.toHaveBeenCalled()
    expect(escape.defaultPrevented).toBe(true)
    move(-1)
    await release()
    await later(400)
    expect(shown()).toEqual([1, 2, 3, 4, 5])
    expect(moves).toEqual([])
    expect(lifted()).toEqual([])
  })

  it("a press that hardly moves, a touch, a press with a modifier and one let go early lift nothing", async () => {
    ;(await press(4))(0.05)
    expect(lifted()).toEqual([])
    await release()
    ;(await press(4, { pointerType: "touch" }))(-2)
    ;(await press(4, { metaKey: true }))(-2)
    expect(lifted()).toEqual([])
    const move = await press(4)
    move(-2, { buttons: 0 })
    move(-2)
    expect(lifted()).toEqual([])
    expect(shown()).toEqual([1, 2, 3, 4, 5])
  })

  it("ends when the chat leaves the list under it", async () => {
    const move = await press(4)
    move(-2)
    deliver([one, two, three, five])
    frame()
    expect(lifted()).toEqual([])
    await release()
    expect(moves).toEqual([])
    expect(shown()).toEqual([1, 2, 3, 5])
  })

  it("scrolls near an end", async () => {
    const scroller = listbox().parentElement!
    const move = await press(4)
    move(6.2)
    for (let i = 0; i < 9; i++) frame()
    expect(scroller.scrollTop).toBeGreaterThan(30)
    expect(scroller.scrollTop).toBeLessThan(60)
  })

  it("is not offered in a list ordered by activity", async () => {
    update(() => model.setMode("all"))
    deliver([one, two, three, four, five])
    ;(await press(4))(-2)
    expect(lifted()).toEqual([])
  })
})
