/**
 * Writing text to the clipboard, after Telegram Web K (`helpers/clipboard.ts`):
 * the async Clipboard API first, and where it is refused (Safari once the
 * click's activation was spent on an `await`, an insecure context, a frame
 * without the permission) a hidden `<textarea>`, selected and copied with
 * `execCommand("copy")`. Focus goes back where it was, so a copy from a
 * dialog or the composer does not move the caret.
 */

/** The parts of the page the fallback touches (a test passes stand-ins). */
export type ClipboardTextarea = {
  value: string
  style: { position: string; top: string; left: string; opacity: string }
  setAttribute(name: string, value: string): void
  focus(options?: { preventScroll?: boolean }): void
  select(): void
  remove(): void
}

export type ClipboardDocument = {
  createElement(tag: "textarea"): ClipboardTextarea
  readonly body: { appendChild(node: ClipboardTextarea): unknown } | null
  readonly activeElement: { focus?(options?: { preventScroll?: boolean }): void } | null
  execCommand(command: "copy"): boolean
}

export type ClipboardEnv = {
  readonly clipboard?: { writeText(text: string): Promise<void> }
  readonly document: ClipboardDocument
}

const copyWithTextarea = (document: ClipboardDocument, text: string): boolean => {
  const body = document.body
  if (!body) return false
  const previous = document.activeElement
  const area = document.createElement("textarea")
  area.value = text
  area.setAttribute("readonly", "")
  area.setAttribute("aria-hidden", "true")
  // Fixed at the corner: selecting it must not scroll the page.
  area.style.position = "fixed"
  area.style.top = "0"
  area.style.left = "0"
  area.style.opacity = "0"
  body.appendChild(area)
  let copied = false
  try {
    area.focus({ preventScroll: true })
    area.select()
    copied = document.execCommand("copy")
  } catch {
    copied = false
  } finally {
    area.remove()
    previous?.focus?.({ preventScroll: true })
  }
  return copied
}

/** Copy `text`; resolves true when it reached the clipboard. Call from a user gesture. */
export const writeClipboardText = async (env: ClipboardEnv, text: string): Promise<boolean> => {
  if (env.clipboard) {
    try {
      await env.clipboard.writeText(text)
      return true
    } catch {
      // Refused: the textarea route below.
    }
  }
  return copyWithTextarea(env.document, text)
}
