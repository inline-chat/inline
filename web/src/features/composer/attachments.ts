/**
 * Attachments in the composer: files pasted, dropped or picked, shown in a
 * strip above the editor until they are sent. Framework-free.
 *
 * - **Durable at once.** Each file is handed to the core with `attachFile`
 *   the moment it is added: the core stages its bytes and starts the upload,
 *   so nothing waits for Send and nothing lives only in memory
 *   (timeline-and-composer.md, "Durability"). Removing one posts
 *   `discardAttachment`.
 * - **Kept with the draft.** Each is attached for its chat, so the core has it
 *   until it is sent or removed. The strip follows what the core lists
 *   (`waitingFiles`, `keep`): after a reload the files are back, and with the
 *   chat open in two windows both show the same ones, until one sends them.
 * - **Progress** comes from the attachment's own `media` subscription
 *   (`{ kind: "attachment" }`): its info, then its upload.
 * - **Send** posts one `sendMedia` per attachment, the Mac way
 *   (`GlassComposeAppKit.send`, `mediaSendIntents`): the text, entities and
 *   reply go on the first; each with its optimistic row
 *   (`optimisticMediaRow`), so the rows have their final size at once. The
 *   composer clears only after the core accepted the first (which carries
 *   the text); attachments the core refused stay in the strip.
 * - **Limits.** The server takes at most 500 MB a file (`MAX_FILE_SIZE`; the
 *   Mac's `MediaUploadLimits` for video and documents; photos are compressed
 *   by the core before the 40 MB photo limit applies). Empty files are
 *   refused. As on the Mac, any number of files.
 * - **Thumbnails** of raster images are object URLs of the file itself (after
 *   a reload, of the bytes the core kept),
 *   revoked when the attachment leaves the strip or the model is disposed.
 *   Never for SVG or other types (`isPreviewableImage`).
 */

import { formatFileSize } from "@inline/chat-ui"
import { FOLDER_TYPE, type SendOutcome, type SendRequest } from "@inline/composer"
import {
  ATTACHMENT_PREVIEW_MAX_BYTES,
  ATTACHMENT_THUMBNAIL_MAX_BYTES,
  type AttachmentId,
  type AttachmentInfo,
  type Entity,
  type Intent,
  type IntentResult,
  type MessageRow,
  newClientKey,
  type QueryDescriptor,
  type ResourceValue,
  type TxId,
  type WaitingFile,
  type WaitingFilesResource,
} from "@inline/core-protocol"
import { albumGroupIds, mediaSendIntents, newAttachmentId, optimisticMediaRow } from "@inline/core-protocol/media-sends"
import type { ChatID, UserID } from "@inline/ids"
import {
  batch,
  type Clock,
  computed,
  type Dispose,
  effect,
  type OptimisticRow,
  type ReadSignal,
  signal,
  untracked,
} from "@inline/reactive"
import { type BlobUrlApi, browserBlobUrls, isPreviewableImage } from "../media/object-urls"
import {
  ATTACHMENT_PROBE_TIMEOUT_MS,
  type AttachmentProbe,
  type AttachmentProber,
  browserAttachmentProber,
  serialProber,
} from "./attachment-probe"
import type { ComposerModelOptions } from "./model"
import { sendErrorText } from "./text"

/** The server's per-file limit (`server/src/config.ts` `MAX_FILE_SIZE`; Mac `MediaUploadLimits` for video and documents). */
export const MAX_ATTACHMENT_BYTES = 500_000_000
/** How long Send waits for the core to describe an attachment it staged. */
export const ATTACHMENT_INFO_TIMEOUT_MS = 15_000

export type AttachmentStatus =
  /** Handed to the core; its bytes are being staged (photos are measured and compressed first). */
  | { readonly phase: "staging" }
  | { readonly phase: "uploading"; readonly fraction: number }
  | { readonly phase: "uploaded" }
  | { readonly phase: "failed"; readonly message: string }

export type PendingAttachment = {
  readonly id: AttachmentId
  readonly fileName: string
  readonly mimeType: string
  readonly size: number
  /** "2.4 MB" (`chat-ui` `formatFileSize`). */
  readonly sizeText: string
  /** How the strip draws it: a picture, a video, or a file row. */
  readonly kind: "image" | "video" | "file"
  /** A raster image's own bytes as an object URL; undefined for everything else. One the core kept has it a moment later. */
  readonly thumbnailUrl: ReadSignal<string | undefined>
  /** A video's poster frame as an object URL, once the probe made one. */
  readonly posterUrl: ReadSignal<string | undefined>
  readonly status: ReadSignal<AttachmentStatus>
}

