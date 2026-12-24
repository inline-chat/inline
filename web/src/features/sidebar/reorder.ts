/**
 * Dragging a chat to another place in the sidebar, as on the Mac
 * (`SidebarCollectionBody.swift`). Once the pointer has moved 4 px, the
 * pressed row lifts off and follows it up and down, and the others make room
 * where it would land. Letting go puts it there; Escape, or the window losing
 * focus, puts it back. Held near an end, the list scrolls.
 *
 * Above the line the chat is pinned, below it, it is not. With nothing pinned,
 * that is above "New thread", and the line shows as the row crosses.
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
import { LIST_PADDING, rowTop, type ListGap } from "./geometry"

/** How the list shows while a row is dragged, and until the core's list follows. */
export type Arrangement = {
  /** The core's keys in the order to show. */
  readonly order: (keys: readonly RowKey[]) => readonly RowKey[]
  /** On which side of the line the dragged chat shows, whatever the core says so far. */
  readonly moved?: { readonly key: RowKey; readonly pinned: boolean }
  /** The row under the pointer, which is positioned here and not by the list. */
  readonly lifted?: RowKey
  /** The CSS transition with which the other rows make room. */
  readonly glide: string
}

export type ReorderHost = {
  /** The core's list, as it is without a drag. */
  readonly keys: ReadSignal<readonly RowKey[]>
  /** How many chats at the top of `keys` are pinned. */
  readonly pinned: ReadSignal<number>
  readonly item: (key: RowKey) => SidebarItem | undefined
  readonly rowHeight: number
  /** The room the list leaves for the line and "New thread" with that many pinned chats. */
  readonly gapOf: (pinned: number) => ListGap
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
const asItIs = (keys: readonly RowKey[]) => keys

/** `keys` with `key` at `index`. */
export const withKeyAt = (keys: readonly RowKey[], key: RowKey, index: number): readonly RowKey[] => {
  if (!keys.includes(key)) return keys
  const others = keys.filter((other) => other !== key)
  return [...others.slice(0, index), key, ...others.slice(index)]
}

/** A place in the list: the index there, and whether it is above the line. */
export type Slot = { readonly index: number; readonly pinned: boolean }

/**
 * The place nearest to a row whose top is at `top`, among `others.count` more
 * rows. `others.pinned` of them stand above the line. With `others.held` the
 * first one below it is a chat that is only being looked at, which stays first.
 */
export const slotAt = (
  top: number,
  others: { readonly count: number; readonly pinned: number; readonly held: boolean },
  rowHeight: number,
  gap: ListGap,
): Slot => {
  const y = top - LIST_PADDING
  // The last place above the line and the first below it are the gap apart.
  if (y < others.pinned * rowHeight + gap.size / 2) return { index: clamp(Math.round(y / rowHeight), 0, others.pinned), pinned: true }
  const first = others.pinned + Number(others.held)
  return { index: clamp(Math.round((y - gap.size) / rowHeight), first, others.count), pinned: false }
}

/** What to ask the core for when a chat was put in `slot` of the list as shown. Undefined when a row beside it is not known. */
export const placeAt = (
  shown: readonly RowKey[],
  { index, pinned }: Slot,
  item: (key: RowKey) => SidebarItem | undefined,
): SidebarPlace | undefined => {
  const [above, below] = [shown[index - 1], shown[index + 1]].map((key) => key && item(key))
  if ((index > 0 && !above) || (index + 1 < shown.length && !below)) return undefined
  // A chat that is only being looked at has no place of its own to be beside.
  const beside = (row: SidebarItem | undefined) => row?.pinned === pinned && !row.temporary
  return {
    pinned,
    ...(above && beside(above) ? { after: above.chatId } : {}),
    ...(below && beside(below) ? { before: below.chatId } : {}),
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
  let row: { readonly element: HTMLElement; slot: Slot } | undefined
  let arranged = false

  const listen = <K extends keyof WindowEventMap>(type: K, on: (event: WindowEventMap[K]) => void) =>
    window.addEventListener(type, on, { capture: true, signal: listening.signal })
  /** Where the core has the chat. Read in an effect it is tracked. */
  const home = (): Slot => {
    const index = host.keys.get().indexOf(key)
    return { index, pinned: index < host.pinned.get() }
  }
  const pinnedOthers = () => host.pinned.get() - Number(home().pinned)
  const topOf = ({ index, pinned }: Slot) => rowTop(index, rowHeight, host.gapOf(pinnedOthers() + Number(pinned)))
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
      row.element.style.transform = `translateY(${topOf(home())}px)`
    }
    flatten()
    if (arranged) show(undefined)
  }

  /** Let go: the row glides to `slot` of the list in `order`, with the others. */
  const land = (order: Arrangement["order"], slot: Slot) => {
    letGo()
    show({ order, moved: { key, pinned: slot.pinned }, glide: GLIDE })
    row!.element.style.transition = GLIDE
    row!.element.style.transform = `translateY(${topOf(slot)}px)`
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
    const { slot } = row
    const { index, pinned } = slot
    const before = home()
    const shown = withKeyAt(host.keys.peek(), key, index)
    const item = host.item(key)
    const place = placeAt(shown, slot, host.item)
    if (!item || !place || (index === before.index && pinned === before.pinned)) return putBack()
    // Below the chat it was put under, whatever else changes in the list until the core has it there.
    const above = shown[index - 1]
    const order: Arrangement["order"] = (keys) =>
      withKeyAt(keys, key, above === undefined ? 0 : keys.filter((other) => other !== key).indexOf(above) + 1 || index)
    land(order, slot)
    const goBy = (last: Arrangement | undefined) => {
      unfollow()
      clearTimeout(waiting)
      if (arranged) show(last)
    }
    waiting = setTimeout(() => goBy(undefined), FOLLOW_MS)
    unfollow = effect(() => {
      const keys = host.keys.get()
      if (home().pinned === pinned && order(keys).every((other, i) => other === keys[i])) queueMicrotask(() => goBy(undefined))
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
    const pinned = pinnedOthers()
    const count = keys.length - 1
    const gap = host.gapOf(pinned)
    const top = clamp(pointerY - grab - view.top + scroller.scrollTop, LIST_PADDING, rowTop(count, rowHeight, gap))
    row.element.style.transform = `translateY(${top}px)`
    const firstOpen = keys.filter((other) => other !== key)[pinned]
    const held = firstOpen !== undefined && host.item(firstOpen)?.temporary === true
    const slot = slotAt(top, { count, pinned, held }, rowHeight, gap)
    if (slot.index === row.slot.index && slot.pinned === row.slot.pinned) return
    row.slot = slot
    show({ order: (current) => withKeyAt(current, key, slot.index), moved: { key, pinned: slot.pinned }, lifted: key, glide: GLIDE })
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
