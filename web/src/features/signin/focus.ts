/**
 * Focus helpers for the sign-in steps. Framework-free DOM functions; the
 * views use them as ref callbacks and from event handlers, never from effects.
 */

/**
 * Focuses its element once it is in the document: the views pass it to
 * `attach` (`ref={attach(focusOnMount)}`), which hands the element over after
 * insertion. Each step mounts fresh (the screen makes a new step when the
 * step changes), so this is "focus the step's first field when the step
 * changes".
 */
export const focusOnMount = (element: HTMLElement): void => {
  if (element.ownerDocument.activeElement !== element) {
    element.focus()
  }
}

/**
 * After a request comes back with an error, put focus back in the step's
 * field (the submit control was disabled while it ran, which can drop
 * focus). Does nothing when the form has gone, because the step moved on.
 */
export const focusFieldAfterError = (
  form: HTMLFormElement | null,
  options: { select?: boolean } = {},
): void => {
  if (!form || !form.isConnected) return
  const input = form.querySelector<HTMLInputElement>("input:not([type=hidden])")
  if (!input) return
  input.focus()
  if (options.select) input.select()
}
