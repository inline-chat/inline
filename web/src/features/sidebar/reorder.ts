/**
 * Dragging a chat or a folder to another place in the sidebar, as on the Mac
 * (`SidebarCollectionBody.swift`). Once the pointer has moved 4 px, the
 * pressed row lifts off and follows it up and down, and the others make room
 * where it would land. Letting go puts it there; Escape, or the window losing
 * focus, puts it back. Held near an end, the list scrolls.
 *
 * Above the line the chat is pinned, below it, it is not. With nothing pinned,
 * that is above "New thread", and the line shows as the row crosses. Among a
 * folder's chats, or over a folder that shows none, it goes into the folder.
 * What is under the dragged row goes with it, and is out of sight meanwhile.
 * Where the newest message comes first only the pinned rows can be dragged,
 * and they stay above the line: the others have no place of their own.
 *
 * The order is the core's. A drag only shows it differently (`Arrangement`,
 * which `SidebarController` applies to the list): the rows keep their
 * elements and move by `transform`. After the drop that lasts until the
 * core's own list has the chat there, or the move is refused.
 */

import type { RowKey, SidebarNeighbor } from "@inline/core-protocol"
import { effect, type Dispose, type ReadSignal } from "@inline/reactive"
import { color } from "@inline/ui/tokens/color.stylex"
import { motion } from "@inline/ui/tokens/motion.stylex"
import type { SidebarFolder, SidebarItem, SidebarNode, SidebarPlace } from "@inline/view/features"
import { LIST_PADDING, rowTop, type ListGap } from "./geometry"

/** How the list shows while a row is dragged, and until the core's list follows. */
export type Arrangement = {
  /** The core's rows in the order to show. What stands under the dragged row does not show meanwhile. */
  readonly order: (keys: readonly RowKey[]) => readonly RowKey[]
  /** How many of those are above the line, whatever the core says so far. Reads signals. */
  readonly pinned?: () => number
  /** How far in the dragged row stands, whatever the core says so far. */
  readonly depth?: { readonly key: RowKey; readonly depth: number }
  /** The folder that takes the row when it is let go. */
  readonly onto?: RowKey
  /** The row under the pointer, which is positioned here and not by the list. */
  readonly lifted?: RowKey
  /** The CSS transition with which the other rows make room. */
  readonly glide: string
}

export type ReorderHost = {
  /** The core's rows, as they are without a drag. */
  readonly keys: ReadSignal<readonly RowKey[]>
  /** How many rows at the top of `keys` are pinned, or under one that is. */
  readonly pinned: ReadSignal<number>
  /** These read signals. */
  readonly item: (key: RowKey) => SidebarItem | undefined
  readonly folder: (key: RowKey) => SidebarFolder | undefined
  readonly node: (key: RowKey) => SidebarNode | undefined
  /** The list has the newest message first. */
  readonly byActivity: boolean
  readonly rowHeight: number
  /** The room the list leaves for the line and "New thread" with that many pinned rows. */
  readonly gapOf: (pinned: number) => ListGap
  readonly scroller: HTMLElement
  readonly listbox: HTMLElement
  readonly element: (key: RowKey) => HTMLElement | undefined
  readonly arrange: (arrangement: Arrangement | undefined) => void
  /** Resolves once the move is made, a folder's when the server has made it. False when it was refused. */
  readonly move: (moved: SidebarNeighbor, place: SidebarPlace) => Promise<boolean>
}

/** Mac `SidebarReorderConstants.dragActivationDistance`. */
const LIFT_AFTER_PX = 4
/** Mac `autoscrollTick`: 5 pt every 60th of a second, within 28 pt of an end. */
const SCROLL_EDGE_PX = 28
const SCROLL_PX_PER_MS = 0.3
const GLIDE = `transform ${motion.durationNormal} ${motion.easeOut}`
/** The glide and a frame more. */
const GLIDE_MS = 180
/** When the core's list does not show a move that was made (another device undid it, say), go by the list again after this. */
const FOLLOW_MS = 3000

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))
const asItIs = (keys: readonly RowKey[]) => keys

