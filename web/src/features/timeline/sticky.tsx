/**
 * What stays in sight while the timeline scrolls (Mac `TimelineSticky.swift`):
 *
 * - The sender's avatar beside a group of messages rests in the group's last
 *   row. While that place is below the visible bottom edge it is lifted to
 *   keep its bottom on the edge, never above the top of its group. In the
 *   minimal message style it rests in the group's first row, and is held under
 *   the top until the group's end takes it along.
 * - The day of the topmost visible row floats at the top as a pill. While
 *   that day's own row (its separator) is in sight the row shows the day and
 *   the header hides; the next day's row pushes the header up as it reaches it,
 *   and the header takes the pill over from the row under it. It shows only
 *   while the reader moves the list (`reader-motion.ts`): at rest it would
 *   cover the message under it.
 *
 * Both are placed by reading a few row boxes after the browser lays them out
 * (a bisection for the edge rows, then walks by item kind) and writing a
 * transform, once a frame at most. Nothing here moves the scroll offset or
 * changes a row's size, so the timeline's compensation never sees it.
 */

import { effect, signal, type ReadSignal } from "@inline/reactive"
import { attach, attachCurrent } from "@inline/reactive/solid"
import { browserClock, browserFrames, type Clock, type FrameSource, type ItemKey, type TimelineItem } from "@inline/timeline"
import { sx } from "@inline/ui/solid"
import { motion as motionTokens } from "@inline/ui/tokens/motion.stylex"
import type { JSX } from "@solidjs/web"
import * as stylex from "@stylexjs/stylex"
import { Show, untrack, type Accessor } from "solid-js"
import { createReaderMotion } from "./reader-motion"
import { DAY_PILL_ATTRIBUTE, PIN_ATTRIBUTE } from "./sticky-attributes"
import { CONTENT_ATTRIBUTE, type TimelineSurface } from "./surface"

/** The pill's distance below the top of a day row and below the usable top. Mac `TimelineDayRowView.pillTop`. */
export const HEADER_GAP = 7
/** Mac `TimelineDatePill.height`. */
export const HEADER_HEIGHT = 20

/** What a lifted pin keeps free above the edge: the gap under a message whose bubble ends its row. */
const PIN_GAP = 1

/** What a held pin keeps free under the visible top. Mac `topAvatarEdgeGap`. */
const TOP_PIN_GAP = 8

/** Longest walk through rows by item kind; a span longer than this is treated as starting above the rendered rows. */
const MAX_WALK = 120

/**
 * How far to lift a pin resting with its bottom at `restBottom`: enough to
 * bring it up to `edge`, never so far that its top passes `spanTop`.
 */
export const pinLift = (input: { restBottom: number; height: number; edge: number; spanTop: number }): number =>
  Math.max(0, Math.min(input.restBottom - input.edge, input.restBottom - input.height - input.spanTop))

/** How far to push a pin down that rests with its top at `restTop`: enough to stand at `edge`, never past the end of its group. */
export const pinPush = (input: { restTop: number; height: number; edge: number; spanBottom: number }): number =>
  Math.max(0, Math.min(input.edge - input.restTop, input.spanBottom - input.height - input.restTop))

/**
 * The header's top, or null while it hides. `ownTop` is the top of the
 * section's own row when it is rendered; `nextTop` the top of the next
 * section's row when there is one below.
 */
export const headerTop = (input: { usableTop: number; ownTop?: number; nextTop?: number }): number | null => {
  // The own row's pill is still below the header's place: the row shows the day.
  if (input.ownTop !== undefined && input.ownTop > input.usableTop) return null
  const place = input.usableTop + HEADER_GAP
  if (input.nextTop === undefined) return place
  // Pushed up by the next row's pill.
  return Math.min(place, input.nextTop + HEADER_GAP - HEADER_HEIGHT)
}

/**
 * Whether a resting header stays up: its day's own title is less than half
 * its height past the header's place, so the header stands where the title
 * belongs (Mac `scheduleFloatingHeaderHide`).
 */
export const headerStays = (input: { top: number; ownTop?: number }): boolean =>
  input.ownTop !== undefined && input.ownTop + HEADER_GAP > input.top - HEADER_HEIGHT / 2