/** The part of the store client attachments use (`StoreClient` fits). */
export type AttachmentsClient = {
  subscribe(query: QueryDescriptor): { readonly resource: ReadSignal<ResourceValue | undefined>; unsubscribe(): void }
  /** The store client's `intent`: its handle carries the transaction ID (`tx`) the optimistic row is stamped with. */
  intent(intent: Intent, optimistic?: readonly OptimisticRow[]): PromiseLike<IntentResult> & { readonly tx: TxId }
  /** The optimistic rows go in right after the intent, under its `tx`, as `ChatModel.send` installs a text row. */
  readonly store: { addOverlay(tx: TxId, rows: readonly OptimisticRow[]): void }
}

export type ComposerAttachmentsOptions = {
  readonly client: AttachmentsClient
  readonly chatId: ChatID
  /** The viewer: the optimistic rows' sender. */
  readonly userId: UserID
  readonly urls?: BlobUrlApi
  /** `now()` in milliseconds (message dates), and the timer for the info wait. */
  readonly clock?: Pick<Clock, "now" | "setTimeout" | "clearTimeout">
  readonly newAttachmentId?: () => AttachmentId
  readonly newClientKey?: () => string
  /**
   * Where the optimistic rows go: name the chat window so each row appears at
   * its end (`appendTo`), as the chat model does for text. Default: the rows
   * alone (the core's patch places them a frame later).
   */
  readonly placeRows?: (row: MessageRow) => OptimisticRow
  readonly infoTimeoutMs?: number
  readonly locale?: string
  /**
   * Measures videos and makes their tiny preview and poster before
   * `attachFile` (`attachment-probe.ts`); the core does the same for photos.
   * Default: the browser's, one file at a time. `false`: hand files over at
   * once with no hints.
   */
  readonly prober?: AttachmentProber | false
  /** How long `attachFile` waits for a probe. Default `ATTACHMENT_PROBE_TIMEOUT_MS`. */
  readonly probeTimeoutMs?: number
}

/** What the chat pane reports while sent attachments upload (`createComposeReporter().beginActivity`). */
export type UploadActivity = "uploadingPhoto" | "uploadingVideo" | "uploadingDocument"

/** A send whose caller wants to know when its messages are in the list, which is after the core described each file. */
export type AttachmentSendRequest = SendRequest & {
  /** Makes the chat they go to, once every file is ready, when these are not a chat's own (New Thread's). */
  readonly to?: () => Promise<ChatID | Extract<SendOutcome, { status: "rejected" }>>
  /** The rows were just added (the pane brings the list to them, as after a text send). Not called when nothing was sent. */
  readonly onShown?: () => void
}

export type ComposerAttachments = {
  readonly chatId: ChatID
  /** In the order added. */
  readonly items: ReadSignal<readonly PendingAttachment[]>
  readonly hasAttachments: ReadSignal<boolean>
  /** Why something was refused or not sent, in words; null when there is nothing to say. */
  readonly notice: ReadSignal<string | null>
  /**
   * The strongest upload of a sent attachment still running (video, then
   * photo, then file), or null: what "Mo is sending a photo" says to the
   * others. Attachments only sitting in the strip are not reported.
   */
  readonly activity: ReadSignal<UploadActivity | null>
  /** Files pasted, dropped or picked. Refused ones are named in `notice`. */
  add(files: readonly Blob[]): void
  /** The strip's remove control: forget it here and in the core. */
  remove(id: AttachmentId): void
  /** A failed attachment: hand its file to the core again. */
  retry(id: AttachmentId): void
  dismissNotice(): void
  /** Send the attachments with the composer's text as the caption of the first. */
  send(request: AttachmentSendRequest): Promise<SendOutcome>
  /** The composer's `send`: attachments go through `send`, anything else (text, edits) to `textSend`. */
  wrapSend(textSend: (request: SendRequest) => Promise<SendOutcome> | SendOutcome): (request: AttachmentSendRequest) => Promise<SendOutcome>
  /** Release what the strip holds here (URLs, subscriptions). The core keeps the attachments. */
  dispose(): void
  /** Discard every attachment in the core too (the user cleared the composer, or left the chat for good). */
  discardAll(): void
}

/**
 * A file on its way to another chat's composer. With an ID the core has it, and only its place changes. With
 * `clientKey` too, a send of it was never answered and may have gone out: it goes on under the same IDs, by which
 * the core and the server know a second send as the same message.
 */
export type HandedFile = { readonly file: Blob; readonly id?: AttachmentId; readonly clientKey?: string }

/** One chat's among the session's (`AttachmentDrafts`). */
export type DraftAttachments = ComposerAttachments & {
  /** Let the files that wait here go to `take`. Those being sent stay for the answer, and go only if the core refused them. */
  handOver(take: (files: readonly HandedFile[]) => void): void
  /** Files another chat let go. They were taken there: none is refused. */
  receive(files: readonly HandedFile[]): void
  /** What the core has waiting in this chat now, in its order: also from before a reload, and from another window. */
  keep(files: readonly WaitingFile[]): void
  /** Whether some file is only here yet: the core has not taken it. */
  readonly unsaved: boolean
}

