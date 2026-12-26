/**
 * Where the autocomplete popup goes: at the trigger character, above it,
 * flipping below when there is no room, and following it while the message
 * grows. Part of the autocomplete chunk (`autocomplete-chunk.ts`).
 */

import { offsetToDomPoint } from "@inline/composer"
import { effect, untracked, type Dispose } from "@inline/reactive"
import { hideLayer, placeLayer, showLayer, trackLayer, type Part, type Rect } from "@inline/ui"
import type { ComposerModel } from "./model"

/** `maxHeight`: five rows and the list's padding. */
const PLACEMENT = { placement: "top-start", offset: 6, padding: 8, maxHeight: 170 } as const

/** The popup element's part (`popover="manual"`). */
export const popupPart = (model: Pick<ComposerModel, "composer" | "autocomplete" | "surfaceElement">): Part => ({
  attach: (element) => {
    const { composer, autocomplete: list } = model
    const options = { anchor: () => anchorRect(model), ...PLACEMENT }
    const view = element.ownerDocument.defaultView
    let stopTracking: Dispose | null = null
    let frame = 0
    /**
     * Place again before the next paint. The rows for a new query render in
     * a microtask after the signal changes, so a placement made in the
     * change itself measures the old rows; the frame callback runs after
     * that render and before paint, so the first painted frame is right.
     */
    const placeBeforePaint = () => {
      if (!view || frame) return
      frame = view.requestAnimationFrame(() => {
        frame = 0
        if (list.isOpen.peek()) placeLayer(element, options)
      })
    }
    const stopOpen = effect(() => {
      const open = list.isOpen.get()
      untracked(() => {
        stopTracking?.()
        stopTracking = null
        if (!open) {
          hideLayer(element)
          return
        }
        showLayer(element)
        // Scroll, resize and the popup's own size changes.
        stopTracking = trackLayer(element, options)
        placeBeforePaint()
      })
    })
    // The anchor moves when the surface grows or its lines reflow.
    const stopFollow = effect(() => {
      composer.doc.get()
      list.suggestions.get()
      untracked(() => {
        if (list.isOpen.peek()) placeBeforePaint()
      })
    })
    return () => {
      if (frame && view) view.cancelAnimationFrame(frame)
      stopFollow()
      stopOpen()
      stopTracking?.()
      hideLayer(element)
    }
  },
})

/** The trigger character's box, kept inside the surface's visible area; the surface itself as a fallback. */
const anchorRect = (model: Pick<ComposerModel, "composer" | "surfaceElement">): Rect | null => {
  const root = model.surfaceElement()
  if (!root) return null
  const visible = toRect(root.getBoundingClientRect())
  const trigger = model.composer.autocomplete.peek()
  const box = trigger ? textRect(root, trigger.range.from, trigger.range.from + 1) : null
  return box ? clampRect(box, visible) : visible
}

const toRect = (r: DOMRect | DOMRectReadOnly): Rect => ({ x: r.left, y: r.top, width: r.width, height: r.height })

/**
 * The rectangle of model offsets `[from, to)` inside a surface rendered by the
 * composer binding, or null if the range has no box (detached, or not laid
 * out). For a single character this is that character's box on its line.
 */
const textRect = (root: HTMLElement, from: number, to: number): Rect | null => {
  const doc = root.ownerDocument
  const start = offsetToDomPoint(root, from)
  const end = offsetToDomPoint(root, Math.max(from, to))
  const range = doc.createRange()
  try {
    range.setStart(start.node, start.offset)
    range.setEnd(end.node, end.offset)
  } catch {
    return null
  }
  const rects = Array.from(range.getClientRects())
  // A boundary point at the end of the previous run yields an empty box first.
  const box = rects.find((r) => r.width > 0 && r.height > 0) ?? rects.find((r) => r.height > 0)
  if (box) return toRect(box)
  const bounds = range.getBoundingClientRect()
  return bounds.height > 0 ? toRect(bounds) : null
}

/** Keep an anchor inside the visible part of a scrolled surface, so the popup never points at hidden text. */
const clampRect = (rect: Rect, within: Rect): Rect => {
  const y = Math.min(Math.max(rect.y, within.y), within.y + Math.max(0, within.height - rect.height))
  return { ...rect, y }
}