/** What the places in the list depend on. */
type Rows = Pick<ReorderHost, "item" | "folder" | "node">

/** Left of this the pointer is beside the folders' rows (Mac `childDropIndentThreshold`). */
const INDENT_PX = 31
/** How much of the row of a folder that shows no chats a dragged chat covers to go into it: less, and it is before the folder, more, past it. */
const ONTO = [0.3, 0.9] as const

const parentOf = (rows: Rows, key: RowKey | undefined) => (key === undefined ? undefined : rows.node(key)?.parent)
const isUnder = (rows: Rows, key: RowKey, above: RowKey): boolean => {
  for (let parent = parentOf(rows, key); parent !== undefined; parent = parentOf(rows, parent)) if (parent === above) return true
  return false
}
const rootOf = (rows: Rows, key: RowKey): RowKey => {
  let root = key
  for (let parent = parentOf(rows, key); parent !== undefined; parent = parentOf(rows, parent)) root = parent
  return root
}

/**
 * A place in the list, among the rows but the dragged one and what is under
 * it: the index there, whether it is above the line, the folder it is in, and
 * the folder it is over, which shows no chats and would take it.
 */
export type Slot = { readonly index: number; readonly pinned: boolean; readonly folder?: RowKey; readonly onto?: RowKey }

const sameSlot = (a: Slot, b: Slot) => a.index === b.index && a.pinned === b.pinned && a.folder === b.folder && a.onto === b.onto

/**
 * The place nearest to a row whose top is at `top` among the `others`, of
 * which `pinned` stand above the line. A chat and its threads stay together,
 * and so do a folder and its chats when `chat` is false: a folder is dragged.
 *
 * Below a folder's last chat is a place in it and one after it: over that
 * chat it is in the folder, past it, or with the pointer beside the folder's
 * rows (`beside`), after it. `home` is the folder the row came from, which may
 * show no other.
 */
export const slotAt = (
  top: number,
  others: readonly RowKey[],
  at: { readonly pinned: number; readonly chat: boolean; readonly beside: boolean; readonly pinnedOnly?: boolean; readonly home?: RowKey | undefined; readonly last?: Slot },
  rows: Rows,
  rowHeight: number,
  gap: ListGap,
): Slot => {
  const pinned = at.pinnedOnly === true || top - LIST_PADDING < at.pinned * rowHeight + gap.size / 2
  // The last place above the line and the first below it are the gap apart.
  const y = (top - LIST_PADDING - (pinned ? 0 : gap.size)) / rowHeight
  // A chat that is only being looked at stays first below the line.
  const held = !pinned && others[at.pinned] !== undefined && rows.item(others[at.pinned]!)?.temporary === true
  const [first, last] = pinned ? [0, at.pinned] : [at.pinned + Number(held), others.length]

  const over = others[Math.floor(y)]
  const folder = over === undefined || !at.chat ? undefined : rows.folder(over)
  if (folder && over !== at.home && rows.node(over!)?.expanded !== true && folder.pinned === pinned) {
    // On the side it came from: the folder stays where it is until the row is past it.
    const above = Math.floor(y)
    const index = clamp(at.last?.index ?? above, above, above + 1)
    const covered = index === above ? y - above : above + 1 - y
    if (covered > ONTO[0] && covered < ONTO[1]) return { index, pinned, onto: over! }
  }

  /** In which folder a row there would be, `null` for in none; undefined where nothing can go. */
  const inside = (index: number): RowKey | null | undefined => {
    // In the pinned part's last place the row below is on the other side of the line.
    const below = index === at.pinned && pinned ? undefined : parentOf(rows, others[index])
    if (below !== undefined) return rows.folder(below) && at.chat ? below : undefined
    const above = others[index - 1]
    if (above === undefined || !at.chat || (index === at.pinned && !pinned)) return null
    const root = rootOf(rows, above)
    const ends = rows.folder(root) !== undefined && (above !== root || root === at.home)
    return ends && !at.beside && y < index ? root : null
  }
  const nearest = Math.round(y)
  const towards = y < nearest ? -1 : 1
  for (let step = 0; step <= others.length; step += 1) {
    for (const index of [nearest + step * towards, nearest - step * towards]) {
      const within = index < first || index > last ? undefined : inside(index)
      if (within !== undefined) return { index, pinned, ...(within === null ? {} : { folder: within }) }
    }
  }
  return { index: clamp(nearest, first, last), pinned }
}

