/**
 * The timeline host over a real scroll container.
 *
 * - The container is the scroll element. Rows are the direct children of
 *   `content` (the container itself by default) that carry the key attribute,
 *   in reading order, with no vertical margins.
 * - `overflow-anchor: none` is set on the container, so the browser's own
 *   scroll anchoring never fights the controller (it is also missing in
 *   older Safari, so it cannot be relied on).
 * - Structural changes are reported from a `MutationObserver`: its callback
 *   runs in the microtask after the commit, before the frame paints and
 *   before any later scroll event. New rows are measured there (one layout
 *   read) so the controller corrects a prepend in the same frame.
 * - Size changes come from one `ResizeObserver`, which already delivers once
 *   per frame after layout. Rows under a hidden ancestor report zero sizes;
 *   the controller ignores them.
 * - User input is classified from wheel, touch, key and pointer events and
 *   reported before the scroll it causes. A scroll during a pointer press on
 *   the container (scrollbar drag, including overlay scrollbars, or drag
 *   selection auto-scroll) counts as scrollbar input.
 * - `scrollend` is forwarded where supported; elsewhere scrolling ends
 *   `SCROLL_IDLE_MS` after the last scroll event.
 * - On iPhone and iPad corrections wait for the gesture to end
 *   (`gesture-offset.ts`); every offset here includes what is held.
 *
 * Layout is only read inside the host's queries and the observer callbacks,
 * and the controller writes the offset after its reads.
 */

import { animateOffset } from "./animate"
import { GESTURE_REACH_PX, SCROLL_IDLE_MS } from "./constants"
import { gestureOffset, gesturesOwnOffset, plainOffset } from "./gesture-offset"
import {
  browserClock,
  browserFrames,
  type Activity,
  type Clock,
  type FrameSource,
  type HostEvent,
  type HostListener,
  type Insets,
  type ItemKey,
  type RowRect,
  type RowSize,
  type TimelineHost,
} from "./host"

export type DomHostOptions = {
  /** The element whose direct children are the rows. Defaults to the container. */
  content?: HTMLElement
  /** Attribute carrying each row's item key. */
  keyAttribute?: string
  /** Overlays covering the viewport. Call `notifyInsets` when they change. */
  insets?: () => Insets
  clock?: Clock
  frames?: FrameSource
  /**
   * The messages go with the viewport's bottom edge, as in the phone apps: up with the on-screen keyboard, down when
   * it goes. By default they stay where they are.
   */
  hangsFromBottom?: () => boolean
  /** Whether a gesture undoes a position set while it lasts. By default as this browser does; needs `content`. */
  gestureOwnsOffset?: boolean
}

export type DomHost = TimelineHost & {
  /** The insets changed (a composer grew, a header appeared). */
  notifyInsets(): void
  dispose(): void
}

export const DEFAULT_KEY_ATTRIBUTE = "data-timeline-key"

const UP_KEYS = new Set(["ArrowUp", "PageUp", "Home"])
const DOWN_KEYS = new Set(["ArrowDown", "PageDown", "End"])

const isEditable = (target: EventTarget | null): boolean => {
  if (!target || typeof (target as Element).closest !== "function") return false
  const element = target as HTMLElement
  if (element.isContentEditable) return true
  return element.closest("input, textarea, select, [contenteditable]:not([contenteditable='false'])") !== null
}