/** Words for the reasons `send` rejects with that the composer's own `sendErrorText` does not know. */
export const attachmentSendErrorText = (reason: string): string | null => {
  switch (reason) {
    case "attachmentFailed":
      return "An attachment couldn’t be added. Remove it or try again; your message is still here."
    case "attachmentNotReady":
      return "An attachment isn’t ready yet. Try again in a moment; your message is still here."
    default:
      return null
  }
}

const fileNameOf = (file: Blob): string => {
  const name = (file as { name?: unknown }).name
  return typeof name === "string" && name.trim() !== "" ? name : "file"
}

const kindOf = (mimeType: string): PendingAttachment["kind"] =>
  isPreviewableImage(mimeType) ? "image" : mimeType.startsWith("video/") ? "video" : "file"

const quoted = (name: string) => `“${name}”`

const megabytes = (bytes: number) => `${Math.floor(bytes / 1_000_000)} MB`

const attachRejectionText = (reason: string | undefined): string => {
  switch (reason) {
    case "storageFull":
      return "Not enough storage on this device to attach this file."
    case "invalid":
    case "unsupported":
      return "This file can’t be attached."
    case "notSignedIn":
      return "Sign in again to attach files."
    default:
      return "Couldn’t attach this file. Try again."
  }
}

type Item = {
  readonly view: PendingAttachment
  /** Undefined for a moment for one the core kept: its bytes are read. */
  file: Blob | undefined
  readonly position: number
  /** The core listed it: when it no longer does, it was sent or removed elsewhere. */
  listed: boolean
  readonly status: ReturnType<typeof signal<AttachmentStatus>>
  readonly info: ReturnType<typeof signal<AttachmentInfo | undefined>>
  /** The `attachFile` result: staged, refused, or still open. */
  attach: "pending" | "staged" | "failed"
  attachMessage: string | undefined
  attached: Promise<void>
  handle: { readonly resource: ReadSignal<ResourceValue | undefined>; unsubscribe(): void } | undefined
  stop: Dispose | undefined
  clientKey: string | undefined
  released: boolean
  /** A send of it was not answered: it may have gone out. */
  unanswered: boolean
  /** `attachFile` was posted (a probe may hold it back a moment). */
  posted: boolean
  /** Sent, its upload still running: it reports activity until the upload ends. */
  sending: boolean
  thumbnailRevoked: boolean
  readonly thumbnail: ReturnType<typeof signal<string | undefined>>
  readonly poster: ReturnType<typeof signal<string | undefined>>
}

const sameStatus = (a: AttachmentStatus, b: AttachmentStatus) =>
  a.phase === b.phase &&
  (a.phase !== "uploading" || a.fraction === (b as { fraction: number }).fraction) &&
  (a.phase !== "failed" || a.message === (b as { message: string }).message)

const activityRank: Record<UploadActivity, number> = { uploadingVideo: 3, uploadingPhoto: 2, uploadingDocument: 1 }

/** The `attachFile` fields a video's probe gives: size, length, preview and poster. */
const attachHints = (
  hints: AttachmentProbe | undefined,
): { width?: number; height?: number; duration?: number; preview?: Uint8Array; thumbnail?: Blob } => {
  if (!hints) return {}
  const sized = hints.width !== undefined && hints.height !== undefined && hints.width > 0 && hints.height > 0
  return {
    ...(sized ? { width: hints.width!, height: hints.height! } : {}),
    ...(hints.duration !== undefined ? { duration: hints.duration } : {}),
    ...(hints.preview && hints.preview.byteLength <= ATTACHMENT_PREVIEW_MAX_BYTES ? { preview: hints.preview } : {}),
    ...(hints.poster && hints.poster.size <= ATTACHMENT_THUMBNAIL_MAX_BYTES ? { thumbnail: hints.poster } : {}),
  }
}

let sharedProber: AttachmentProber | undefined
/** The page's one browser prober: one decode at a time across every chat. */
const sharedBrowserProber = (): AttachmentProber => (sharedProber ??= serialProber(browserAttachmentProber))

/**
 * Report `activity` through the chat's compose reporter (`features/typing`
 * `createComposeReporter`): begins on a change to a kind, ends when it
 * clears. Returns the dispose (which ends a running activity).
 *
 *     const stop = followUploadActivity(attachments.activity, reporter)
 */
