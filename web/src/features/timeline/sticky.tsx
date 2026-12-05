/**
 * What stays in sight while the timeline scrolls (Mac `TimelineSticky.swift`):
 *
 * - The sender's avatar beside a group of messages rests in the group's last
 *   row. While that place is below the visible bottom edge it is lifted to
 *   keep its bottom on the edge, never above the top of its group.
 * - The day of the topmost visible row floats at the top as a pill. While
 *   that day's own row (its separator) is in sight the row shows the day and
 *   the header hides; the next day's row pushes the header up as it reaches it,
 *   and the header takes the pill over from the row under it.
 *
 * Both are placed by reading a few row boxes after the browser lays them out
 * (a bisection for the edge rows, then walks by item kind) and writing a
 * transform, once a frame at most. Nothing here moves the scroll offset or
 * changes a row's size, so the timeline's compensation never sees it.
 *
 * A chunk of its own (`TimelineView.tsx` loads it with the first list).
 */

import { effect, signal, type ReadSignal } from "@inline/reactive"
import { attach } from "@inline/reactive/solid"
import { browserFrames, type FrameSource, type ItemKey, type TimelineItem } from "@inline/timeline"
import type { JSX } from "@solidjs/web"
import * as stylex from "@stylexjs/stylex"
import { Show, untrack, type Accessor } from "solid-js"
import { DAY_PILL_ATTRIBUTE, PIN_ATTRIBUTE } from "./sticky-attributes"
import { CONTENT_ATTRIBUTE, type TimelineSurface } from "./surface"


/** The pill's distance below the top of a day row and below the usable top. Mac `TimelineDayRowView.pillTop`. */
export const HEADER_GAP = 7
/** Mac `TimelineDatePill.height`. */
export const HEADER_HEIGHT = 20

/** Longest walk through rows by item kind; a span longer than this is treated as starting above the rendered rows. */
const MAX_WALK = 120

/**
 * How far to lift a pin resting with its bottom at `restBottom`: enough to
 * bring it up to `edge`, never so far that its top passes `spanTop`.
 */
export const pinLift = (input: { restBottom: number; height: number; edge: number; spanTop: number }): number =>
  Math.max(0, Math.min(input.restBottom - input.edge, input.restBottom - input.height - input.spanTop))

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

export interface StickyChrome {
  /** The item whose day the header shows (a day row or the top message), or null while it hides. */
  readonly section: ReadSignal<TimelineItem | null>
  /** Part for the header element, a child of the timeline view's root. It listens to the scroller while attached. */
  readonly part: (element: HTMLElement) => () => void
}

type Row = { element: HTMLElement; key: ItemKey }

export const createStickyChrome = (surface: TimelineSurface, frames: FrameSource = browserFrames): StickyChrome => {
  const section = signal<TimelineItem | null>(null, { equals: (a, b) => a === b || (a !== null && b !== null && dayOf(a) === dayOf(b)) })
  const lifted = new Map<HTMLElement, number>()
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

  const setLift = (element: HTMLElement, lift: number) => {
    if ((lifted.get(element) ?? 0) === lift) return
    element.style.transform = lift === 0 ? "" : `translateY(${-lift}px)`
    if (lift === 0) lifted.delete(element)
    else lifted.set(element, lift)
  }

  const placePin = (rows: readonly Row[], usableBottom: number): HTMLElement | null => {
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
    const pin = lastRow.element.querySelector<HTMLElement>(`[${PIN_ATTRIBUTE}]`)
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
    const restBottom = rect.bottom + (lifted.get(pin) ?? 0)
    // The gap the row keeps under the pin at rest, kept at the edge too.
    const below = lastRow.element.getBoundingClientRect().bottom - restBottom
    setLift(pin, pinLift({ restBottom, height: rect.height, edge: usableBottom - below, spanTop }))
    return pin
  }

  const placeHeader = (rows: readonly Row[], usableTop: number, visible: boolean) => {
    const element = header
    if (!element) return
    let shownTop: number | null = null
    let shown: TimelineItem | null = null
    let ownPill: HTMLElement | null = null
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
        const ownRow = own === undefined ? undefined : rows[own]!
        shownTop = headerTop({
          usableTop,
          ...(ownRow ? { ownTop: ownRow.element.getBoundingClientRect().top } : {}),
          ...(next === undefined ? {} : { nextTop: rows[next]!.element.getBoundingClientRect().top }),
        })
        if (shownTop !== null) {
          shown = own === undefined ? item : itemOf(ownRow)!
          ownPill = ownRow?.element.querySelector<HTMLElement>(`[${DAY_PILL_ATTRIBUTE}]`) ?? null
        }
      }
    }
    section.set(shown)
    if (shownTop === null) {
      element.style.visibility = "hidden"
    } else {
      element.style.visibility = ""
      element.style.transform = `translateY(${shownTop - usableTop}px)`
    }
    // The header carries the own row's pill once it took it over; the row's copy would show above it.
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
    const pin = visible && rows.length > 0 ? placePin(rows, box.bottom - insets.bottom) : null
    for (const element of lifted.keys()) if (element !== pin) setLift(element, 0)
  }

  const schedule = () => {
    if (!cancelFrame) cancelFrame = frames.request(update)
  }

  const part = (element: HTMLElement) => {
    header = element
    element.style.visibility = "hidden"
    const root = element.parentElement
    // Scroll does not bubble; a capturing listener on the root hears the scroller's.
    root?.addEventListener("scroll", schedule, { capture: true, passive: true })
    globalThis.addEventListener?.("resize", schedule, { passive: true })
    const stopKeys = effect(() => {
      surface.keys.get()
      surface.controller.hidden.get()
      schedule()
    })
    return () => {
      root?.removeEventListener("scroll", schedule, { capture: true })
      globalThis.removeEventListener?.("resize", schedule)
      stopKeys()
      cancelFrame?.()
      cancelFrame = undefined
      for (const pinned of lifted.keys()) setLift(pinned, 0)
      if (hiddenPill) hiddenPill.style.visibility = ""
      hiddenPill = null
      header = null
    }
  }

  return { section, part }
}

const dayOf = (item: TimelineItem): string | undefined => (item.kind === "unread" ? undefined : item.dayKey)

/** The header over the list (`TimelineView` renders it once this chunk is here). `render` draws the day of a section. */
export function StickyLayer(props: { surface: TimelineSurface; render: ((section: Accessor<TimelineItem>) => JSX.Element) | undefined }) {
  // The surface is fixed for the timeline's life, so the chrome is made once.
  // It subscribes to nothing until its part is attached; the part's cleanup lets go.
  const sticky = untrack(() => createStickyChrome(props.surface))
  return (
    <div ref={attach(sticky.part)} aria-hidden="true" {...stylex.attrs(styles.sticky)}>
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
  },
})
