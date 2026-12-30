/**
 * Files dragged from outside over the chats: the chat under the pointer takes
 * them (Mac `updateExternalDrop`). A chat's row lights up, a closed folder
 * opens when they rest on it, and anywhere else the drag is refused by the
 * window's own guard (`app/drop-guard.ts`), which goes by `preventDefault`.
 * Rows are dragged with pointer events (`reorder.ts`), so the two never meet.
 */

import type { RowKey } from "@inline/core-protocol"
import { transferFiles } from "@inline/composer"
import type { Dispose } from "@inline/reactive"
import { Timer, type Clock } from "@inline/ui"
import { carriesFiles } from "../composer/drop-target"

/** As long as the Finder waits by default, about. */
export const OPEN_FOLDER_AFTER_MS = 600

export type FileDropHost = {
  readonly keyAt: (target: EventTarget | null) => RowKey | undefined
  /** Whether that row is a chat that takes files. */
  readonly takes: (key: RowKey) => boolean
  /** Show what is in a folder. Nothing for any other row. */
  readonly openFolder: (key: RowKey) => void
  /** The chat that takes the files when they are let go now. */
  readonly over: (key: RowKey | undefined) => void
  readonly drop: (key: RowKey, files: readonly File[]) => void
  readonly clock: Clock
}

export const attachFileDrop = (list: HTMLElement, host: FileDropHost): Dispose => {
  const view = list.ownerDocument.defaultView
  const timer = new Timer(host.clock)
  let resting: RowKey | undefined
  const restOn = (key: RowKey | undefined) => {
    if (key === resting) return
    resting = key
    timer.stop()
    if (key !== undefined && !host.takes(key)) timer.start(OPEN_FOLDER_AFTER_MS, () => host.openFolder(key))
  }
  const leave = () => {
    restOn(undefined)
    host.over(undefined)
  }
  // It comes again and again while the files are over the list, so it follows a list that scrolls or changes too.
  const onOver = (event: DragEvent) => {
    if (!carriesFiles(event)) return
    const key = host.keyAt(event.target)
    const taken = key !== undefined && host.takes(key)
    restOn(key)
    host.over(taken ? key : undefined)
    if (!taken) return
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy"
  }
  const onLeave = (event: DragEvent) => {
    if (!(event.relatedTarget instanceof Node && list.contains(event.relatedTarget))) leave()
  }
  const onDrop = (event: DragEvent) => {
    leave()
    const key = carriesFiles(event) ? host.keyAt(event.target) : undefined
    if (key === undefined || !host.takes(key) || !event.dataTransfer) return
    event.preventDefault()
    const files = transferFiles(event.dataTransfer)
    if (files.length > 0) host.drop(key, files)
  }
  list.addEventListener("dragenter", onOver)
  list.addEventListener("dragover", onOver)
  list.addEventListener("dragleave", onLeave)
  list.addEventListener("drop", onDrop)
  // Cancelled with Escape, or the window losing focus.
  view?.addEventListener("dragend", leave)
  view?.addEventListener("blur", leave)
  return () => {
    list.removeEventListener("dragenter", onOver)
    list.removeEventListener("dragover", onOver)
    list.removeEventListener("dragleave", onLeave)
    list.removeEventListener("drop", onDrop)
    view?.removeEventListener("dragend", leave)
    view?.removeEventListener("blur", leave)
    leave()
  }
}
