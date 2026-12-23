/**
 * The platform's top layer. Menus, popovers, tooltips, listbox popups and the
 * toasts are `popover="manual"` elements: the top layer puts them above
 * everything without portals, and `manual` leaves dismissal to the dismiss
 * stack. Modal layers use `<dialog>.showModal()`. Where an anchored layer
 * goes is `layer.ts`; toasts are on the first frame and need none of that.
 */

type PopoverElement = HTMLElement & { showPopover?: () => void; hidePopover?: () => void }

/** Marks an element as one of ours, so a focus trap underneath leaves it alone. */
export const LAYER_ATTRIBUTE = "data-ui-layer"

const isPopoverOpen = (element: HTMLElement): boolean => {
  try {
    return element.matches(":popover-open")
  } catch {
    return false
  }
}

/** Put an element in the top layer as a manual popover. Safe to call twice. */
export const showLayer = (element: HTMLElement): void => {
  element.setAttribute(LAYER_ATTRIBUTE, "")
  if (!element.hasAttribute("popover")) element.setAttribute("popover", "manual")
  const popover = element as PopoverElement
  if (typeof popover.showPopover === "function" && element.isConnected && !isPopoverOpen(element)) {
    try {
      popover.showPopover()
    } catch {
      // Already shown, or not connected. The layer still works in place.
    }
  }
}

export const hideLayer = (element: HTMLElement): void => {
  const popover = element as PopoverElement
  if (typeof popover.hidePopover === "function" && isPopoverOpen(element)) {
    try {
      popover.hidePopover()
    } catch {
      // Already hidden.
    }
  }
}

/**
 * Move a layer to the top of the top layer, above layers opened after it
 * (a toast region after a modal dialog opens, for example).
 */
export const raiseLayer = (element: HTMLElement): void => {
  if (!isPopoverOpen(element)) return
  hideLayer(element)
  showLayer(element)
}
