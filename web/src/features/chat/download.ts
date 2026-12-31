/**
 * Saving a message's file: a document row's Download, a file in chat info,
 * Save in a message's menu. The bytes come from the core's media layer
 * (`media` query, priority `opened`: the user asked, so no auto-download
 * limit), and the browser saves them from an object URL under a name made
 * safe by `downloadFileName` (bidirectional controls and path separators
 * removed). The file never comes from a URL a page could choose, and the
 * name is never the server's string unchecked.
 *
 * Framework-free; the DOM part (`saveBlob`) takes the document.
 */

import type { MediaContent, MediaResource, MessageRowId } from "@inline/core-protocol"
import type { ChatID, MessageID } from "@inline/ids"
import { effect, signal, type Dispose, type ReadSignal, type StoreClient } from "@inline/reactive"
import type { DownloadProgress, RowDownloads } from "../content/env"
import { downloadFileName } from "../content/file-name"

export type DownloadTarget = { readonly chatId: ChatID; readonly messageId: MessageID }

/** Why a download did not happen. */
export class DownloadFailed extends Error {
  constructor(readonly reason: "failed" | "aborted") {
    super(`Download ${reason}`)
    this.name = "DownloadFailed"
  }
}

export type FetchOptions = {
  readonly signal?: AbortSignal
  /** While the file is on its way; not called for one that is on the device. */
  readonly onProgress?: (progress: DownloadProgress) => void
}

/**
 * The message's file as a `Blob`, once the core has it. Subscribes to the
 * file with priority `opened` and resolves on `ready`, rejects on `failed`
 * or an abort; unsubscribes either way, but not from a file before `held`:
 * the blob is the core's own file, which may go once nobody holds it.
 */
