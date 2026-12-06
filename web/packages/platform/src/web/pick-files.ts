/**
 * Opening files with the system picker, as Telegram Web K does
 * (`helpers/files/requestFile.ts`): a detached `<input type="file">` appended
 * for the duration (Safari ignores a click on an input outside the
 * document), clicked from the user's gesture, and removed once it settles.
 *
 * Unlike `requestFile`, a dismissed dialog settles too: browsers fire
 * `cancel` on the input (Chromium 113, Safari 16.4, Firefox 91), so the
 * promise resolves with no files instead of hanging. Works in Electron's
 * renderer unchanged.
 */

/** The part of `HTMLInputElement` the picker uses (a test passes a stand-in). */
export type FileInputLike = {
  type: string
  accept: string
  multiple: boolean
  readonly files: ArrayLike<File> | null
  style: { display: string }
  addEventListener(type: "change" | "cancel", listener: () => void, options?: { once?: boolean }): void
  click(): void
  remove(): void
}

export type PickFilesDocument = {
  createElement(tag: "input"): FileInputLike
  readonly body: { append(node: FileInputLike): void } | null
}

export type PickFilesOptions = {
  /** `accept` attribute: "image/*", ".pdf,application/pdf". */
  readonly accept?: string
  readonly multiple?: boolean
}

/** Show the file picker; resolves with the chosen files, or none when dismissed. Call from a user gesture. */
export const pickFiles = (document: PickFilesDocument, options: PickFilesOptions = {}): Promise<File[]> => {
  const body = document.body
  if (!body) return Promise.resolve([])
  const input = document.createElement("input")
  input.type = "file"
  input.style.display = "none"
  if (options.accept) input.accept = options.accept
  input.multiple = options.multiple === true
  body.append(input)
  return new Promise<File[]>((resolve) => {
    let settled = false
    const settle = (files: File[]) => {
      if (settled) return
      settled = true
      input.remove()
      resolve(files)
    }
    input.addEventListener("change", () => settle(Array.from(input.files ?? [])), { once: true })
    input.addEventListener("cancel", () => settle([]), { once: true })
    input.click()
  })
}
