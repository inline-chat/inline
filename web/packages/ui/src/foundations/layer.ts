/**
 * Placing an anchored layer (menus, popovers, tooltips, listbox popups) and
 * keeping it placed. Putting it in the top layer is `top-layer.ts`.
 */

import { type Dispose, directionOf, listen, type Rect, rectOf, visibleRect, withoutCovered } from "./dom"
import { computePosition, type PositionInput, type PositionResult } from "./position"

export type AnchorSource = Element | Rect | (() => Element | Rect | null)

export type PlaceOptions = Omit<PositionInput, "anchor" | "floating" | "boundary" | "dir"> & {
  anchor: AnchorSource
  boundary?: () => Rect
  /**
   * The tallest the layer gets before it scrolls. Give it here and not in the
   * layer's styles: the place is worked out from the height all rows would take.
   */
  maxHeight?: number
}

const resolveAnchor = (source: AnchorSource): Rect | null => {
  const value = typeof source === "function" ? source() : source
  if (!value) return null
  return value instanceof Element ? rectOf(value) : value
}

/** Measure, compute and write a layer's position. Returns the result, or null without an anchor. */
export const placeLayer = (floating: HTMLElement, options: PlaceOptions): PositionResult | null => {
  const anchor = resolveAnchor(options.anchor)
  if (!anchor) return null
  const doc = floating.ownerDocument
  const measured = floating.getBoundingClientRect()
  const cap = options.maxHeight ?? Infinity
  const result = computePosition({
    ...options,
    anchor,
    floating: {
      width: Math.max(measured.width, floating.scrollWidth),
      height: Math.min(cap, Math.max(measured.height, floating.scrollHeight)),
    },
    boundary: options.boundary?.() ?? withoutCovered(visibleRect(doc), doc),
    dir: directionOf(floating),
  })
  const style = floating.style
  style.position = "fixed"
  style.inset = "auto"
  style.margin = "0"
  style.left = `${result.x}px`
  style.top = `${result.y}px`
  style.setProperty("--ui-available-width", `${result.maxWidth}px`)
  style.setProperty("--ui-available-height", `${Math.min(cap, result.maxHeight)}px`)
  if (result.arrow?.x !== undefined) style.setProperty("--ui-arrow-x", `${result.arrow.x}px`)
  if (result.arrow?.y !== undefined) style.setProperty("--ui-arrow-y", `${result.arrow.y}px`)
  floating.setAttribute("data-side", result.side)
  floating.setAttribute("data-align", result.align)
  return result
}

/** Keep a layer placed while the page scrolls, resizes, or the layer's content changes. */
export const trackLayer = (floating: HTMLElement, options: PlaceOptions): Dispose => {
  const view = floating.ownerDocument.defaultView
  let frame = 0
  const schedule = () => {
    if (!view || frame) return
    frame = view.requestAnimationFrame(() => {
      frame = 0
      placeLayer(floating, options)
    })
  }
  placeLayer(floating, options)
  const disposers: Dispose[] = []
  if (view) {
    disposers.push(listen(view, "resize", schedule), listen(view, "scroll", schedule, { capture: true, passive: true }))
  }
  const visual = view?.visualViewport
  if (visual) disposers.push(listen(visual, "resize", schedule), listen(visual, "scroll", schedule))
  if (view && "ResizeObserver" in view) {
    const observer = new view.ResizeObserver(schedule)
    observer.observe(floating)
    const anchor = typeof options.anchor === "function" ? options.anchor() : options.anchor
    if (anchor instanceof Element) observer.observe(anchor)
    disposers.push(() => observer.disconnect())
  }
  return () => {
    if (frame && view) view.cancelAnimationFrame(frame)
    for (const dispose of disposers) dispose()
  }
}
