// @vitest-environment happy-dom
/** Dragging a row: the real view, controller, model and store over a scripted core; only layout and time are made up. */

import type { ChatRow, DialogRow, FolderRow, QueryDescriptor, Row, RowKey, SidebarNeighbor, SubId } from "@inline/core-protocol"
import { rowKeyOf } from "@inline/core-protocol"
import type { ChatID, DialogID, SpaceID, UserID } from "@inline/ids"
import { createScheduler, createStoreClient, manualTime } from "@inline/reactive"
import { mount, update, type Mounted } from "@inline/reactive/solid/testing"
import { scriptedEndpoint } from "@inline/reactive/testing"
import { Workspace } from "@inline/view"
import { SidebarModel, type SidebarFolder, type SidebarItem, type SidebarPlace } from "@inline/view/features"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { LINE_HEIGHT, listGap, rowTop } from "./geometry"
import { placeAt, slotAt, type Slot } from "./reorder"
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
    return { keys, rows: { item, folder: () => undefined, node: () => ({ depth: 0 }) } }
  }
  const pin = { pinned: true }
  const open = (index: number) => ({ index, pinned: false })
  const pinned = (index: number) => ({ index, pinned: true })

  it("is between the chats beside it, and an end leaves one out", () => {
    const { keys, rows } = items({}, {})
    expect(placeAt(keys, open(1), rows)).toEqual({ pinned: false, after: cid(1), before: cid(2) })
    expect(placeAt(keys, open(0), rows)).toEqual({ pinned: false, before: cid(1) })
    expect(placeAt(keys, open(2), rows)).toEqual({ pinned: false, after: cid(2) })
  })

  it("is beside the chats on its side of the line alone", () => {
    const { keys, rows } = items(pin, {})
    expect(placeAt(keys, pinned(1), rows)).toEqual({ pinned: true, after: cid(1) })
    expect(placeAt(keys, open(1), rows)).toEqual({ pinned: false, before: cid(2) })
    expect(placeAt(items({}).keys, pinned(0), items({}).rows)).toEqual({ pinned: true })
  })

  it("is not beside a chat that is only being looked at", () => {
    const { keys, rows } = items(pin, { temporary: true }, {})
    expect(placeAt(keys, open(2), rows)).toEqual({ pinned: false, before: cid(3) })
  })

  it("is nowhere beside a chat that is not known", () => {
    const { keys, rows } = items(undefined, {}, {})
    expect(placeAt(keys, open(0), rows)).toBeUndefined()
    expect(placeAt(keys, open(1), rows)).toBeUndefined()
    expect(placeAt(keys, open(2), rows)).toEqual({ pinned: false, after: cid(2), before: cid(3) })
  })

  it("is the nearest one to the row: above the line until half the room between the two sides is crossed", () => {
    const gap = (pinned: number) => listGap({ mode: "inbox", pinned, rowHeight: 40, newThread: true })
    const slot = (top: number, pinned: number, held = false) => {
      const { keys, rows } = items(...Array.from({ length: 5 }, (_, index) => ({ pinned: index < pinned, temporary: held && index === pinned })))
      return slotAt(top, keys, { pinned, chat: true, beside: false }, rows, 40, gap(pinned))
    }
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
    const { keys, rows } = items({}, {}, {}, {}, {})
    expect(slotAt(rowTop(0, 40), keys, { pinned: 0, chat: true, beside: false }, rows, 40, { at: 0, line: 0, size: 0 })).toEqual({ index: 0, pinned: false })
  })
})

