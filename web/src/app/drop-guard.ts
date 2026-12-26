/**
 * A file or link dropped where nothing takes it: the browser would open it in
 * place of the app. Whoever does take one has said so by the time the event
 * reaches the window (`preventDefault`). Text keeps going into fields.
 */

const takesText = (target: EventTarget | null): boolean =>
  target instanceof Element && target.closest("input, textarea, [contenteditable]:not([contenteditable=false])") !== null

const guard = (event: DragEvent): void => {
  if (event.defaultPrevented) return
  const files = event.dataTransfer?.types.includes("Files") ?? false
  if (files ? event.target instanceof HTMLInputElement && event.target.type === "file" : takesText(event.target)) return
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = "none"
}

export const bindDropGuard = (window: Window): (() => void) => {
  window.addEventListener("dragover", guard)
  window.addEventListener("drop", guard)
  return () => {
    window.removeEventListener("dragover", guard)
    window.removeEventListener("drop", guard)
  }
}