export const followUploadActivity = (
  activity: ReadSignal<UploadActivity | null>,
  reporter: { beginActivity(kind: UploadActivity): () => void },
): Dispose => {
  let end: (() => void) | undefined
  let current: UploadActivity | null = null
  const stop = effect(() => {
    const next = activity.get()
    untracked(() => {
      if (next === current) return
      end?.()
      end = undefined
      current = next
      if (next) end = reporter.beginActivity(next)
    })
  })
  return () => {
    stop()
    end?.()
    end = undefined
    current = null
  }
}

const accepted = (result: IntentResult | undefined) => result?.status === "accepted" || result?.status === "confirmed"

export const createComposerAttachments = (options: ComposerAttachmentsOptions): DraftAttachments => {
  const { client, chatId } = options
  const urls = options.urls ?? browserBlobUrls
  const clock = options.clock ?? {
    now: () => Date.now(),
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  }
  const makeId = options.newAttachmentId ?? newAttachmentId
  const makeClientKey = options.newClientKey ?? (() => newClientKey())
  const placeRows = options.placeRows ?? ((row: MessageRow) => ({ row }))
  const infoTimeoutMs = options.infoTimeoutMs ?? ATTACHMENT_INFO_TIMEOUT_MS
  const prober = options.prober === undefined ? sharedBrowserProber() : options.prober
  const probeTimeoutMs = options.probeTimeoutMs ?? ATTACHMENT_PROBE_TIMEOUT_MS

  const items = signal<readonly Item[]>([])
  /** Sent attachments whose upload is still running (activity only). */
  const uploading = signal<readonly Item[]>([])
  const views = computed<readonly PendingAttachment[]>(() => items.get().map((item) => item.view))
  const hasAttachments = computed(() => items.get().length > 0)
  const notice = signal<string | null>(null)
  /** Files that left this strip. The core may list one a moment longer. */
  const left = new Set<AttachmentId>()
  /** What the core listed last. */
  let kept: readonly WaitingFile[] | undefined
  const nextPosition = () => Math.max(0, ...items.peek().map((item) => item.position)) + 1
  let disposed = false

  // -------------------------------------------------------------------------
  // One attachment

  const updateStatus = (item: Item, resource: ResourceValue | undefined) => {
    if (item.released) return
    const media = resource?.kind === "media" ? resource : undefined
    batch(() => {
      if (media?.attachment) item.info.set(media.attachment)
      if (media?.blob && !item.file) {
        item.file = new File([media.blob], item.view.fileName, { type: item.view.mimeType })
        showPicture(item, item.file)
      }
      if (item.attach === "failed") {
        item.status.set({ phase: "failed", message: item.attachMessage ?? attachRejectionText(undefined) })
        return
      }
      const upload = media?.upload
      if (upload?.state === "failed" || upload?.state === "canceled") {
        item.status.set({ phase: "failed", message: "Couldn’t upload. Try again." })
      } else if (upload?.state === "complete" || upload?.state === "processing") {
        item.status.set({ phase: "uploaded" })
      } else if (upload && upload.totalBytes > 0) {
        item.status.set({ phase: "uploading", fraction: Math.min(1, upload.sentBytes / upload.totalBytes) })
      } else {
        item.status.set({ phase: "staging" })
      }
    })
    if (item.sending) {
      const phase = item.status.peek().phase
      if (phase === "uploaded" || phase === "failed") finishSending(item)
    }
  }

  const finishSending = (item: Item) => {
    if (!item.sending) return
    item.sending = false
    uploading.set(uploading.peek().filter((candidate) => candidate !== item))
    release(item, false)
  }

  /** A picture of a file the core kept: the image, or a video's first frame. */
  const showPicture = (item: Item, file: Blob) => {
    if (item.thumbnailRevoked) return
    if (item.view.kind === "image") item.thumbnail.set(urls.create(file))
    else if (item.view.kind === "video" && prober) {
      void probe(file, prober).then(({ poster }) => {
        if (poster && !item.thumbnailRevoked) item.poster.set(urls.create(poster))
      })
    }
  }

  /** Measure and preview a video, bounded; `{}` when it cannot. */
  const probe = (file: Blob, prober: AttachmentProber): Promise<AttachmentProbe> => {
    return new Promise<AttachmentProbe>((resolve) => {
      let settled = false
      const done = (value: AttachmentProbe) => {
        if (settled) return
        settled = true
        clock.clearTimeout(timer)
        resolve(value)
      }
      const timer = clock.setTimeout(() => done({}), probeTimeoutMs)
      // A task later: the strip shows the attachment before any decoding starts.
      clock.setTimeout(() => {
        if (settled) return
        prober(file).then(done, () => done({}))
      }, 0)
    })
  }

  const newItem = (id: AttachmentId, file: Blob | undefined, about: { fileName: string; mimeType: string; size: number; position: number }): Item => {
    const { fileName, mimeType, size, position } = about
    const kind = kindOf(mimeType)
    const status = signal<AttachmentStatus>({ phase: "staging" }, { equals: sameStatus })
    const thumbnail = signal<string | undefined>(file && kind === "image" ? urls.create(file) : undefined)
    const poster = signal<string | undefined>(undefined)
    const view: PendingAttachment = {
      id,
      fileName,
      mimeType,
      size,
      sizeText: formatFileSize(size, options.locale),
      kind,
      thumbnailUrl: thumbnail,
      posterUrl: poster,
      status,
    }
    return {
      view,
      file,
      position,
      listed: false,
      status,
      info: signal<AttachmentInfo | undefined>(undefined),
      attach: "pending",
      attachMessage: undefined,
      attached: Promise.resolve(),
      handle: undefined,
      stop: undefined,
      clientKey: undefined,
      released: false,
      unanswered: false,
      posted: false,
      sending: false,
      thumbnailRevoked: false,
      thumbnail,
      poster,
    }
  }

  /** Follow what the core says of it. */
  const watch = (item: Item) => {
    const handle = client.subscribe({ kind: "media", media: { kind: "attachment", attachmentId: item.view.id } })
    item.handle = handle
    item.stop = untracked(() =>
      effect(() => {
        const value = handle.resource.get()
        untracked(() => updateStatus(item, value))
      }),
    )
    return handle
  }

  /** One the core has already. */
  const adopt = (kept: WaitingFile): Item => {
    const { fileName, mimeType, size } = kept.info
    const item = newItem(kept.id, undefined, { fileName, mimeType, size, position: kept.position })
    item.attach = "staged"
    item.posted = true
    item.listed = true
    item.info.set(kept.info)
    watch(item)
    return item
  }

  const start = (file: Blob, id: AttachmentId, position: number): Item => {
    const fileName = fileNameOf(file)
    const mimeType = file.type || "application/octet-stream"
    const item = newItem(id, file, { fileName, mimeType, size: file.size, position })
    left.delete(id)
    const { kind } = item.view
    const handle = watch(item)
    const post = (hints: AttachmentProbe | undefined) => {
      if (item.released) return Promise.resolve(undefined)
      item.posted = true
      if (hints?.poster && !item.thumbnailRevoked) item.poster.set(urls.create(hints.poster))
      return Promise.resolve(client.intent({ kind: "attachFile", attachmentId: id, file, fileName, mimeType, chatId, position, ...attachHints(hints) }))
    }
    // Everything goes at once, but a video after a short, bounded probe.
    const posted = prober && kind === "video" ? probe(file, prober).then(post) : post(undefined)
    item.attached = posted.then(
      (result) => {
        if (item.released || !result) return
        if (accepted(result)) item.attach = "staged"
        else {
          item.attach = "failed"
          item.attachMessage = attachRejectionText(result.status === "uncertain" ? undefined : result.reason)
        }
        updateStatus(item, handle.resource.peek())
      },
      () => {
        if (item.released) return
        item.attach = "failed"
        item.attachMessage = attachRejectionText(undefined)
        updateStatus(item, handle.resource.peek())
      },
    )
    return item
  }

  /** The strip's object URLs for an item (its image, a video's poster), once. */
  const revokeThumbnails = (item: Item) => {
    if (item.thumbnailRevoked) return
    item.thumbnailRevoked = true
    const thumbnailUrl = item.thumbnail.peek()
    if (thumbnailUrl !== undefined) urls.revoke(thumbnailUrl)
    const posterUrl = item.poster.peek()
    if (posterUrl !== undefined) urls.revoke(posterUrl)
  }

  /** Stop following it here. With `discard`, the core forgets it too (after its `attachFile` settled, and `after`). */
  const release = (item: Item, discard: boolean, after?: Promise<unknown>) => {
    if (item.released) return
    item.released = true
    left.add(item.view.id)
    item.stop?.()
    item.handle?.unsubscribe()
    revokeThumbnails(item)
    if (discard) {
      const id = item.view.id
      void item.attached
        .then(() => after)
        .then(() => (item.posted ? client.intent({ kind: "discardAttachment", attachmentId: id }) : undefined))
        .then(undefined, () => undefined)
    }
  }

  // -------------------------------------------------------------------------
  // Commands

  const add = (files: readonly Blob[]) => {
    if (disposed || files.length === 0) return
    const tooLarge: string[] = []
    const empty: string[] = []
    let folders = false
    const added: Item[] = []
    for (const file of files) {
      const name = fileNameOf(file)
      if (file.type === FOLDER_TYPE) folders = true
      else if (file.size === 0) empty.push(name)
      else if (file.size > MAX_ATTACHMENT_BYTES) tooLarge.push(name)
      else added.push(start(file, makeId(), nextPosition() + added.length))
    }
    const notes: string[] = []
    if (tooLarge.length === 1) notes.push(`${quoted(tooLarge[0]!)} is too large. The upload limit is ${megabytes(MAX_ATTACHMENT_BYTES)}.`)
    else if (tooLarge.length > 1) notes.push(`${tooLarge.length} files are too large. The upload limit is ${megabytes(MAX_ATTACHMENT_BYTES)}.`)
    if (empty.length === 1) notes.push(`${quoted(empty[0]!)} is empty.`)
    else if (empty.length > 1) notes.push(`${empty.length} files are empty.`)
    if (folders) notes.push("Folders can’t be attached. Drop the files inside instead.")
    batch(() => {
      notice.set(notes.length > 0 ? notes.join(" ") : null)
      if (added.length > 0) items.set([...items.peek(), ...added])
    })
  }

  const remove = (id: AttachmentId) => {
    const list = items.peek()
    const item = list.find((candidate) => candidate.view.id === id)
    if (!item) return
    items.set(list.filter((candidate) => candidate !== item))
    release(item, true)
  }

  const retry = (id: AttachmentId) => {
    if (disposed) return
    const list = items.peek()
    const index = list.findIndex((candidate) => candidate.view.id === id)
    const item = list[index]
    if (!item?.file || item.status.peek().phase !== "failed") return
    const next = start(item.file, makeId(), item.position)
    // One the core kept is read from the core's copy: that goes only once the new one has its own.
    release(item, true, item.listed ? next.attached : undefined)
    items.set(list.map((candidate, at) => (at === index ? next : candidate)))
  }

  /** The info the core made for a staged attachment (needed for its optimistic row). */
  const infoOf = (item: Item): Promise<AttachmentInfo> =>
    new Promise((resolve, reject) => {
      let settled = false
      let stop: Dispose | undefined
      const timer = clock.setTimeout(() => finish(() => reject(new Error("attachmentNotReady"))), infoTimeoutMs)
      const finish = (fn: () => void) => {
        if (settled) return
        settled = true
        clock.clearTimeout(timer)
        queueMicrotask(() => stop?.())
        fn()
      }
      stop = untracked(() =>
        effect(() => {
          const info = item.info.get()
          const status = item.status.get()
          untracked(() => {
            if (status.phase === "failed" && item.attach === "failed") finish(() => reject(new Error("attachmentFailed")))
            else if (info && item.attach === "staged") finish(() => resolve(info))
          })
        }),
      )
    })

  /** The send on its way, until its answer. */
  let sending: Promise<SendOutcome> | undefined

  const send = (request: AttachmentSendRequest): Promise<SendOutcome> => {
    const sent = sendNow(request).finally(() => {
      if (sending === sent) sending = undefined
      if (!sending && kept) follow(kept)
    })
    return (sending = sent)
  }

  const sendNow = async (request: AttachmentSendRequest): Promise<SendOutcome> => {
    const batchItems = [...items.peek()]
    if (batchItems.length === 0) return { status: "rejected", reason: "invalid" }
    if (batchItems.some((item) => item.attach === "failed")) return { status: "rejected", reason: "attachmentFailed" }
    await Promise.all(batchItems.map((item) => item.attached))
    if (disposed) return { status: "rejected", reason: "unavailable" }
    if (batchItems.some((item) => item.attach === "failed")) return { status: "rejected", reason: "attachmentFailed" }
    let infos: AttachmentInfo[]
    try {
      infos = await Promise.all(batchItems.map(infoOf))
    } catch (error) {
      const reason = error instanceof Error && error.message === "attachmentFailed" ? "attachmentFailed" : "attachmentNotReady"
      return { status: "rejected", reason }
    }
    const into = request.to ? await request.to() : chatId
    if (typeof into !== "string") return into
    if (disposed) return { status: "rejected", reason: "unavailable" }
    for (const item of batchItems) item.clientKey ??= makeClientKey()
    const date = Math.floor(clock.now() / 1000)
    const groupIds = albumGroupIds(infos.map((info) => info.kind))
    const intents = mediaSendIntents({
      chatId: into,
      ...(request.text ? { text: request.text } : {}),
      ...(request.entities.length > 0 ? { entities: request.entities as Entity[] } : {}),
      ...(request.replyTo ? { replyToMessageId: request.replyTo.messageId } : {}),
      date,
      // The first send's commit consumes the draft (the sidebar's "Draft:" goes with it), as for text.
      ...(request.keepDraft ? {} : { draftRevision: request.revision }),
      ...(request.silent ? { silent: true } : {}),
      // Photos and videos sent together go as albums, as on the Mac.
      attachments: batchItems.map((item, index) => {
        const groupedId = groupIds[index]
        return { attachmentId: item.view.id, clientKey: item.clientKey!, ...(groupedId ? { groupedId } : {}) }
      }),
    })
    // Posted in order, in one task: the core accepts (and sends) them in this order. Each optimistic
    // row carries its intent's `tx`, the same row the core shows while the send is in the outbox
    // (`MessageRow.tx`), so a reload or a leader handoff does not show it twice.
    const pending = intents.map((intent, index) => {
      const handle = client.intent(intent)
      const row = optimisticMediaRow(intent, infos[index]!, options.userId, date, handle.tx)
      client.store.addOverlay(handle.tx, [placeRows(row)])
      return Promise.resolve(handle).then(
        (result) => result,
        () => undefined,
      )
    })
    request.onShown?.()
    const results = await Promise.all(pending)
    const sent = batchItems.filter((_, index) => accepted(results[index]))
    // The list that lacks them may come after this answer.
    for (const item of sent) left.add(item.view.id)
    for (const [index, item] of batchItems.entries()) item.unanswered = results[index] === undefined || results[index].status === "uncertain"
    const kept = batchItems.length - sent.length
    batch(() => {
      if (accepted(results[0])) notice.set(null)
      if (sent.length > 0) items.set(items.peek().filter((item) => !sent.includes(item)))
      if (kept > 0 && accepted(results[0])) {
        notice.set(kept === 1 ? "1 attachment couldn’t be sent. It is still here." : `${kept} attachments couldn’t be sent. They are still here.`)
      }
    })
    // Sent attachments still uploading report activity until their upload ends.
    const stillUploading: Item[] = []
    for (const item of sent) {
      const phase = item.status.peek().phase
      if (phase === "staging" || phase === "uploading") {
        item.sending = true
        stillUploading.push(item)
        // Off the strip: its thumbnail goes now; the subscription stays for the activity.
        revokeThumbnails(item)
      } else release(item, false)
    }
    if (stillUploading.length > 0) uploading.set([...uploading.peek(), ...stillUploading])
    const first = results[0]
    if (accepted(first)) return { status: "accepted" }
    return { status: "rejected", reason: first?.status === "uncertain" ? "uncertain" : (first?.reason ?? "unavailable") }
  }

  const discardAll = () => {
    const list = items.peek()
    items.set([])
    for (const item of list) release(item, true)
  }

  const activity = computed<UploadActivity | null>(() => {
    let best: UploadActivity | null = null
    for (const item of uploading.get()) {
      const next: UploadActivity =
        item.view.kind === "video" ? "uploadingVideo" : item.view.kind === "image" ? "uploadingPhoto" : "uploadingDocument"
      if (best === null || activityRank[next] > activityRank[best]) best = next
    }
    return best
  })

  /** The strip shows what the core has waiting here, and what is on its way there. */
  const follow = (files: readonly WaitingFile[]) => {
    kept = files
    // One being sent is in no list any more, and stays for the answer.
    if (disposed || sending) return
    const listed = new Set(files.map((file) => file.id))
    const current = items.peek()
    for (const item of current) {
      if (!listed.has(item.view.id)) continue
      item.listed = true
      // The answer was lost, and the core has it.
      if (item.attach !== "failed") continue
      item.attach = "staged"
      updateStatus(item, item.handle?.resource.peek())
    }
    // Sent or removed in another window. One whose send had no answer stays: a second try is the same message.
    const gone = current.filter((item) => item.listed && !item.unanswered && !listed.has(item.view.id))
    const added = files.filter((file) => !left.has(file.id) && !current.some((item) => item.view.id === file.id)).map(adopt)
    if (gone.length === 0 && added.length === 0) return
    items.set([...current.filter((item) => !gone.includes(item)), ...added].sort((a, b) => a.position - b.position))
    for (const item of gone) release(item, false)
  }

  return {
    chatId,
    items: views,
    hasAttachments,
    notice,
    activity,
    add,
    remove,
    retry,
    dismissNotice: () => notice.set(null),
    send,
    wrapSend: (textSend) => async (request) => {
      // The files may be on their way already, sent before the chat was left and opened again: only what is left of them then goes with this one.
      let before: SendOutcome | undefined
      while (request.kind === "send" && sending) before = await sending.catch(() => undefined)
      if (request.kind === "send" && items.peek().length > 0) return send(request)
      // Nothing is left of them and nothing was typed: this was the same message.
      if (before && request.text === "") return before
      const outcome = await textSend(request)
      // What was refused is behind the person once they sent something.
      if (outcome.status === "accepted") notice.set(null)
      return outcome
    },
    dispose: () => {
      if (disposed) return
      disposed = true
      for (const item of items.peek()) release(item, false)
      for (const item of uploading.peek()) release(item, false)
      uploading.set([])
    },
    discardAll,
    handOver: (take) => {
      const give = () => {
        const list = items.peek()
        // One whose bytes are still being read is the core's alone, which moves it by itself.
        const files = list.flatMap((item): HandedFile[] => {
          if (!item.file) return []
          if (item.attach === "failed") return [{ file: item.file }]
          return [{ file: item.file, id: item.view.id, ...(item.unanswered && item.clientKey ? { clientKey: item.clientKey } : {}) }]
        })
        items.set([])
        for (const item of list) release(item, item.attach === "failed")
        if (files.length > 0) take(files)
      }
      if (sending) void sending.then(give, give)
      else give()
    },
    receive: (files) => {
      if (disposed || files.length === 0) return
      // The core may have listed one here before.
      const here = new Map(items.peek().map((item) => [item.view.id, item]))
      const added: Item[] = []
      for (const { file, id, clientKey } of files) {
        let item = id === undefined ? undefined : here.get(id)
        if (!item) added.push((item = start(file, id ?? makeId(), nextPosition() + added.length)))
        if (!clientKey) continue
        item.clientKey = clientKey
        item.unanswered = true
      }
      if (added.length > 0) items.set([...items.peek(), ...added])
    },
    keep: follow,
    get unsaved() {
      return items.peek().some((item) => item.attach !== "staged")
    },
  }
}