/**
 * Whether a day row's own title hides: the header took it over, or, with the
 * header faded, at least half of it is past the header's place (Mac
 * `syncSectionRows`).
 */
export const ownTitleHides = (input: { usableTop: number; ownTop: number; raised: boolean }): boolean =>
  input.ownTop <= input.usableTop && (input.raised || input.ownTop <= input.usableTop - HEADER_HEIGHT / 2)

export interface StickyChrome {
  /** The item whose day the header shows (a day row or the top message), or null while it hides. */
  readonly section: ReadSignal<TimelineItem | null>
  /** The header shows: the reader is moving the list. False fades it out. */
  readonly raised: ReadSignal<boolean>
  /** Part for the header element, a child of the timeline view's root. It listens to the scroller while attached. */
  readonly part: (element: HTMLElement) => () => void
  /** Place everything again, before the next frame is drawn. */
  readonly schedule: () => void
}

type Row = { element: HTMLElement; key: ItemKey }

export const createStickyChrome = (
  surface: TimelineSurface,
  frames: FrameSource = browserFrames,
  clock: Clock = browserClock,
): StickyChrome => {
  const section = signal<TimelineItem | null>(null, { equals: (a, b) => a === b || (a !== null && b !== null && dayOf(a) === dayOf(b)) })
  const raised = signal(false)
  /** The pins out of their places, by how much (down is positive), and their rows. */
  const moved = new Map<HTMLElement, { by: number; row: HTMLElement }>()
  let hiddenPill: HTMLElement | null = null
  let header: HTMLElement | null = null
  let cancelFrame: (() => void) | undefined

  const itemOf = (row: Row | undefined) => (row ? surface.item(row.key).peek() : undefined)

  const rowsOf = (scroller: HTMLElement): Row[] => {
    const content = scroller.querySelector(`[${CONTENT_ATTRIBUTE}]`)
    if (!content) return []
    const rows: Row[] = []
    for (const child of content.children) {
      const key = (child as HTMLElement).dataset.timelineKey
      if (key !== undefined) rows.push({ element: child as HTMLElement, key })
    }
    return rows
  }

  /** The first row whose bottom is below `y`. */
  const firstBelow = (rows: readonly Row[], y: number) => {
    let lo = 0
    let hi = rows.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (rows[mid]!.element.getBoundingClientRect().bottom <= y) lo = mid + 1
      else hi = mid
    }
    return lo
  }

  const restingTop = (pin: HTMLElement, rect: DOMRect) => rect.top - (moved.get(pin)?.by ?? 0)

  const move = (pin: HTMLElement, by: number, row = moved.get(pin)?.row) => {
    if (!row || (moved.get(pin)?.by ?? 0) === by) return
    pin.style.transform = by === 0 ? "" : `translateY(${by}px)`
    if (by === 0) moved.delete(pin)
    else moved.set(pin, { by, row })
    // Pushed down, it stands over later rows, which lie on top of its own: they would draw over it and take its clicks.
    // A row drawn anew has another pin, which may be placed before this one is let go.
    row.style.zIndex = [...moved.values()].some((other) => other.row === row && other.by > 0) ? "1" : ""
  }

  const placeBottomPin = (rows: readonly Row[], usableBottom: number): HTMLElement | null => {
    // The row at the bottom edge, then the last row of its group.
    const at = Math.min(firstBelow(rows, usableBottom), rows.length - 1)
    if (at < 0) return null
    const startItem = itemOf(rows[at])
    if (!startItem || startItem.kind !== "message") return null
    let last = at
    for (let steps = 0; last < rows.length && steps < MAX_WALK; last++, steps++) {
      const item = itemOf(rows[last])
      if (item?.kind === "message" && item.lastInGroup) break
      if (item?.kind === "day") return null
    }
    const lastRow = rows[last]
    if (!lastRow) return null
    const pin = lastRow.element.querySelector<HTMLElement>(`[${PIN_ATTRIBUTE}=""]`)
    if (!pin) return null
    let first = last
    let spanTop = Number.NEGATIVE_INFINITY
    for (let steps = 0; first >= 0 && steps < MAX_WALK; first--, steps++) {
      const item = itemOf(rows[first])
      if (item?.kind === "message" && item.firstInGroup) {
        spanTop = rows[first]!.element.getBoundingClientRect().top
        break
      }
      if (item?.kind === "day") break
    }
    const rect = pin.getBoundingClientRect()
    const restBottom = restingTop(pin, rect) + rect.height
    // Not the whole room under it: buttons and reactions stand below their bubble, and the pin beside the bubble.
    move(pin, -pinLift({ restBottom, height: rect.height, edge: usableBottom - PIN_GAP, spanTop }), lastRow.element)
    return pin
  }

  const placeTopPin = (rows: readonly Row[], usableTop: number): HTMLElement | null => {
    // The row at the top edge, then the first row of its group. The unread line can stand inside a group.
    let at = firstBelow(rows, usableTop)
    if (itemOf(rows[at])?.kind === "unread") at++
    if (itemOf(rows[at])?.kind !== "message") return null
    let first = at
    for (let steps = 0; first >= 0 && steps < MAX_WALK; first--, steps++) {
      const item = itemOf(rows[first])
      if (item?.kind === "message" && item.firstInGroup) break
      if (item?.kind === "day") return null
    }
    const firstRow = rows[first]
    const pin = firstRow?.element.querySelector<HTMLElement>(`[${PIN_ATTRIBUTE}="top"]`)
    if (!firstRow || !pin) return null
    let spanBottom = Number.POSITIVE_INFINITY
    for (let last = at, steps = 0; last < rows.length && steps < MAX_WALK; last++, steps++) {
      const item = itemOf(rows[last])
      if (item?.kind === "message" && item.lastInGroup) {
        spanBottom = rows[last]!.element.getBoundingClientRect().bottom
        break
      }
    }
    const rect = pin.getBoundingClientRect()
    move(pin, pinPush({ restTop: restingTop(pin, rect), height: rect.height, edge: usableTop + TOP_PIN_GAP, spanBottom }), firstRow.element)
    return pin
  }

  const placeHeader = (rows: readonly Row[], usableTop: number, visible: boolean) => {
    const element = header
    if (!element) return
    let shownTop: number | null = null
    let shown: TimelineItem | null = null
    let ownRow: Row | undefined
    let ownTop: number | undefined
    const at = firstBelow(rows, usableTop)
    if (visible && at < rows.length) {
      // The top row's day; the unread line takes the day of the row under it.
      let top = at
      let item = itemOf(rows[top])
      while (item?.kind === "unread" && top + 1 < rows.length) item = itemOf(rows[++top])
      const day = item ? dayOf(item) : undefined
      if (item && day !== undefined) {
        let own: number | undefined
        for (let i = at, steps = 0; i >= 0 && steps < MAX_WALK; i--, steps++) {
          const candidate = itemOf(rows[i])
          if (candidate?.kind === "day") {
            if (candidate.dayKey === day) own = i
            break
          }
        }
        let next: number | undefined
        for (let i = top + 1, steps = 0; i < rows.length && steps < MAX_WALK; i++, steps++) {
          if (itemOf(rows[i])?.kind === "day") {
            next = i
            break
          }
        }
        ownRow = own === undefined ? undefined : rows[own]!
        ownTop = ownRow?.element.getBoundingClientRect().top
        shownTop = headerTop({
          usableTop,
          ...(ownTop === undefined ? {} : { ownTop }),
          ...(next === undefined ? {} : { nextTop: rows[next]!.element.getBoundingClientRect().top }),
        })
        if (shownTop !== null) shown = ownRow ? itemOf(ownRow)! : item
      }
    }
    section.set(shown)
    if (shownTop === null) {
      element.style.visibility = "hidden"
    } else {
      element.style.visibility = ""
      element.style.transform = `translateY(${shownTop - usableTop}px)`
    }
    const stays = shownTop !== null && headerStays({ top: shownTop, ...(ownTop === undefined ? {} : { ownTop }) })
    raised.set(motion.active() || (raised.peek() && stays))
    // The header carries the own row's pill once it took it over; the row's copy would show above it.
    const ownPill =
      ownRow && ownTop !== undefined && ownTitleHides({ usableTop, ownTop, raised: raised.peek() })
        ? ownRow.element.querySelector<HTMLElement>(`[${DAY_PILL_ATTRIBUTE}]`)
        : null
    if (hiddenPill !== ownPill) {
      if (hiddenPill) hiddenPill.style.visibility = ""
      if (ownPill) ownPill.style.visibility = "hidden"
      hiddenPill = ownPill
    }
  }

  const update = () => {
    cancelFrame = undefined
    const scroller = surface.element()
    if (!scroller) return
    const rows = rowsOf(scroller)
    const box = scroller.getBoundingClientRect()
    const insets = surface.insets()
    const visible = !surface.controller.hidden.peek()
    placeHeader(rows, box.top + insets.top, visible)
    const placed = visible && rows.length > 0 ? [placeTopPin(rows, box.top + insets.top), placeBottomPin(rows, box.bottom - insets.bottom)] : []
    for (const pin of moved.keys()) if (!placed.includes(pin)) move(pin, 0)
  }

  const schedule = () => {
    if (!cancelFrame) cancelFrame = frames.request(update)
  }

  const motion = createReaderMotion({ clock, jumping: () => surface.controller.mode.peek() === "target", onChange: schedule })

  const part = (element: HTMLElement) => {
    header = element
    element.style.visibility = "hidden"
    const root = element.parentElement
    // Scroll does not bubble; a capturing listener on the root hears the scroller's.
    root?.addEventListener("scroll", schedule, { capture: true, passive: true })
    globalThis.addEventListener?.("resize", schedule, { passive: true })
    const stopMotion = surface.subscribe(motion.listen)
    const stopKeys = effect(() => {
      surface.keys.get()
      schedule()
    })
    // A list that was hidden shows with everything in its place, not a frame later.
    let wasHidden = false
    const stopHidden = effect(() => {
      const hidden = surface.controller.hidden.get()
      if (wasHidden && !hidden) {
        cancelFrame?.()
        update()
      } else schedule()
      wasHidden = hidden
    })
    return () => {
      root?.removeEventListener("scroll", schedule, { capture: true })
      globalThis.removeEventListener?.("resize", schedule)
      stopMotion()
      motion.dispose()
      stopKeys()
      stopHidden()
      cancelFrame?.()
      cancelFrame = undefined
      for (const pin of moved.keys()) move(pin, 0)
      if (hiddenPill) hiddenPill.style.visibility = ""
      hiddenPill = null
      header = null
    }
  }

  return { section, raised, part, schedule }
}