/** What to ask the core for when a row was put in `slot` among the `others`. Undefined when a row beside it is not known. */
export const placeAt = (others: readonly RowKey[], { index, pinned, folder, onto }: Slot, rows: Rows): SidebarPlace | undefined => {
  const into = onto ?? folder
  const folderId = into === undefined ? undefined : rows.folder(into)?.id
  if (into !== undefined && folderId === undefined) return undefined
  if (onto !== undefined) return { pinned, folderId: folderId! }
  let [above, below] = [others[index - 1], others[index]]
  if (above !== undefined) {
    if (into === undefined) above = rootOf(rows, above)
    else while (above !== into && parentOf(rows, above) !== into) above = parentOf(rows, above)!
  }
  /** The row as a neighbor, `null` when it is none: over the line, the folder itself or outside of it, or only being looked at. */
  const beside = (key: RowKey | undefined): SidebarNeighbor | null | undefined => {
    if (key === undefined || (into !== undefined && parentOf(rows, key) !== into)) return null
    const found = rows.folder(key)
    if (found) return found.pinned === pinned ? { folderId: found.id } : null
    const item = rows.item(key)
    if (!item) return undefined
    return item.temporary || (into === undefined && item.pinned !== pinned) ? null : item.chatId
  }
  const [after, before] = [beside(above), beside(below)]
  if (after === undefined || before === undefined) return undefined
  return { pinned, ...(folderId ? { folderId } : {}), ...(after ? { after } : {}), ...(before ? { before } : {}) }
}