/**
 * Composer model options with attachments wired in: files from paste, drop
 * and the picker go to `attachments`, attachments make the composer
 * sendable, Send goes through `attachments.wrapSend`, and the attachment
 * reasons have words.
 *
 *     createComposerModel(withAttachments({ send, saveDraft, safeUrl, ... }, attachments))
 */
export const withAttachments = <Options extends Pick<ComposerModelOptions, "send" | "onFiles" | "errorText">>(options: Options, attachments: ComposerAttachments) => {
  const describe = options.errorText ?? sendErrorText
  return {
    ...options,
    send: attachments.wrapSend(options.send),
    onFiles: (files: readonly File[]) => {
      attachments.add(files)
      options.onFiles?.(files)
    },
    hasAttachments: attachments.hasAttachments,
    errorText: (reason: string, editing: boolean) => attachmentSendErrorText(reason) ?? describe(reason, editing),
  }
}

// ---------------------------------------------------------------------------
// One per chat, for the session

export type AttachmentDrafts = {
  /** The chat's attachments; the same object for the session, so they survive the composer being recreated. */
  forChat(chatId: ChatID): ComposerAttachments
  /** The files that wait in one chat wait in another now, after those already there. One being sent is not among them, unless it comes back. */
  move(from: ChatID, to: ChatID): void
  /** Whether some chat, also one no composer shows now, has files the core has not taken: a reload would lose them. */
  readonly unsaved: boolean
  /** Release every chat's (sign-out, session end). The core erases its own staging on sign-out. */
  dispose(): void
}

