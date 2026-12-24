/**
 * Dragging a chat to another place in the sidebar, as on the Mac
 * (`SidebarCollectionBody.swift`). Once the pointer has moved 4 px, the
 * pressed row lifts off and follows it up and down, and the others make room
 * where it would land. Letting go puts it there; Escape, or the window losing
 * focus, puts it back. Held near an end, the list scrolls.
 *
 * Among the pinned chats the chat is pinned, among the others it is not. On
 * the line between the two it stays what it was.
 *
 * The order is the core's. A drag only shows it differently (`Arrangement`,
 * which `SidebarController` applies to the list): the rows keep their
 * elements and move by `transform`. After the drop that lasts until the
 * core's own list has the chat there, or the move is refused.
 *
 * A chunk of its own (`view-chunks.ts`): the controller loads it at the first
 * press on a row, the shell before that, when it is idle.
 */

import type { RowKey } from "@inline/core-protocol"
import { effect, type Dispose, type ReadSignal } from "@inline/reactive"
import { color } from "@inline/ui/tokens/color.stylex"
import { motion } from "@inline/ui/tokens/motion.stylex"
import type { SidebarItem, SidebarPlace } from "@inline/view/features"
import { rowTop } from "./geometry"

/** How the list shows while a row is dragged, and until the core's list follows. */
export type Arrangement = {
  /** The core's keys in the order to show. */
  readonly order: (keys: readonly RowKey[]) => readonly RowKey[]
  /** The row under the pointer, which is positioned here and not by the list. */
  readonly lifted?: RowKey
  /** The CSS transition with which the other rows make room. */
  readonly glide: string
}

export type ReorderHost = {
  /** The core's list, as it is without a drag. */
  readonly keys: ReadSignal<readonly RowKey[]>
  readonly item: (key: RowKey) => SidebarItem | undefined
  readonly rowHeight: number
  readonly scroller: HTMLElement
  readonly listbox: HTMLElement
  readonly element: (key: RowKey) => HTMLElement | undefined
  readonly arrange: (arrangement: Arrangement | undefined) => void
  /** False when the move was refused. */
  readonly move: (item: SidebarItem, place: SidebarPlace) => Promise<boolean>
}

/** Mac `SidebarReorderConstants.dragActivationDistance`. */
const LIFT_AFTER_PX = 4
/** Mac `autoscrollTick`: 5 pt every 60th of a second, within 28 pt of an end. */
const SCROLL_EDGE_PX = 28
const SCROLL_PX_PER_MS = 0.3
const GLIDE = `transform ${motion.durationNormal} ${motion.easeOut}`
/** The glide and a frame more. */
const GLIDE_MS = 180
/** When the core's list never shows the move (another device undid it, say), go by the list again after this. */
const FOLLOW_MS = 3000

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))
const at = (index: number, rowHeight: number) => `translateY(${rowTop(index, rowHeight)}px)`
const asItIs = (keys: readonly RowKey[]) => keys

/** `keys` with `key` at `index`. */
export const withKeyAt = (keys: readonly RowKey[], key: RowKey, index: number): readonly RowKey[] => {
  if (!keys.includes(key)) return keys
  const others = keys.filter((other) => other !== key)
  return [...others.slice(0, index), key, ...others.slice(index)]
}

/** Where the chat at `index` of the list as shown would go. Undefined when a row beside it is not known. */
export const placeAt = (
  shown: readonly RowKey[],
  index: number,
  item: (key: RowKey) => SidebarItem | undefined,
): SidebarPlace | undefined => {
  const beside = shown.slice(Math.max(0, index - 1), index + 2).map(item)
  if (!beside.every((row) => row !== undefined)) return undefined
  const [above, moved, below] = index === 0 ? [undefined, ...beside] : beside
  if (!moved) return undefined
  const pinned = below?.pinned ? true : above && !above.pinned ? false : moved.pinned
  return {
    pinned,
    ...(above?.pinned === pinned ? { after: above.chatId } : {}),
    ...(below?.pinned === pinned ? { before: below.chatId } : {}),
  }
}

