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
  readonly clipboard?: { writeText(text: string): Promise<void>; write?(items: unknown[]): Promise<void> }
  readonly ClipboardItem?: ClipboardImageEnv["ClipboardItem"]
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

/**
 * Copy `text`, and `html` for apps that take formatting; resolves true when the text reached the clipboard. Call from
 * a user gesture. A text that has yet to come is promised to the clipboard inside the gesture, as Safari needs; false
 * when it never comes.
 */
export const writeClipboardText = async (env: ClipboardEnv, content: string | Promise<string>, html?: string): Promise<boolean> => {
  if (typeof content !== "string" && env.clipboard?.write && env.ClipboardItem) {
    const blob = content.then((text) => new Blob([text], { type: "text/plain" }))
    blob.catch(() => {})
    try {
      await env.clipboard.write([new env.ClipboardItem({ "text/plain": blob })])
      return true
    } catch {
      // Refused, or it did not come: seen below.
    }
  }
  let text: string
  try {
    text = await content
  } catch {
    return false
  }
  if (html && env.clipboard?.write && env.ClipboardItem) {
    const blob = (type: string, content: string) => new Blob([content], { type })
    try {
      await env.clipboard.write([new env.ClipboardItem({ "text/plain": blob("text/plain", text), "text/html": blob("text/html", html) })])
      return true
    } catch {
      // Refused: the text alone.
    }
  }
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

/**
 * The parts of the async Clipboard API an image copy needs. `ClipboardItem`
 * takes a promised blob so the write can start inside the click (Safari
 * writes only within the gesture that asked, and the bytes come later).
 */
export type ClipboardImageEnv = {
  readonly clipboard?: { write(items: unknown[]): Promise<void> }
  readonly ClipboardItem?: {
    new (items: Record<string, Promise<Blob> | Blob>): unknown
    supports?(type: string): boolean
  }
}

/** True where an image can be put on the clipboard (`image/png`, the one type every browser takes). */
export const canWriteClipboardImage = (env: ClipboardImageEnv): boolean =>
  !!(env.ClipboardItem && env.clipboard?.write && (!env.ClipboardItem.supports || env.ClipboardItem.supports("image/png")))

/**
 * Copy an image (Telegram Web K `writeClipboardItem`): the write starts at
 * once with `png` promised, so call it synchronously from the click. `png`
 * must resolve to an `image/png` blob (`toPngBlob`). Resolves true when it
 * reached the clipboard; false where it cannot be written or was refused.
 */
export const writeClipboardImage = async (env: ClipboardImageEnv, png: Promise<Blob>): Promise<boolean> => {
  if (!canWriteClipboardImage(env) || !env.ClipboardItem || !env.clipboard) {
    png.catch(() => {})
    return false
  }
  try {
    await env.clipboard.write([new env.ClipboardItem({ "image/png": png })])
    return true
  } catch {
    return false
  }
}

/** The parts of the page a PNG conversion uses (a test passes stand-ins). */
export type PngEnv = {
  createImageBitmap(blob: Blob): Promise<{ readonly width: number; readonly height: number; close?(): void }>
  /** A canvas of this size that can draw the bitmap and encode PNG (`OffscreenCanvas`). */
  canvas(
    width: number,
    height: number,
  ): {
    getContext(kind: "2d"): { drawImage(image: unknown, x: number, y: number): void } | null
    convertToBlob(options: { type: "image/png" }): Promise<Blob>
  }
}

/** The page's own: `createImageBitmap` and `OffscreenCanvas`. */
export const pagePngEnv = (): PngEnv => ({
  createImageBitmap: (blob) => createImageBitmap(blob),
  canvas: (width, height) => new OffscreenCanvas(width, height) as unknown as ReturnType<PngEnv["canvas"]>,
})

/** `blob` as `image/png`: as it is when it already is one, else decoded and drawn on a canvas. */
export const toPngBlob = async (blob: Blob, env: PngEnv = pagePngEnv()): Promise<Blob> => {
  if (blob.type === "image/png") return blob
  const bitmap = await env.createImageBitmap(blob)
  try {
    const canvas = env.canvas(bitmap.width, bitmap.height)
    const context = canvas.getContext("2d")
    if (!context) throw new Error("No 2D context")
    context.drawImage(bitmap, 0, 0)
    return await canvas.convertToBlob({ type: "image/png" })
  } finally {
    bitmap.close?.()
  }
}