/**
 * Attachments per chat for a signed-in session. The composer model is made
 * per chat and disposed when the pane switches chats; the attachments in its
 * strip are durable obligations, so they live here instead and come back
 * when the chat does. After a reload they come from the core's list.
 */
export const createAttachmentDrafts = (options: Omit<ComposerAttachmentsOptions, "chatId">): AttachmentDrafts => {
  const byChat = new Map<ChatID, DraftAttachments>()
  let disposed = false
  const waiting = options.client.subscribe({ kind: "waitingFiles" })
  // None is known until the core has read them, and while another window's core takes over.
  const listed = () => {
    const resource = waiting.resource.peek()
    return resource?.kind === "waitingFiles" ? (resource as WaitingFilesResource).files : undefined
  }
  const forChat = (chatId: ChatID) => {
    let attachments = byChat.get(chatId)
    if (!attachments) {
      attachments = createComposerAttachments({ ...options, chatId })
      if (!disposed) byChat.set(chatId, attachments)
      else attachments.dispose()
      const files = listed()?.filter((file) => file.chatId === chatId)
      if (files) attachments.keep(files)
    }
    return attachments
  }
  const stop = untracked(() =>
    effect(() => {
      waiting.resource.get()
      untracked(() => {
        const files = listed()
        if (files) for (const [chatId, attachments] of byChat) attachments.keep(files.filter((file) => file.chatId === chatId))
      })
    }),
  )
  return {
    forChat,
    move: (from, to) => {
      byChat.get(from)?.handOver((files) => forChat(to).receive(files))
    },
    get unsaved() {
      for (const attachments of byChat.values()) if (attachments.unsaved) return true
      return false
    },
    dispose: () => {
      disposed = true
      stop()
      waiting.unsubscribe()
      for (const attachments of byChat.values()) attachments.dispose()
      byChat.clear()
    },
  }
}
