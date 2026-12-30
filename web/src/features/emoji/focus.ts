import { type PopoverController, usesTouch } from "@inline/ui"

/**
 * Where focus goes when `popover` opens with a picker in it: for a finger to
 * the popover itself, as the search field would bring the keyboard over the
 * emoji. Else as ever (undefined): the first control.
 */
export const pickerFocus = (popover: () => PopoverController) => (): HTMLElement | null | undefined =>
  usesTouch(document) ? document.getElementById(popover().id) : undefined
