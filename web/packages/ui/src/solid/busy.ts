/**
 * `busy` for a native select, checkbox or radio, and any plain button: as on
 * `Button` and `TextField` it looks disabled and cannot be changed while its
 * form's action runs, but keeps the focus, which a disabled one would drop.
 *
 *   <select ref={attach(holdWhileBusy)} aria-disabled={busy() ? "true" : undefined}>
 *
 * The platform has no read-only state for these, so while `aria-disabled` says
 * so, what would change them goes no further: a press, and any key but Tab,
 * Escape and shortcuts.
 */
export const holdWhileBusy = (element: HTMLElement): void => {
  const hold = (event: Event) => {
    if (element.getAttribute("aria-disabled") !== "true") return
    if (event instanceof KeyboardEvent && (event.key === "Tab" || event.key === "Escape" || event.metaKey || event.ctrlKey)) return
    event.preventDefault()
    // The element's own listeners too: a button that opens a picker.
    event.stopImmediatePropagation()
  }
  for (const type of ["mousedown", "click", "keydown"]) element.addEventListener(type, hold, true)
}