/** Follow a press on `key`'s row, `grab` px below its top. It becomes a drag, or nothing. The result ends it, wherever it is. */
export const dragRow = (host: ReorderHost, key: RowKey, press: PointerEvent, grab: number): Dispose => {
  const { listbox, scroller, rowHeight } = host
  const window = listbox.ownerDocument.defaultView
  // A touch scrolls; with a modifier or another button the press means something else.
  if (!window || press.pointerType === "touch" || press.button !== 0 || press.metaKey || press.ctrlKey || press.altKey || press.shiftKey) return () => {}

  const listening = new AbortController()
  let pointerY = press.clientY
  let frame = 0
  let landing: ReturnType<typeof setTimeout> | undefined
  let waiting: ReturnType<typeof setTimeout> | undefined
  let unfollow: Dispose = () => {}
  /** The lifted row: its element, and where it would land. */
  let row: { readonly element: HTMLElement; at: number } | undefined
  let arranged = false

  const listen = <K extends keyof WindowEventMap>(type: K, on: (event: WindowEventMap[K]) => void) =>
    window.addEventListener(type, on, { capture: true, signal: listening.signal })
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
      row.element.style.transform = at(Math.max(0, host.keys.peek().indexOf(key)), rowHeight)
    }
    flatten()
    if (arranged) show(undefined)
  }

  /** Let go: the row glides to `index` of the list in `order`, with the others. */
  const land = (order: Arrangement["order"], index: number) => {
    letGo()
    show({ order, glide: GLIDE })
    row!.element.style.transition = GLIDE
    row!.element.style.transform = at(index, rowHeight)
    landing = setTimeout(flatten, GLIDE_MS)
  }

  const putBack = () => {
    const index = host.keys.peek().indexOf(key)
    if (!row || index < 0) return end()
    land(asItIs, index)
    waiting = setTimeout(end, GLIDE_MS)
  }

  const drop = () => {
    if (!row) return end()
    const index = row.at
    const before = host.keys.peek()
    const shown = withKeyAt(before, key, index)
    const item = host.item(key)
    const place = placeAt(shown, index, host.item)
    if (!item || !place || index === before.indexOf(key)) return putBack()
    // Below the chat it was put under, whatever else changes in the list until the core has it there.
    const above = shown[index - 1]
    const order: Arrangement["order"] = (keys) =>
      withKeyAt(keys, key, above === undefined ? 0 : keys.filter((other) => other !== key).indexOf(above) + 1 || index)
    land(order, index)
    const goBy = (last: Arrangement | undefined) => {
      unfollow()
      clearTimeout(waiting)
      if (arranged) show(last)
    }
    waiting = setTimeout(() => goBy(undefined), FOLLOW_MS)
    unfollow = effect(() => {
      const keys = host.keys.get()
      if (keys !== before && order(keys).every((other, i) => other === keys[i])) queueMicrotask(() => goBy(undefined))
    })
    const refused = () => {
      if (!arranged) return
      goBy({ order: asItIs, glide: GLIDE })
      waiting = setTimeout(() => goBy(undefined), GLIDE_MS)
    }
    void host.move(item, place).then((moved) => {
      if (!moved) refused()
    }, refused)
  }

  /** Each frame: scroll near an end, keep the row under the pointer, make room where it would land. */
  const follow = (last: number) => (now: number) => {
    const keys = host.keys.peek()
    const view = scroller.getBoundingClientRect()
    // The chat left the list, or the list the screen (a narrow window shows the chat the press opened).
    if (!row || row.element !== host.element(key) || view.height === 0) return end()
    frame = requestAnimationFrame(follow(now))
    const scroll = Math.min(50, Math.max(0, now - last)) * SCROLL_PX_PER_MS
    if (pointerY < view.top + SCROLL_EDGE_PX) scroller.scrollTop -= scroll
    else if (pointerY > view.bottom - SCROLL_EDGE_PX) scroller.scrollTop += scroll
    const top = clamp(pointerY - grab - view.top + scroller.scrollTop, rowTop(0, rowHeight), rowTop(keys.length - 1, rowHeight))
    row.element.style.transform = `translateY(${top}px)`
    const index = Math.round((top - rowTop(0, rowHeight)) / rowHeight)
    if (index === row.at) return
    row.at = index
    show({ order: (current) => withKeyAt(current, key, index), lifted: key, glide: GLIDE })
  }

  const lift = () => {
    const element = host.element(key)
    const index = host.keys.peek().indexOf(key)
    if (!element || index < 0) return end()
    row = { element, at: index }
    // From here on every move comes to the list, wherever the pointer goes, and no other row reacts to it.
    listbox.setPointerCapture?.(press.pointerId)
    element.style.transition = ""
    element.style.zIndex = "1"
    // The selected row's look on the sidebar's own color: what it passes over must not show through.
    element.style.background = `linear-gradient(${color.rowSelected}, ${color.rowSelected}) ${color.sidebarBackground}`
    show({ order: asItIs, lifted: key, glide: GLIDE })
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