describe("where a row let go goes among folders and threads", () => {
  /**
   * Chat 1 with the thread 2 under it, folder A with the chats 3 and 4, the closed folder B, the empty folder C, chat 5.
   * Nothing is pinned, and there is no room between the two sides.
   */
  const A = "folder:A" as RowKey
  const B = "folder:B" as RowKey
  const C = "folder:C" as RowKey
  const keys: readonly RowKey[] = [keyOf(1), keyOf(2), A, keyOf(3), keyOf(4), B, C, keyOf(5)]
  const parents: Partial<Record<RowKey, RowKey>> = { [keyOf(2)]: keyOf(1), [keyOf(3)]: A, [keyOf(4)]: A }
  const expanded: Partial<Record<RowKey, boolean>> = { [keyOf(1)]: true, [A]: true, [B]: false }
  const rows = {
    item: (key: RowKey) => (key.startsWith("dialog:") ? ({ key, chatId: key.slice(7), pinned: false } as unknown as SidebarItem) : undefined),
    folder: (key: RowKey) => (key.startsWith("folder:") ? ({ key, id: key.slice(7), title: "", pinned: false, count: 0 } satisfies SidebarFolder) : undefined),
    node: (key: RowKey) => ({ depth: 0, ...(parents[key] ? { parent: parents[key] } : {}), ...(expanded[key] === undefined ? {} : { expanded: expanded[key] }) }),
  }
  /** With the row's top `rows` rows down the list. */
  const slot = (at: number, more: { chat?: boolean; beside?: boolean; home?: RowKey; last?: Slot } = {}, among = keys) =>
    slotAt(rowTop(at, 40), among, { pinned: 0, chat: true, beside: false, ...more }, rows, 40, { at: 0, line: 0, size: 0 })
  const place = (at: Slot, among = keys) => placeAt(among, at, rows)

  it("keeps a chat and its threads together", () => {
    expect(slot(0.9)).toEqual({ index: 0, pinned: false })
    expect(slot(1.1)).toEqual({ index: 2, pinned: false })
    expect(place({ index: 2, pinned: false })).toEqual({ pinned: false, after: cid(1), before: { folderId: "A" } })
  })

  it("puts a chat into an open folder between its chats", () => {
    expect(slot(2.8)).toEqual({ index: 3, pinned: false, folder: A })
    expect(place({ index: 3, pinned: false, folder: A })).toEqual({ pinned: false, folderId: "A", before: cid(3) })
    expect(slot(4)).toEqual({ index: 4, pinned: false, folder: A })
    expect(place({ index: 4, pinned: false, folder: A })).toEqual({ pinned: false, folderId: "A", after: cid(3), before: cid(4) })
  })

  it("is the last in a folder over its last chat, and after the folder past it or beside its rows", () => {
    expect(slot(4.8)).toEqual({ index: 5, pinned: false, folder: A })
    expect(place({ index: 5, pinned: false, folder: A })).toEqual({ pinned: false, folderId: "A", after: cid(4) })
    expect(slot(5.1)).toEqual({ index: 5, pinned: false })
    expect(slot(4.8, { beside: true })).toEqual({ index: 5, pinned: false })
    expect(place({ index: 5, pinned: false })).toEqual({ pinned: false, after: { folderId: "A" }, before: { folderId: "B" } })
  })

  it("puts a chat into a folder that shows none when it is over it, and the others stay where they are", () => {
    expect(slot(5.5)).toEqual({ index: 5, pinned: false, onto: B })
    expect(slot(5.5, { last: { index: 6, pinned: false } })).toEqual({ index: 6, pinned: false, onto: B })
    expect(slot(6.5)).toEqual({ index: 6, pinned: false, onto: C })
    expect(place({ index: 6, pinned: false, onto: C })).toEqual({ pinned: false, folderId: "C" })
    // Past it, from either side.
    expect(slot(5.95)).toEqual({ index: 6, pinned: false })
    expect(slot(5.2, { last: { index: 6, pinned: false } })).toEqual({ index: 6, pinned: false, onto: B })
    expect(slot(5.05, { last: { index: 6, pinned: false } })).toEqual({ index: 5, pinned: false })
    // Barely over it.
    expect(slot(5.2)).toEqual({ index: 5, pinned: false })
  })

  it("puts a folder between folders and chats, never into one", () => {
    const at = { chat: false }
    expect(slot(3.4, at)).toEqual({ index: 2, pinned: false })
    expect(slot(3.6, at)).toEqual({ index: 5, pinned: false })
    expect(slot(5.5, at)).toEqual({ index: 6, pinned: false })
    expect(place({ index: 6, pinned: false })).toEqual({ pinned: false, after: { folderId: "B" }, before: { folderId: "C" } })
  })

  it("leaves the last chat of a folder in it until it is dragged out", () => {
    const among = keys.filter((key) => key !== keyOf(3) && key !== keyOf(4))
    expect(slot(2.9, { home: A }, among)).toEqual({ index: 3, pinned: false, folder: A })
    expect(slot(2.9, { home: A, beside: true }, among)).toEqual({ index: 3, pinned: false })
    expect(slot(1.9, { home: A }, among)).toEqual({ index: 2, pinned: false })
  })
})

