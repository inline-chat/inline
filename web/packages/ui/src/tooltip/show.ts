/**
 * A tooltip on screen: over everything, beside its trigger, and hidden by
 * Escape. Part of the menu kit chunk, which has the same needs: a tooltip
 * shows after a hover or with keyboard focus, never on the first frame.
 */

import { pushDismissLayer } from "../foundations/dismiss"
import type { Dispose } from "../foundations/dom"
import { type AnchorSource, trackLayer } from "../foundations/layer"
import type { Placement } from "../foundations/position"
import { hideLayer, showLayer } from "../foundations/top-layer"

export type ShowTooltipOptions = {
  anchor: AnchorSource
  placement?: Placement
  offset?: number
  arrowSize?: number
  /** Escape was pressed. */
  onDismiss: () => void
}

/** Show the bubble until the returned function is called. */
export const showTooltip = (element: HTMLElement, options: ShowTooltipOptions): Dispose => {
  const layer = pushDismissLayer(element.ownerDocument, {
    elements: () => [],
    outsidePress: false,
    onDismiss: options.onDismiss,
  })
  showLayer(element)
  const stopTracking = trackLayer(element, {
    anchor: options.anchor,
    placement: options.placement ?? "top",
    offset: options.offset ?? 6,
    padding: 6,
    arrow: options.arrowSize ? { size: options.arrowSize } : undefined,
  })
  return () => {
    stopTracking()
    layer.dispose()
    hideLayer(element)
  }
}