export const createDomHost = (container: HTMLElement, options: DomHostOptions = {}): DomHost => {
  const content = options.content ?? container
  const keyAttribute = options.keyAttribute ?? DEFAULT_KEY_ATTRIBUTE
  const clock = options.clock ?? browserClock
  const frames = options.frames ?? browserFrames
  const doc = container.ownerDocument
  const view = doc.defaultView
  const insets = options.insets ?? (() => ({ top: 0, bottom: 0 }))

  container.style.setProperty("overflow-anchor", "none")
  const holds = content !== container && (options.gestureOwnsOffset ?? gesturesOwnOffset(view))
  const offset = holds ? gestureOffset(container, content, clock) : plainOffset(container)

  const listeners = new Set<HostListener>()
  const emit = (event: HostEvent) => {
    for (const listener of Array.from(listeners)) listener(event)
  }

  // -------------------------------------------------------------------------
  // Rows

  let order: HTMLElement[] = []
  let byKey = new Map<ItemKey, HTMLElement>()
  const keyOf = (element: Element) => element.getAttribute(keyAttribute)

  const readRows = () => {
    const nextOrder: HTMLElement[] = []
    const nextByKey = new Map<ItemKey, HTMLElement>()
    for (const child of Array.from(content.children)) {
      const key = keyOf(child)
      if (key === null) continue
      nextOrder.push(child as HTMLElement)
      nextByKey.set(key, child as HTMLElement)
    }
    return { nextOrder, nextByKey }
  }

  /** The viewport on screen when its size was last reported, and not while it was hidden. */
  let lastBox: { readonly top: number; readonly bottom: number; readonly width: number } | undefined
  /** How far the messages have to scroll to stay where they belong now that the viewport's edges moved. */
  const edgeShift = (): number => {
    const box = { ...viewportBox(), width: container.clientWidth }
    if (box.bottom <= box.top) return 0
    const last = lastBox
    lastBox = box
    // Another width wraps every row anew.
    if (!last || last.width !== box.width) return 0
    if (options.hangsFromBottom?.()) return last.bottom - last.top - (box.bottom - box.top)
    return Math.abs(box.bottom - last.bottom) < 1 ? box.top - last.top : 0
  }
  const emitViewport = (shift = edgeShift()) => emit({ kind: "viewport", ...(shift !== 0 ? { shift } : {}) })
  const ResizeObserverClass = view?.ResizeObserver ?? globalThis.ResizeObserver
  const resizeObserver =
    typeof ResizeObserverClass === "function"
      ? new ResizeObserverClass((entries) => {
          let viewportChanged = false
          const rows: RowSize[] = []
          for (const entry of entries) {
            if (entry.target === container) {
              viewportChanged = true
              continue
            }
            if (!entry.target.isConnected) continue
            const key = keyOf(entry.target)
            if (key === null || byKey.get(key) !== entry.target) continue
            const box = entry.borderBoxSize?.[0]
            rows.push({ key, height: box ? box.blockSize : entry.contentRect.height })
          }
          // Row sizes first, so the viewport event sees a settled size cache.
          if (rows.length) emit({ kind: "resize", rows })
          if (viewportChanged) emitViewport()
        })
      : undefined

  {
    const { nextOrder, nextByKey } = readRows()
    order = nextOrder
    byKey = nextByKey
    resizeObserver?.observe(container)
    for (const element of order) resizeObserver?.observe(element)
  }

  const MutationObserverClass = view?.MutationObserver ?? globalThis.MutationObserver
  const mutationObserver = new MutationObserverClass(() => {
    const { nextOrder, nextByKey } = readRows()
    const measured: RowSize[] = []
    for (const [key, element] of nextByKey) {
      if (byKey.get(key) === element) continue
      resizeObserver?.observe(element)
      measured.push({ key, height: element.getBoundingClientRect().height })
    }
    for (const [key, element] of byKey) {
      if (nextByKey.get(key) !== element) resizeObserver?.unobserve(element)
    }
    order = nextOrder
    byKey = nextByKey
    emit({ kind: "rows", keys: order.map((element) => keyOf(element)!), measured })
  })
  mutationObserver.observe(content, { childList: true })

  // -------------------------------------------------------------------------
  // Geometry

  const viewportBox = () => {
    const rect = container.getBoundingClientRect()
    const top = rect.top + container.clientTop
    return { top, bottom: top + container.clientHeight }
  }

  const rowRect = (key: ItemKey): RowRect | undefined => {
    const element = byKey.get(key)
    if (!element) return undefined
    const box = viewportBox()
    const rect = element.getBoundingClientRect()
    return { top: rect.top - box.top, bottom: rect.bottom - box.top }
  }

  const visibleKeys = (): ItemKey[] => {
    if (order.length === 0) return []
    const box = viewportBox()
    // Rows are in flow order, so their bottoms increase: binary search the first one below the top.
    let lo = 0
    let hi = order.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (order[mid]!.getBoundingClientRect().bottom > box.top) hi = mid
      else lo = mid + 1
    }
    const keys: ItemKey[] = []
    for (let i = lo; i < order.length; i++) {
      const rect = order[i]!.getBoundingClientRect()
      if (rect.top >= box.bottom) break
      if (rect.bottom > box.top) keys.push(keyOf(order[i]!)!)
    }
    return keys
  }

  const activity = (): Activity => ({
    visible: doc.visibilityState !== "hidden",
    active: typeof doc.hasFocus === "function" ? doc.hasFocus() : true,
  })

  // -------------------------------------------------------------------------
  // Events

  const supportsScrollEnd = "onscrollend" in container
  let cancelScrollEndFallback: (() => void) | undefined
  let pointerDown = false
  let pointerInputSent = false
  let touchY: number | undefined
  let touchDirection: "up" | "down" | undefined
  /**
   * What the fingers went down on. A touch's events go to that element to the end, also when it is gone from the page
   * (an agent's message changing under the finger) and nothing of them reaches the container: they are heard there.
   */
  const touched = new Set<EventTarget>()
  const passive = { passive: true } as const

  const onWheel = (event: WheelEvent) => {
    // Ctrl with a wheel is pinch zoom on trackpads, not scrolling.
    if (event.ctrlKey || event.deltaY === 0) return
    emit({ kind: "input", source: "wheel", direction: event.deltaY < 0 ? "up" : "down" })
  }

  const onTouchStart = (event: TouchEvent) => {
    const { target } = event
    if (target && !touched.has(target)) {
      touched.add(target)
      target.addEventListener("touchmove", onTouchMove, passive)
      target.addEventListener("touchend", onTouchEnd, passive)
      target.addEventListener("touchcancel", onTouchEnd, passive)
    }
    touchY = event.touches[0]?.clientY
    touchDirection = undefined
    offset.touchStart()
    emit({ kind: "input", source: "touch", held: true })
  }

  const letGo = () => {
    for (const target of touched) {
      target.removeEventListener("touchmove", onTouchMove)
      target.removeEventListener("touchend", onTouchEnd)
      target.removeEventListener("touchcancel", onTouchEnd)
    }
    touched.clear()
  }

  const onTouchMove = (event: Event) => {
    const y = (event as TouchEvent).touches[0]?.clientY
    if (y === undefined || touchY === undefined) return
    const dy = y - touchY
    touchY = y
    if (dy === 0) return
    // A finger moving down drags the content down: towards older rows.
    const direction = dy > 0 ? "up" : "down"
    if (direction === touchDirection) return
    touchDirection = direction
    emit({ kind: "input", source: "touch", direction, held: true })
  }

  const onTouchEnd = (event: Event) => {
    if ((event as TouchEvent).touches.length > 0) return
    letGo()
    touchY = undefined
    touchDirection = undefined
    offset.touchEnd()
    emit({ kind: "inputEnd" })
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || isEditable(event.target)) return
    // Only unmodified scroll keys scroll the list. With Alt, Ctrl or Cmd they
    // are shortcuts (Alt+Up is "previous chat"); with Shift they extend a
    // selection. Shift+Space is the one modified scroll key (page up).
    if (event.altKey || event.ctrlKey || event.metaKey) return
    let direction: "up" | "down" | undefined
    if (event.key === " ") direction = event.shiftKey ? "up" : "down"
    else if (event.shiftKey) return
    else if (UP_KEYS.has(event.key)) direction = "up"
    else if (DOWN_KEYS.has(event.key)) direction = "down"
    if (!direction) return
    emit({ kind: "input", source: "key", direction })
  }

  const onPointerUp = () => {
    view?.removeEventListener("pointerup", onPointerUp, true)
    view?.removeEventListener("pointercancel", onPointerUp, true)
    pointerDown = false
    if (pointerInputSent) {
      pointerInputSent = false
      emit({ kind: "inputEnd" })
    }
  }

  const onPointerDown = (event: PointerEvent) => {
    if (event.button !== 0 || event.pointerType === "touch") return
    pointerDown = true
    pointerInputSent = false
    view?.addEventListener("pointerup", onPointerUp, true)
    view?.addEventListener("pointercancel", onPointerUp, true)
    // A press in a classic scrollbar's gutter is scrollbar input at once.
    if (event.target === container && container.clientWidth > 0 && event.offsetX >= container.clientWidth) {
      pointerInputSent = true
      emit({ kind: "input", source: "scrollbar", held: true })
    }
  }

  const onScroll = () => {
    offset.scrolled()
    // The browser cuts an offset past the end of a list that got taller, and may say so before the observer runs.
    const shift = edgeShift()
    if (shift !== 0) emitViewport(shift)
    if (pointerDown && !pointerInputSent) {
      pointerInputSent = true
      emit({ kind: "input", source: "scrollbar", held: true })
    }
    emit({ kind: "scroll" })
    if (!supportsScrollEnd) {
      cancelScrollEndFallback?.()
      cancelScrollEndFallback = clock.setTimeout(() => {
        cancelScrollEndFallback = undefined
        emit({ kind: "scrollEnd" })
      }, SCROLL_IDLE_MS)
    }
  }

  const onScrollEnd = () => {
    offset.rested()
    emit({ kind: "scrollEnd" })
  }
  const onActivity = () => emit({ kind: "activity", ...activity() })

  container.addEventListener("wheel", onWheel, passive)
  container.addEventListener("touchstart", onTouchStart, passive)
  container.addEventListener("keydown", onKeyDown)
  container.addEventListener("pointerdown", onPointerDown)
  container.addEventListener("scroll", onScroll, passive)
  if (supportsScrollEnd) container.addEventListener("scrollend", onScrollEnd, passive)
  doc.addEventListener("visibilitychange", onActivity)
  view?.addEventListener("focus", onActivity)
  view?.addEventListener("blur", onActivity)

  return {
    viewportHeight: () => container.clientHeight,
    contentHeight: () => container.scrollHeight + offset.held(),
    scrollOffset: offset.read,
    insets,
    rowKeys: () => order.map((element) => keyOf(element)!),
    rowRect,
    visibleKeys,
    activity,
    setScrollOffset: offset.write,
    animateScroll: (to, animation, done) => {
      offset.stop()
      // Someone who asked for less motion is there at once; the row's flash says where they are.
      const still = view?.matchMedia?.("(prefers-reduced-motion: reduce)").matches
      return animateOffset(frames, clock, offset.read, offset.write, to, still ? { ...animation, duration: 0 } : animation, done)
    },
    ...(holds ? { gestureReach: GESTURE_REACH_PX } : {}),
    holdsSelection: () => {
      const selection = doc.getSelection()
      return !!selection && !selection.isCollapsed && selection.rangeCount > 0 && selection.getRangeAt(0).intersectsNode(content)
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    notifyInsets: () => emit({ kind: "viewport" }),
    dispose: () => {
      offset.dispose()
      mutationObserver.disconnect()
      resizeObserver?.disconnect()
      cancelScrollEndFallback?.()
      container.removeEventListener("wheel", onWheel)
      container.removeEventListener("touchstart", onTouchStart)
      letGo()
      container.removeEventListener("keydown", onKeyDown)
      container.removeEventListener("pointerdown", onPointerDown)
      container.removeEventListener("scroll", onScroll)
      container.removeEventListener("scrollend", onScrollEnd)
      doc.removeEventListener("visibilitychange", onActivity)
      view?.removeEventListener("focus", onActivity)
      view?.removeEventListener("blur", onActivity)
      view?.removeEventListener("pointerup", onPointerUp, true)
      view?.removeEventListener("pointercancel", onPointerUp, true)
      listeners.clear()
    },
  }
}