describe("dragging a row", () => {
  const LIST_TOP = 100
  let mounted: Mounted
  let model: SidebarModel
  let deliver: (order: DialogRow[]) => void
  /** The rows and what each nested one is under. */
  let tree: (order: (DialogRow | FolderRow)[], parents: Record<RowKey, RowKey>) => void
  let moves: { chat: SidebarNeighbor; place: SidebarPlace }[]
  let answer: boolean | Promise<boolean>
  /** The second chat is with a bot, which may be messaged or not. */
  let bot: (noAccess: boolean) => void
  let dropped: { chat: ChatID; files: string[] }[]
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
  const press = (n: number, init: PointerEventInit = {}) => {
    const top = LIST_TOP + y(n)
    row(n).getBoundingClientRect = () => new DOMRect(8, top, 224, 39)
    pointer("pointerdown", row(n), top + 10, init)
    return (rows: number, more: PointerEventInit = {}) => {
      pointer("pointermove", window, top + 10 + rows * 40, { ...init, ...more })
      frame()
    }
  }
  /** Files from outside over a row, or let go on it. Whether it takes them. */
  const files = (type: string, target: EventTarget, more: { types?: string[]; relatedTarget?: EventTarget } = {}) => {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, ...(more.relatedTarget ? { relatedTarget: more.relatedTarget } : {}) })
    const transfer = { types: more.types ?? ["Files"], files: [new File(["x"], "a.png")], dropEffect: "none" }
    Object.defineProperty(event, "dataTransfer", { value: transfer })
    update(() => target.dispatchEvent(event))
    return event.defaultPrevented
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
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame", "performance"] })
    clientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight")
    Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 400 })
    const time = manualTime()
    const endpoint = scriptedEndpoint()
    const client = createStoreClient({ endpoint, scheduler: createScheduler({ clock: time, frames: time.frames, idleSource: time.idleSource }) })
    model = new SidebarModel({ client, workspace: new Workspace({ createId: () => "w" }) })
    moves = []
    answer = true
    dropped = []
    mounted = mount(() => (
      <SidebarView
        model={model}
        os="mac"
        onMove={async (chat, place) => {
          moves.push({ chat, place })
          return answer
        }}
        onFiles={(item, files) => dropped.push({ chat: item.chatId, files: files.map((file) => file.name) })}
      />
    ))
    listbox().parentElement!.getBoundingClientRect = () => new DOMRect(0, LIST_TOP, 240, 400)
    tree = (order, parents) => {
      const live = new Map<SubId, QueryDescriptor>()
      for (const command of endpoint.posted) if (command.kind === "subscribe") live.set(command.sub, command.query)
      // The list on screen: the last one asked for.
      const sub = [...live].findLast(([, query]) => query.kind === "sidebar")![0]
      update(() => {
        endpoint.patch({
          rows: order.flatMap((entry): Row[] => (entry.kind === "folder" ? [entry] : [entry, chat(Number(entry.chatId))])).map((row) => ({ op: "upsert", row })),
          lists: [{ sub, op: "replace", keys: order.map(rowKeyOf) }],
          resources: [{ sub, value: { kind: "sidebar", parents } }],
        })
        time.frame()
      })
    }
    deliver = (order) => tree(order, {})
    bot = (noAccess) =>
      update(() => {
        const peer: Row = { kind: "user", id: "77" as UserID, firstName: "Codex", bot: true, ...(noAccess ? { noAccess: {} } : {}) }
        endpoint.patch({ rows: [peer, { ...chat(2), peerUserId: peer.id }].map((row) => ({ op: "upsert", row })) })
        time.frame()
      })
    deliver([one, two, three, four, five])
  })

  afterEach(() => {
    mounted.unmount()
    vi.useRealTimers()
    if (clientHeight) Object.defineProperty(HTMLElement.prototype, "clientHeight", clientHeight)
    else delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight
  })

  it("follows the pointer while the others make room, and lands where it is let go", async () => {
    const move = press(4)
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

  it("pins a chat put above the line, though the order stays the same, and unpins one put below it", async () => {
    const line = () => Number(/translateY\((-?[\d.]+)px\)/.exec(mounted.container.querySelector<HTMLElement>(".separator")!.style.transform)![1])
    expect(line()).toBe(rowTop(1, 40))
    const move = press(2)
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

    const back = press(1)
    back(0.3)
    await release()
    expect(moves[1]).toEqual({ chat: cid(1), place: { pinned: false, before: cid(2) } })
    expect(mounted.container.querySelector(".separator")).toBeNull()
    expect(y(1)).toBe(rowTop(0, 40))
  })

  it("keeps its place beside its neighbor when the list changes before the core has the move", async () => {
    const move = press(5)
    move(-2)
    await release()
    expect(shown()).toEqual([1, 2, 5, 3, 4])
    deliver([one, three, two, four, five])
    expect(shown()).toEqual([1, 3, 2, 5, 4])
  })

  it("goes back when the move is refused, and when it was let go where it was", async () => {
    answer = false
    const move = press(4)
    move(-2)
    await release()
    await later(400)
    expect(moves).toHaveLength(1)
    expect(shown()).toEqual([1, 2, 3, 4, 5])
    const again = press(4)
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
    const move = press(4)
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
    ;(press(4))(0.05)
    expect(lifted()).toEqual([])
    await release()
    ;(press(4, { pointerType: "touch" }))(-2)
    ;(press(4, { metaKey: true }))(-2)
    expect(lifted()).toEqual([])
    const move = press(4)
    move(-2, { buttons: 0 })
    move(-2)
    expect(lifted()).toEqual([])
    expect(shown()).toEqual([1, 2, 3, 4, 5])
  })

  it("ends when the chat leaves the list under it", async () => {
    const move = press(4)
    move(-2)
    deliver([one, two, three, five])
    frame()
    expect(lifted()).toEqual([])
    await release()
    expect(moves).toEqual([])
    expect(shown()).toEqual([1, 2, 3, 5])
  })

  describe("with folders and threads", () => {
    const folder = (id: string): FolderRow => ({ kind: "folder", id, title: id, order: "V" })
    const A = "folder:A" as RowKey
    const B = "folder:B" as RowKey
    const element = (key: RowKey) => mounted.container.querySelector<HTMLElement>(`[data-sidebar-key="${key}"]`)
    const at = (key: RowKey) => Number(/translateY\((-?[\d.]+)px\)/.exec(element(key)!.style.transform)![1])
    const order = () =>
      [...mounted.container.querySelectorAll<HTMLElement>("[data-sidebar-key]")]
        .map((row) => row.dataset.sidebarKey as RowKey)
        .sort((a, b) => at(a) - at(b))
        .map((key) => key.replace(/^dialog:/, "").replace(/^folder:/, ""))
    /** Press a row 10 px below its top; the result moves the pointer by whole rows from there. */
    const grab = (key: RowKey, x = 60) => {
      const from = LIST_TOP + at(key)
      element(key)!.getBoundingClientRect = () => new DOMRect(8, from, 224, 39)
      pointer("pointerdown", element(key)!, from + 10, { clientX: x })
      return (rows: number, moved = x) => {
        pointer("pointermove", window, from + 10 + rows * 40, { clientX: moved })
        frame()
      }
    }

    beforeEach(() => tree([one, two, folder("A"), three, four, folder("B"), five], { [keyOf(3)]: A, [keyOf(4)]: A }))

    it("takes a chat into an open folder, and out of it to the left", async () => {
      expect(order()).toEqual(["1", "2", "A", "3", "4", "B", "5"])
      const move = grab(keyOf(5))
      move(-2.1)
      expect(order()).toEqual(["1", "2", "A", "3", "5", "4", "B"])
      await release()
      expect(moves).toEqual([{ chat: cid(5), place: { pinned: false, folderId: "A", after: cid(3), before: cid(4) } }])
      tree([one, two, folder("A"), three, five, four, folder("B")], { [keyOf(3)]: A, [keyOf(4)]: A, [keyOf(5)]: A })
      await later(200)
      const back = grab(keyOf(4))
      back(0.2, 60)
      expect(moves).toHaveLength(1)
      back(0.2, 20)
      await release()
      expect(moves[1]).toEqual({ chat: cid(4), place: { pinned: false, after: { folderId: "A" }, before: { folderId: "B" } } })
    })

    it("drags a folder with its chats out of sight, and shows them where it lands", async () => {
      const move = grab(A)
      move(0.2)
      expect(order()).toEqual(["1", "2", "A", "B", "5"])
      move(1.2)
      expect(order()).toEqual(["1", "2", "B", "A", "5"])
      await release()
      expect(order()).toEqual(["1", "2", "B", "A", "3", "4", "5"])
      expect(moves).toEqual([{ chat: { folderId: "A" }, place: { pinned: false, after: { folderId: "B" }, before: cid(5) } }])
    })

    it("keeps a folder where it was put while the server takes its time, and puts it back when that says no", async () => {
      let say = (_: boolean) => {}
      const drag = async () => {
        answer = new Promise((resolve) => (say = resolve))
        grab(A)(1.2)
        await release()
        await later(10_000)
        expect(order()).toEqual(["1", "2", "B", "A", "3", "4", "5"])
      }
      await drag()
      say(false)
      await later(400)
      expect(order()).toEqual(["1", "2", "A", "3", "4", "B", "5"])
      await drag()
      say(true)
      tree([one, two, folder("B"), folder("A"), three, four, five], { [keyOf(3)]: A, [keyOf(4)]: A })
      await later(20)
      // From now on the core's order is what shows.
      tree([one, two, folder("A"), three, four, folder("B"), five], { [keyOf(3)]: A, [keyOf(4)]: A })
      expect(order()).toEqual(["1", "2", "A", "3", "4", "B", "5"])
      await drag()
      say(true)
      // It never shows there: another device moved it on, say.
      await later(4000)
      expect(order()).toEqual(["1", "2", "A", "3", "4", "B", "5"])
    })

    it("puts a chat into a folder that is closed, and it is gone from the list", async () => {
      update(() => model.setExpanded(A, false))
      expect(order()).toEqual(["1", "2", "A", "B", "5"])
      const move = grab(keyOf(5))
      move(-1.5)
      await release()
      expect(moves).toEqual([{ chat: cid(5), place: { pinned: false, folderId: "A" } }])
      expect(order()).toEqual(["1", "2", "A", "B"])
      tree([one, two, folder("A"), three, four, five, folder("B")], { [keyOf(3)]: A, [keyOf(4)]: A, [keyOf(5)]: A })
      await later(200)
      expect(order()).toEqual(["1", "2", "A", "B"])
    })

    it("opens an empty folder for the chat put into it", async () => {
      const move = grab(keyOf(5))
      move(-0.7)
      await release()
      expect(moves).toEqual([{ chat: cid(5), place: { pinned: false, folderId: "B" } }])
      expect(order()).toEqual(["1", "2", "A", "3", "4", "B", "5"])
      tree([one, two, folder("A"), three, four, folder("B"), five], { [keyOf(3)]: A, [keyOf(4)]: A, [keyOf(5)]: B })
      await later(200)
      expect(order()).toEqual(["1", "2", "A", "3", "4", "B", "5"])
    })

    it("shows the chat put into a folder that was closed when its last one left", async () => {
      update(() => model.setExpanded(A, false))
      tree([one, two, folder("A"), three, five], {})
      expect(order()).toEqual(["1", "2", "A", "3", "5"])
      grab(keyOf(5))(-1.7)
      await release()
      expect(moves).toEqual([{ chat: cid(5), place: { pinned: false, folderId: "A" } }])
      tree([one, two, folder("A"), five, three], { [keyOf(5)]: A })
      await later(200)
      expect(order()).toEqual(["1", "2", "A", "5", "3"])
    })

    it("a click on a folder shows and hides its chats, and a drag of it does not", async () => {
      const click = () => {
        update(() => element(A)!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 })))
        update(() => element(A)!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, detail: 1 })))
      }
      click()
      expect(order()).toEqual(["1", "2", "A", "B", "5"])
      click()
      expect(order()).toEqual(["1", "2", "A", "3", "4", "B", "5"])
      const move = grab(A)
      update(() => element(A)!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 })))
      move(-1)
      await release()
      update(() => element(A)!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, detail: 1 })))
      expect(order()).toEqual(["1", "A", "3", "4", "2", "B", "5"])
    })

    it("leaves a chat in its folder when the list is a space's, which shows none", async () => {
      update(() => model.setSpace("7" as SpaceID))
      deliver([one, { ...two, folderId: "A" }, three])
      const move = grab(keyOf(2))
      move(1)
      await release()
      expect(moves).toEqual([{ chat: cid(2), place: { pinned: false, after: cid(3), keepsFolder: true } }])
    })

    it("files resting on a closed folder open it, and a chat in it takes them", async () => {
      update(() => model.setExpanded(A, false))
      expect(order()).toEqual(["1", "2", "A", "B", "5"])
      expect(files("dragover", element(A)!)).toBe(false)
      await later(300)
      // Only crossed: it stays closed.
      files("dragover", element(B)!)
      await later(400)
      expect(order()).toEqual(["1", "2", "A", "B", "5"])
      files("dragover", element(A)!)
      await later(300)
      files("dragover", element(A)!)
      await later(400)
      expect(order()).toEqual(["1", "2", "A", "3", "4", "B", "5"])
      // The folder itself is no chat.
      expect(files("drop", element(A)!)).toBe(false)
      expect(files("dragover", element(keyOf(3))!)).toBe(true)
      expect(files("drop", element(keyOf(3))!)).toBe(true)
      expect(dropped).toEqual([{ chat: cid(3), files: ["a.png"] }])
    })

    it("does not drag a thread from under its chat", async () => {
      tree([one, two, three], { [keyOf(3)]: keyOf(2) })
      const move = grab(keyOf(3))
      move(-2)
      expect(lifted()).toEqual([])
      await release()
      expect(moves).toEqual([])
    })
  })

  it("scrolls near an end", async () => {
    const scroller = listbox().parentElement!
    const move = press(4)
    move(6.2)
    for (let i = 0; i < 9; i++) frame()
    expect(scroller.scrollTop).toBeGreaterThan(30)
    expect(scroller.scrollTop).toBeLessThan(60)
  })

  it("a chat's row takes files from outside: it lights up under them, and opens when they are dropped", () => {
    const lit = () => [1, 2, 3, 4, 5].filter((n) => row(n).classList.contains("dropTarget"))
    expect(files("dragover", row(2))).toBe(true)
    expect(lit()).toEqual([2])
    files("dragover", row(3))
    expect(lit()).toEqual([3])
    // On to one of its parts, and out of the list.
    files("dragleave", row(3), { relatedTarget: row(3).firstElementChild! })
    expect(lit()).toEqual([3])
    files("dragleave", row(3))
    expect(lit()).toEqual([])
    // Text, and the room between the rows, are nothing for it.
    expect(files("dragover", row(2), { types: ["text/plain"] })).toBe(false)
    expect(files("dragover", listbox())).toBe(false)
    expect(files("drop", listbox())).toBe(false)
    expect(model.selectedChatId.peek()).toBeUndefined()

    // Nor is a bot that may not be messaged.
    bot(true)
    expect(files("dragover", row(2))).toBe(false)
    expect(files("drop", row(2))).toBe(false)
    expect(dropped).toEqual([])
    bot(false)

    files("dragover", row(2))
    expect(files("drop", row(2))).toBe(true)
    expect(lit()).toEqual([])
    expect(model.selectedChatId.peek()).toBe(cid(2))
    expect(dropped).toEqual([{ chat: cid(2), files: ["a.png"] }])
  })

  it("is not offered in a list ordered by activity", async () => {
    update(() => model.setMode("all"))
    deliver([one, two, three, four, five])
    ;(press(4))(-2)
    expect(lifted()).toEqual([])
  })

  it("moves only the pinned chats, and only among themselves, where the newest message comes first", async () => {
    const also = { ...two, pinned: true }
    update(() => model.setSort("activity"))
    deliver([one, also, three, four, five])
    press(4)(-2)
    expect(lifted()).toEqual([])
    pointer("pointerup", window, 0, { buttons: 0 })

    press(1)(3)
    expect(lifted()).toEqual([1])
    expect(shown()).toEqual([2, 1, 3, 4, 5])
    await release()
    expect(moves).toEqual([{ chat: cid(1), place: { pinned: true, after: cid(2) } }])
  })

  it("moves no chat away from under the pointer where the newest message comes first", async () => {
    update(() => model.setSort("activity"))
    deliver([one, two, three, four, five])
    pointer("pointermove", row(3), LIST_TOP + 90)
    deliver([one, five, two, three, four])
    expect(shown()).toEqual([1, 2, 3, 4, 5])
    update(() => listbox().dispatchEvent(new PointerEvent("pointerleave")))
    expect(shown()).toEqual([1, 5, 2, 3, 4])
  })
})