const dayOf = (item: TimelineItem): string | undefined => (item.kind === "unread" ? undefined : item.dayKey)

/** The header over the list. `render` draws the day of a section; `rows` is what draws the rows: with another, their avatars are new. */
export function StickyLayer(props: { surface: TimelineSurface; render: ((section: Accessor<TimelineItem>) => JSX.Element) | undefined; rows: unknown }) {
  // The surface is fixed for the timeline's life, so the chrome is made once.
  // It subscribes to nothing until its part is attached; the part's cleanup lets go.
  const sticky = untrack(() => createStickyChrome(props.surface))
  const placeNewRows = () => {
    void props.rows
    return () => {
      sticky.schedule()
      props.surface.controller.rowsRedrawn()
    }
  }
  return (
    <div
      ref={[attach(sticky.part), attachCurrent(placeNewRows)]}
      aria-hidden="true" 
      {...sx(styles.sticky, sticky.raised.get() ? styles.raised : styles.faded)}
    >
      <Show when={props.render ? sticky.section.get() : null}>{(section) => props.render!(section)}</Show>
    </div>
  )
}

const styles = stylex.create({
  sticky: {
    position: "absolute",
    zIndex: 1,
    insetInline: 0,
    insetBlockStart: "var(--timeline-inset-top, 0px)",
    display: "flex",
    justifyContent: "center",
    paddingInline: "12px",
    pointerEvents: "none",
    willChange: "transform",
    transitionProperty: "opacity",
    transitionTimingFunction: motionTokens.easeOut,
  },
  // Mac: 0.15 s in, 0.3 s out; at once under reduced motion.
  raised: {
    opacity: 1,
    transitionDuration: { default: "150ms", "@media (prefers-reduced-motion: reduce)": "0s" },
  },
  faded: {
    opacity: 0,
    transitionDuration: { default: "300ms", "@media (prefers-reduced-motion: reduce)": "0s" },
  },
})