export const messageFileBlob = (
  client: Pick<StoreClient, "subscribe">,
  target: DownloadTarget,
  options: FetchOptions & { readonly held?: Promise<unknown> } = {},
): Promise<Blob> =>
  new Promise<Blob>((resolve, reject) => {
    const { signal, onProgress, held } = options
    if (signal?.aborted) {
      reject(new DownloadFailed("aborted"))
      return
    }
    const handle = client.subscribe({
      kind: "media",
      media: { kind: "message", chatId: target.chatId, messageId: target.messageId },
      priority: "opened",
    })
    let done = false
    let stop: Dispose | undefined
    const finish = (until?: Promise<unknown>) => {
      done = true
      signal?.removeEventListener("abort", onAbort)
      // Released outside the effect's own run.
      queueMicrotask(() => {
        stop?.()
        if (until) void until.finally(() => handle.unsubscribe())
        else handle.unsubscribe()
      })
    }
    const onAbort = () => {
      if (done) return
      finish()
      reject(new DownloadFailed("aborted"))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    stop = effect(() => {
      const value = handle.resource.get() as MediaResource | undefined
      if (done || value?.kind !== "media") return
      if (value.state === "ready" && value.blob) {
        finish(held)
        resolve(value.blob)
      } else if (value.state === "failed") {
        finish()
        reject(new DownloadFailed("failed"))
      } else if (value.state === "queued" || value.state === "downloading") {
        onProgress?.({ received: value.receivedBytes ?? 0, total: value.totalBytes ?? 0 })
      }
    })
  })

/** The extension for a type the browser blob carries (`audio/ogg` → `ogg`); a short safe fallback otherwise. */
const extensionOf = (mimeType: string | undefined, fallback: string): string => {
  const subtype = mimeType?.split(";")[0]?.split("/")[1]?.toLowerCase()
  if (!subtype) return fallback
  const known: Record<string, string> = { jpeg: "jpg", quicktime: "mov", "x-m4a": "m4a", mpeg: "mp3", mp4: "mp4", webm: "webm", ogg: "ogg", png: "png" }
  return known[subtype] ?? (/^[a-z0-9]{1,5}$/.test(subtype) ? subtype : fallback)
}

/**
 * The suggested name for saving a message's media: a document keeps the
 * sender's name (made safe); a photo, video or voice message, which has no
 * name of its own, gets `photo-<message>.jpg` and the like.
 */
export const mediaFileName = (media: MediaContent, messageId: MessageID): string => {
  switch (media.kind) {
    case "document":
      return downloadFileName(media.document.fileName)
    case "photo":
      return `photo-${messageId}.${media.photo.format === "png" ? "png" : "jpg"}`
    case "video":
      return `video-${messageId}.mp4`
    case "voice":
      return `voice-${messageId}.${extensionOf(media.voice.mimeType, "ogg")}`
    default:
      return downloadFileName("")
  }
}

/** How long an object URL handed to the browser's download stays valid. */
export const DOWNLOAD_URL_LIFETIME_MS = 60_000

/**
 * Hand a blob to the browser's download under `name` (already made safe by
 * `downloadFileName`). An anchor with `download`, never navigation.
 */
export const saveBlob = (
  doc: Document,
  blob: Blob,
  name: string,
  urls: Pick<typeof URL, "createObjectURL" | "revokeObjectURL"> = URL,
  later: (fn: () => void, ms: number) => void = (fn, ms) => void setTimeout(fn, ms),
): void => {
  const url = urls.createObjectURL(blob)
  const anchor = doc.createElement("a")
  anchor.href = url
  anchor.download = name
  anchor.rel = "noopener"
  anchor.click()
  later(() => urls.revokeObjectURL(url), DOWNLOAD_URL_LIFETIME_MS)
}

/** Said when a file could not be saved. */
export const downloadFailedText = { title: "Couldn't download the file", description: "Check your connection and try again." } as const

export type FileDownloadsOptions = {
  readonly client: Pick<StoreClient, "subscribe">
  /** The message a row shows; undefined for a row still sending (no server ID: nothing to fetch). */
  readonly target: (rowId: MessageRowId) => DownloadTarget | undefined
  /** Hand the file to the browser. Default `saveBlob` on this page's document. */
  readonly save?: (blob: Blob, name: string) => void
  /** Default `setTimeout`. */
  readonly later?: (fn: () => void, ms: number) => void
  /** Say that it failed. */
  readonly toast?: (input: { readonly title: string; readonly description?: string; readonly tone?: "error" }) => void
}

type Running = { readonly abort: AbortController; readonly progress: ReadSignal<DownloadProgress | undefined> }

/**
 * The files being saved now, by the row they were asked from. One per
 * session: a download goes on when its chat is left, and shows wherever its
 * message does.
 */
export class FileDownloads implements RowDownloads {
  readonly #options: FileDownloadsOptions
  readonly #running = signal<ReadonlyMap<MessageRowId, Running>>(new Map())

  constructor(options: FileDownloadsOptions) {
    this.#options = options
  }

  progress(rowId: MessageRowId): DownloadProgress | undefined {
    return this.#running.get().get(rowId)?.progress.get()
  }

  /**
   * Fetch a row's file and save it, once however often it is asked for meanwhile. Settles when saved, canceled or
   * failed (which is said). `where`: the message, when its row may not be loaded.
   */
  async start(rowId: MessageRowId, media: MediaContent, where?: DownloadTarget): Promise<void> {
    const { client, save, toast } = this.#options
    const target = where ?? this.#options.target(rowId)
    if (!target || this.#running.peek().has(rowId)) return
    const abort = new AbortController()
    const progress = signal<DownloadProgress | undefined>(undefined)
    // The browser may still be reading it for as long as its URL lives.
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    this.#running.set(new Map(this.#running.peek()).set(rowId, { abort, progress }))
    try {
      const blob = await messageFileBlob(client, target, { signal: abort.signal, onProgress: (next) => progress.set(next), held })
      const name = mediaFileName(media, target.messageId)
      if (save) save(blob, name)
      else saveBlob(document, blob, name)
      ;(this.#options.later ?? setTimeout)(release, DOWNLOAD_URL_LIFETIME_MS)
    } catch {
      release()
      if (!abort.signal.aborted) toast?.({ ...downloadFailedText, tone: "error" })
    } finally {
      const running = new Map(this.#running.peek())
      running.delete(rowId)
      this.#running.set(running)
    }
  }

  cancel(rowId: MessageRowId): void {
    this.#running.peek().get(rowId)?.abort.abort()
  }

  dispose(): void {
    for (const { abort } of this.#running.peek().values()) abort.abort()
  }
}