/** Follow a press on `key`'s row, `grab` px below its top. It becomes a drag, or nothing. The result ends it, wherever it is. */
export const dragRow = (host: ReorderHost, key: RowKey, press: PointerEvent, grab: number): Dispose => {
  const { listbox, scroller, rowHeight } = host
  const window = listbox.ownerDocument.defaultView
  // A touch scrolls; with a modifier or another button the press means something else.
  if (!window || press.pointerType === "touch" || press.button !== 0 || press.metaKey || press.ctrlKey || press.altKey || press.shiftKey) return () => {}

  const listening = new AbortController()
  let { clientX: pointerX, clientY: pointerY } = press
  let frame = 0
  let landing: ReturnType<typeof setTimeout> | undefined
  let waiting: ReturnType<typeof setTimeout> | undefined
  let unfollow: Dispose = () => {}
  /** The lifted row: its element, and where it would land. */
  let row: { readonly element: HTMLElement; slot: Slot } | undefined
  let arranged = false

  const listen = <K extends keyof WindowEventMap>(type: K, on: (event: WindowEventMap[K]) => void) =>
    window.addEventListener(type, on, { capture: true, signal: listening.signal })
  /** The dragged row and what shows under it, and the rest. */
  const isMoved = (other: RowKey) => other === key || isUnder(host, other, key)
  const others = (keys = host.keys.get()) => keys.filter((other) => !isMoved(other))
  /** Where the core has the row. Read in an effect it is tracked. */
  const home = (): Slot => {
    const index = host.keys.get().indexOf(key)
    const folder = parentOf(host, key)
    return { index, pinned: index < host.pinned.get(), ...(folder === undefined ? {} : { folder }) }
  }
  const pinnedOthers = () => host.pinned.get() - (home().pinned ? host.keys.get().filter(isMoved).length : 0)
  const topOf = ({ index, pinned }: Slot, rows = 1) => rowTop(index, rowHeight, host.gapOf(pinnedOthers() + (pinned ? rows : 0)))
  /** `keys` with the row, or all that is moved, below `above`, or at `index` when that is gone. */
  const placed = (keys: readonly RowKey[], moved: readonly RowKey[], above: RowKey | undefined, index: number) => {
    if (!keys.includes(key)) return keys
    const rest = others(keys)
    const at = above === undefined ? 0 : rest.indexOf(above) + 1 || index
    return [...rest.slice(0, at), ...moved, ...rest.slice(at)]
  }
  const show = (arrangement: Arrangement | undefined) => {
    arranged = arrangement !== undefined
    host.arrange(arrangement)
  }
  const letGo = () => {
    listening.abort()
    cancelAnimationFrame(frame)
  }
  const flatten = () => {
    if (!row) return
    row.element.style.zIndex = ""
    row.element.style.background = ""
    row = undefined
  }

  /** Over: every row is where the core has it, at once. */
  const end = () => {
    letGo()
    clearTimeout(landing)
    clearTimeout(waiting)
    unfollow()
    if (row && row.element === host.element(key)) {
      row.element.style.transition = ""
      row.element.style.transform = `translateY(${rowTop(home().index, rowHeight, host.gapOf(host.pinned.get()))}px)`
    }
    flatten()
    if (arranged) show(undefined)
  }

  /** Let go: the row glides to `slot` of the list in `order`, with the others. */
  const land = (order: Arrangement["order"], slot: Slot) => {
    letGo()
    const moved = host.keys.peek().filter(isMoved).length
    const { pinned } = slot
    show({ order, pinned: () => pinnedOthers() + (pinned ? moved : 0), depth: { key, depth: Number(slot.folder !== undefined) }, glide: GLIDE })
    row!.element.style.transition = GLIDE
    row!.element.style.transform = `translateY(${topOf(slot, moved)}px)`
    landing = setTimeout(flatten, GLIDE_MS)
  }

  const putBack = () => {
    const slot = home()
    if (!row || slot.index < 0) return end()
    land(asItIs, slot)
    waiting = setTimeout(end, GLIDE_MS)
  }

  const drop = () => {
    if (!row) return end()
    const keys = host.keys.peek()
    const rest = others(keys)
    const from = home()
    const folder = host.folder(key)
    const moved = folder ? { folderId: folder.id } : host.item(key)?.chatId
    const place = placeAt(rest, row.slot, host)
    if (!moved || !place || sameSlot(row.slot, from)) return putBack()
    const { onto, pinned } = row.slot
    // A folder without chats opens for its first one. One that is closed keeps it away.
    const closed = onto !== undefined && host.node(onto)?.expanded === false
    const slot: Slot = onto === undefined ? row.slot : { index: rest.indexOf(onto) + 1, pinned, folder: onto }
    // Below the row it was put under, whatever else changes in the list until the core has it there.
    const above = rest[slot.index - 1]
    const order: Arrangement["order"] = closed
      ? (current) => others(current)
      : (current) => placed(current, current.filter(isMoved), above, slot.index)
    if (closed) {
      letGo()
      flatten()
      show({ order, pinned: pinnedOthers, glide: GLIDE })
    } else land(order, slot)
    const goBy = (last: Arrangement | undefined) => {
      unfollow()
      clearTimeout(waiting)
      if (arranged) show(last)
    }
    unfollow = effect(() => {
      const current = host.keys.get()
      const now = home()
      const there = closed ? now.index < 0 : now.pinned === pinned && now.folder === slot.folder
      // In a folder the newest comes first, wherever it was put.
      if (there && ((host.byActivity && slot.folder !== undefined) || order(current).every((other, i) => other === current[i]))) queueMicrotask(() => goBy(undefined))
    })
    const refused = () => {
      if (!arranged) return
      goBy({ order: asItIs, glide: GLIDE })
      waiting = setTimeout(() => goBy(undefined), GLIDE_MS)
    }
    void host.move(moved, place).then((done) => {
      if (!done) refused()
      else if (arranged) waiting = setTimeout(() => goBy(undefined), FOLLOW_MS)
    }, refused)
  }

  /** Each frame: scroll near an end, keep the row under the pointer, make room where it would land. */
  const follow = (last: number) => (now: number) => {
    const keys = host.keys.peek()
    const view = scroller.getBoundingClientRect()
    // The chat left the list, or the list the screen (a narrow window shows the chat the press opened).
    if (!row || row.element !== host.element(key) || view.height === 0 || !keys.includes(key)) return end()
    frame = requestAnimationFrame(follow(now))
    const scroll = Math.min(50, Math.max(0, now - last)) * SCROLL_PX_PER_MS
    if (pointerY < view.top + SCROLL_EDGE_PX) scroller.scrollTop -= scroll
    else if (pointerY > view.bottom - SCROLL_EDGE_PX) scroller.scrollTop += scroll
    const rest = others(keys)
    const pinned = pinnedOthers()
    const gap = host.gapOf(pinned)
    const top = clamp(pointerY - grab - view.top + scroller.scrollTop, LIST_PADDING, host.byActivity ? rowTop(pinned, rowHeight) : rowTop(rest.length, rowHeight, gap))
    row.element.style.transform = `translateY(${top}px)`
    const x = window.getComputedStyle(listbox).direction === "rtl" ? view.right - pointerX : pointerX - view.left
    const at = { pinned, chat: host.folder(key) === undefined, beside: x < INDENT_PX, pinnedOnly: host.byActivity, home: parentOf(host, key), last: row.slot }
    const slot = slotAt(top, rest, at, host, rowHeight, gap)
    if (sameSlot(slot, row.slot)) return
    row.slot = slot
    arrangeAt(slot, rest)
  }

  /** The list with the row lifted, and room for it in `slot`. */
  const arrangeAt = (slot: Slot, rest: readonly RowKey[]) => {
    const above = rest[slot.index - 1]
    show({
      order: (keys) => placed(keys, [key], above, slot.index),
      pinned: () => pinnedOthers() + Number(slot.pinned),
      depth: { key, depth: Number(slot.folder !== undefined) },
      ...(slot.onto === undefined ? {} : { onto: slot.onto }),
      lifted: key,
      glide: GLIDE,
    })
  }

  const lift = () => {
    const element = host.element(key)
    const slot = home()
    if (!element || slot.index < 0) return end()
    row = { element, slot }
    // From here on every move comes to the list, wherever the pointer goes, and no other row reacts to it.
    listbox.setPointerCapture?.(press.pointerId)
    element.style.transition = ""
    element.style.zIndex = "2"
    // The selected row's look on the sidebar's own color: what it passes over must not show through.
    element.style.background = `linear-gradient(${color.rowSelected}, ${color.rowSelected}) ${color.sidebarBackground}`
    arrangeAt(slot, others(host.keys.peek()))
    listen("blur", (event) => {
      if (event.target === window) putBack()
    })
    listen("keydown", (event) => {
      if (event.key !== "Escape") return
      event.preventDefault()
      event.stopImmediatePropagation()
      putBack()
    })
    frame = requestAnimationFrame(follow(performance.now()))
  }

  listen("pointermove", (event) => {
    if (event.pointerId !== press.pointerId) return
    // Let go before this code had loaded.
    if ((event.buttons & 1) === 0) return drop()
    pointerX = event.clientX
    pointerY = event.clientY
    if (!row && Math.hypot(event.clientX - press.clientX, event.clientY - press.clientY) >= LIFT_AFTER_PX) lift()
  })
  listen("pointerup", (event) => {
    if (event.pointerId === press.pointerId) drop()
  })
  listen("pointercancel", (event) => {
    if (event.pointerId === press.pointerId) putBack()
  })
  return end
}
