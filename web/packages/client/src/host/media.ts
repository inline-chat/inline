/**
 * The media core inside the host: what a `media` subscription shows, the
 * claims it makes on the scheduler, nearby hints, and signed-URL refresh.
 *
 * Bytes reach the UI as a `Blob` handle in the subscription's resource (see
 * `MediaResource` in `core-protocol`): `MediaCache.read` returns a Blob backed
 * by the byte store (an OPFS file in the browser), and structured clone
 * carries the handle to the UI thread without copying the bytes. Cost per
 * image: one cache read (a file handle, no bytes read), one resource patch,
 * and on the UI side one object URL. While any subscription holds a file the
 * cache keeps it pinned (`viewer`), so the handle stays readable.
 */
import { UploadKind } from "@inline-chat/protocol/core"
import type {
  AttachmentInfo,
  MediaRef,
  MediaResource,
  UploadProgress,
} from "@inline/core-protocol"
import type { MessageID } from "@inline/ids"
import type { Log } from "@inline/log"
import {
  cacheId,
  type CacheKey,
  type DownloadHandle,
  type MediaAsset,
  type MediaCore,
  MediaError,
  type MediaEvent,
  type UploadJobRecord,
} from "../media"
import { linkExpiresAt } from "../media/download/link-expiry"
import { DbObjectKind, messageKey, type Message } from "../database/models"
import { mediaContent, messageContent } from "../queries/content"
import type { ReplicaView } from "../queries/view"
import type { ContentBlock, MediaContent, PhotoInfo } from "@inline/core-protocol"
import type { ChatID } from "@inline/ids"

type MediaPriority = "visible" | "opened" | "stream"

/** A link that ends sooner than this is replaced before a video starts on it. */
const STREAM_LINK_MARGIN_MS = 60 * 60 * 1000

type Claim = {
  ref: MediaRef
  priority: MediaPriority
  /** Of a `stream` claim: the link that did not work. */
  refused?: string | undefined
  key?: CacheKey
  asset?: MediaAsset
  download?: DownloadHandle
  unpin?: () => void
  /** Undefined until it is known: the page keeps what an earlier core gave it. */
  resource?: MediaResource
  /** The last failure may pass once the network is back. */
  retryable?: boolean
  /** Bumped on every resolve, so a late read for an older state is dropped. */
  generation: number
}

export type HostMediaOptions = {
  media: MediaCore
  /** Committed state: a message's media and its signed URLs. */
  view: ReplicaView
  /** What the attachment coordinator knows about a local attachment. */
  attachment: (attachmentId: string) => { info: AttachmentInfo; job?: UploadJobRecord; source?: () => Promise<Blob | undefined> } | undefined
  /** A message a subscription names is not resident: read it from disk (its arrival re-resolves). Settles once the disk was read. */
  want?: (messageKeys: readonly string[]) => Promise<void>
  /** A newer signed link for a file than `stale`. */
  refreshUrl: (asset: MediaAsset, stale: string) => Promise<string | undefined>
  /** Milliseconds since the epoch. */
  now: () => number
  /** A subscription's resource changed. */
  onChange: (handle: number) => void
  log: Log
}

const largestPhotoSize = (photo: PhotoInfo) =>
  photo.sizes.reduce<PhotoInfo["sizes"][number] | undefined>(
    (best, size) => (!best || size.width * size.height > best.width * best.height ? size : best),
    undefined,
  )

/** The photos in a message's blocks and link previews. */
const embeddedPhotos = (message: Message): PhotoInfo[] => {
  const photos: PhotoInfo[] = []
  const walk = (blocks: readonly ContentBlock[]) => {
    for (const block of blocks) {
      if (block.kind === "image") {
        if (block.image.photo) photos.push(block.image.photo)
      } else if (block.kind === "album") {
        for (const image of block.images) if (image.photo) photos.push(image.photo)
      } else if (block.kind === "list") {
        for (const item of block.items) walk(item.children)
      } else if ("children" in block) walk(block.children)
    }
  }
  const { fields } = messageContent(message)
  walk(fields.blocks ?? [])
  for (const attachment of fields.attachments ?? []) {
    if (attachment.kind !== "urlPreview") continue
    const { photo, authorPhoto, media } = attachment
    const own =
      media?.kind === "photo"
        ? media.photo
        : media?.kind === "video"
          ? media.video.thumbnail
          : media?.kind === "document"
            ? media.document.thumbnail
            : undefined
    for (const candidate of [photo, own, authorPhoto]) if (candidate) photos.push(candidate)
  }
  return photos
}

/** The embedded photo (as a photo message's media) one of whose sizes is this file. */
const embeddedPhoto = (message: Message, fileUniqueId: string): MediaContent | undefined => {
  const photo = embeddedPhotos(message).find(
    (candidate) =>
      candidate.fileUniqueId === fileUniqueId || candidate.sizes.some((size) => size.fileUniqueId === fileUniqueId),
  )
  return photo && { kind: "photo", photo }
}

/** The cacheable file a message's media names for a reference. */
export const assetForMessage = (
  media: MediaContent | undefined,
  ref: Extract<MediaRef, { kind: "message" }>,
): MediaAsset | undefined => {
  if (!media) return undefined
  const location = { chatId: BigInt(ref.chatId), messageId: BigInt(ref.messageId) }
  const photoAsset = (photo: PhotoInfo | undefined, kind: MediaAsset["kind"]): MediaAsset | undefined => {
    if (!photo) return undefined
    const size = ref.size ? photo.sizes.find((candidate) => candidate.type === ref.size) : largestPhotoSize(photo)
    const fileUniqueId = size?.fileUniqueId ?? photo.fileUniqueId
    if (!size || !fileUniqueId) return undefined
    return {
      key: { fileUniqueId, variant: size.type },
      kind,
      ...(size.size ? { sizeBytes: size.size } : {}),
      ...(size.cdnUrl ? { url: size.cdnUrl } : {}),
      message: location,
    }
  }
  const fileAsset = (
    file: { fileUniqueId?: string; cdnUrl?: string; size: number } | undefined,
    kind: MediaAsset["kind"],
  ): MediaAsset | undefined =>
    file?.fileUniqueId
      ? {
          key: { fileUniqueId: file.fileUniqueId, variant: "file" },
          kind,
          ...(file.size > 0 ? { sizeBytes: file.size } : {}),
          ...(file.cdnUrl ? { url: file.cdnUrl } : {}),
          message: location,
        }
      : undefined
  switch (media.kind) {
    case "photo":
      return photoAsset(media.photo, "media")
    case "video":
      return ref.thumbnail ? photoAsset(media.video.thumbnail, "media") : fileAsset(media.video, "media")
    case "document":
      return ref.thumbnail ? photoAsset(media.document.thumbnail, "media") : fileAsset(media.document, "file")
    case "voice":
      return fileAsset(media.voice, "voice")
    default:
      return undefined
  }
}

export const uploadProgress = (job: UploadJobRecord | undefined): UploadProgress | undefined => {
  if (!job) return undefined
  let sent = 0
  for (const index of job.acceptedParts) sent += Math.min(512 * 1024, job.byteCount - index * 512 * 1024)
  const state: UploadProgress["state"] =
    job.state === "finishing"
      ? "processing"
      : job.state === "paused"
        ? "uploading"
        : job.state
  return {
    state,
    sentBytes: job.state === "complete" ? job.byteCount : Math.min(sent, job.byteCount),
    totalBytes: job.byteCount,
    ...(job.state === "failed" ? { retryable: job.failure?.retryable !== false } : {}),
  }
}

export const uploadKindFor = (kind: AttachmentInfo["kind"]): UploadKind => {
  switch (kind) {
    case "photo":
      return UploadKind.PHOTO
    case "video":
      return UploadKind.VIDEO
    case "voice":
      return UploadKind.VOICE
    default:
      return UploadKind.DOCUMENT
  }
}

const TYPES_BY_EXTENSION: Readonly<Record<string, string>> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  avif: "image/avif",
  heic: "image/heic",
  heif: "image/heif",
  hif: "image/heif",
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
  "3gp": "video/3gpp",
  webm: "video/webm",
  mkv: "video/x-matroska",
}

/** A picked file's type. Browsers have none for some pictures and videos (an HEIC on Windows): those go by their name. */
export const typeOf = (name: string, type: string): string =>
  (type === "application/octet-stream" ? "" : type) || (TYPES_BY_EXTENSION[/\.(\w+)$/.exec(name)?.[1]?.toLowerCase() ?? ""] ?? "application/octet-stream")

/**
 * The name a photo or video is stored under: the server checks its
 * extension, and a prepared photo is no longer what its file was called
 * (`IMG_1.HEIC` is a JPEG now).
 */
export const nameForType = (name: string, kind: AttachmentInfo["kind"], mimeType: string): string => {
  if (kind !== "photo" && kind !== "video") return name
  const extensions = mimeType === "image/png" ? ["png"] : mimeType === "video/mp4" ? ["mp4"] : ["jpg", "jpeg"]
  const [, base, extension] = /^(.*?)(?:\.([a-z0-9]{1,8}))?$/is.exec(name) ?? []
  return extension && extensions.includes(extension.toLowerCase()) ? name : `${base || kind}.${extensions[0]!}`
}

export class HostMedia {
  private readonly claims = new Map<number, Claim>()
  /** Nearby hints per context. */
  private readonly nearby = new Map<number, MediaAsset[]>()
  private readonly detach: () => void
  private closed = false

  constructor(private readonly options: HostMediaOptions) {
    this.detach = options.media.subscribe((event) => this.onEvent(event))
  }

  get core(): MediaCore {
    return this.options.media
  }

  resource(handle: number): MediaResource | undefined {
    return this.claims.get(handle)?.resource
  }

  /** A `media` subscription opened (or its reference changed). */
  open(handle: number, ref: MediaRef, priority: MediaPriority = "visible", refused?: string) {
    this.close(handle)
    const claim: Claim = {
      ref,
      priority,
      refused,
      generation: 0,
    }
    this.claims.set(handle, claim)
    void this.resolve(handle, claim)
  }

  close(handle: number) {
    const claim = this.claims.get(handle)
    if (!claim) return
    this.claims.delete(handle)
    this.release(claim)
  }

  /** The replica changed: references to messages whose media changed resolve again. */
  messagesChanged(keys: ReadonlySet<string>) {
    for (const [handle, claim] of this.claims) {
      if (claim.ref.kind !== "message") continue
      if (!keys.has(messageKey(claim.ref.chatId, claim.ref.messageId))) continue
      const asset = this.assetFor(claim.ref)
      // The same file (a refreshed URL, a reaction): the running download keeps going.
      if (asset && claim.key && cacheId(asset.key) === cacheId(claim.key) && claim.resource?.state !== "absent") {
        claim.asset = asset
        continue
      }
      // What plays from a link goes on from it.
      if (asset && claim.resource?.url !== undefined) continue
      void this.resolve(handle, claim)
    }
  }

  /** An attachment's info or upload changed. */
  attachmentChanged(attachmentId: string) {
    for (const [handle, claim] of this.claims) {
      if (claim.ref.kind === "attachment" && claim.ref.attachmentId === attachmentId) void this.resolve(handle, claim)
    }
  }

  /** Replace one context's nearby set; the scheduler gets the union. */
  setNearby(context: number, refs: readonly MediaRef[]) {
    const assets = refs.flatMap((ref) => {
      if (ref.kind !== "message") return []
      const asset = this.assetFor(ref)
      return asset ? [asset] : []
    })
    if (assets.length === 0) this.nearby.delete(context)
    else this.nearby.set(context, assets)
    this.options.media.setNearby(Array.from(this.nearby.values()).flat())
  }

  dropContext(context: number) {
    if (this.nearby.delete(context)) this.options.media.setNearby(Array.from(this.nearby.values()).flat())
  }

  setOnline(online: boolean) {
    if (this.closed) return
    this.options.media.setOnline(online)
    if (!online) return
    // What failed while the network was going away is asked for again; a file that cannot be had is not.
    for (const [handle, claim] of this.claims) {
      if (claim.retryable && claim.resource?.state === "failed") void this.resolve(handle, claim)
    }
  }

  /**
   * After an expired signed URL was refreshed into the replica: the URL the
   * message now carries for the same file, if it changed.
   */
  freshUrl(asset: MediaAsset, stale: string, view: ReplicaView): string | undefined {
    const location = asset.message
    if (!location) return undefined
    const message = view.get(
      DbObjectKind.Message,
      messageKey(String(location.chatId) as ChatID, String(location.messageId) as MessageID),
    )
    const media = message?.media != null ? mediaContent(message.media, message.isSticker === true) : undefined
    const embedded = message && embeddedPhoto(message, asset.key.fileUniqueId)
    const ref: Extract<MediaRef, { kind: "message" }> = {
      kind: "message",
      chatId: String(location.chatId) as ChatID,
      messageId: String(location.messageId) as MessageID,
      ...(asset.key.variant !== "file" ? { size: asset.key.variant } : {}),
    }
    for (const fresh of [assetForMessage(media, ref), assetForMessage(media, { ...ref, thumbnail: true }), assetForMessage(embedded, ref)]) {
      if (fresh?.url && fresh.url !== stale && fresh.key.fileUniqueId === asset.key.fileUniqueId) return fresh.url
    }
    return undefined
  }

  async stop(options: { erase: boolean }) {
    if (this.closed) return
    this.closed = true
    for (const claim of this.claims.values()) this.release(claim)
    this.claims.clear()
    this.detach()
    if (options.erase) await this.options.media.erase()
    else await this.options.media.close()
  }

  // -------------------------------------------------------------------------

  private assetFor(ref: Extract<MediaRef, { kind: "message" }>): MediaAsset | undefined {
    const message: Message | undefined = this.options.view.get(
      DbObjectKind.Message,
      messageKey(ref.chatId, ref.messageId),
    )
    if (!message) return undefined
    try {
      if (ref.photoFile !== undefined) return assetForMessage(embeddedPhoto(message, ref.photoFile), ref)
      if (!message.media) return undefined
      return assetForMessage(mediaContent(message.media, message.isSticker === true), ref)
    } catch {
      return undefined
    }
  }

  private release(claim: Claim) {
    claim.download?.release()
    claim.download = undefined
    claim.unpin?.()
    claim.unpin = undefined
  }

  private set(handle: number, claim: Claim, resource: MediaResource) {
    if (this.claims.get(handle) !== claim) return
    claim.resource = resource
    this.options.onChange(handle)
  }

  private async resolve(handle: number, claim: Claim) {
    const generation = ++claim.generation
    const current = () => !this.closed && this.claims.get(handle) === claim && claim.generation === generation
    if (claim.ref.kind === "attachment") {
      const local = this.options.attachment(claim.ref.attachmentId)
      if (!local) {
        this.set(handle, claim, { kind: "media", state: "absent" })
        return
      }
      // An attachment's bytes never change: a progress event reads nothing again.
      const blob = claim.resource?.blob ?? (await local.source?.())
      if (!current()) return
      const upload = uploadProgress(local.job)
      this.set(handle, claim, {
        kind: "media",
        state: blob ? "ready" : "absent",
        ...(blob ? { blob, size: blob.size, mimeType: local.info.mimeType } : {}),
        attachment: local.info,
        ...(upload ? { upload } : {}),
      })
      return
    }
    const asset = this.assetFor(claim.ref)
    if (!asset) {
      const key = messageKey(claim.ref.chatId, claim.ref.messageId)
      if (!this.options.view.get(DbObjectKind.Message, key)) {
        const read = this.options.want?.([key])
        // Not said to be absent before the disk was read: what plays or shows in a tab while another one takes over would go.
        if (!claim.key) await read
        if (!current()) return
      }
      this.release(claim)
      this.set(handle, claim, { kind: "media", state: "absent" })
      return
    }
    let key: CacheKey
    try {
      cacheId(asset.key)
      key = asset.key
    } catch {
      this.set(handle, claim, { kind: "media", state: "failed", failure: "invalid" })
      return
    }
    const sameKey = claim.key && cacheId(claim.key) === cacheId(key)
    if (!sameKey) {
      this.release(claim)
      claim.key = key
      // Keep the file while this subscription shows it, so its Blob stays readable.
      claim.unpin = this.options.media.pin(key, "viewer")
    }
    claim.asset = asset
    const cache = this.options.media.cache
    if (cache.has(key)) {
      await this.showReady(handle, claim, generation)
      return
    }
    if (claim.priority === "stream") {
      const url = await this.streamLink(asset, claim.refused)
      if (current()) this.set(handle, claim, { kind: "media", state: "absent", ...(url ? { url } : {}) })
      return
    }
    const scheduler = this.options.media.scheduler
    if (claim.priority !== "opened" && !scheduler.allowsAuto(asset)) {
      this.set(handle, claim, { kind: "media", state: "absent" })
      return
    }
    claim.download?.release()
    claim.download = scheduler.request(asset, claim.priority)
    const status = scheduler.status(key)
    this.set(handle, claim, {
      kind: "media",
      state: status === "running" ? "downloading" : status === "failed" ? "failed" : "queued",
      ...(asset.sizeBytes ? { totalBytes: asset.sizeBytes } : {}),
    })
    claim.download.done.then(
      () => {
        if (current()) void this.showReady(handle, claim, generation)
      },
      (error: unknown) => {
        if (!current()) return
        const code = (error as { code?: string } | undefined)?.code
        if (code === "canceled" || code === "closed") return
        claim.retryable = !(error instanceof MediaError && error.terminal)
        this.set(handle, claim, { kind: "media", state: "failed", failure: code ?? "network" })
      },
    )
  }

  /** A link to play a file from: the message's own, or a new one when that has ended, soon will, or was refused. */
  private async streamLink(asset: MediaAsset, refused: string | undefined): Promise<string | undefined> {
    const { url } = asset
    if (url === undefined) return undefined
    const left = (linkExpiresAt(url) ?? Number.POSITIVE_INFINITY) - this.options.now()
    if (url !== refused && left > STREAM_LINK_MARGIN_MS) return url
    const fresh = await this.options.refreshUrl(asset, url)
    return fresh ?? (url !== refused && left > 0 ? url : undefined)
  }

  private async showReady(handle: number, claim: Claim, generation: number) {
    const key = claim.key
    if (!key) return
    const blob = await this.options.media.read(key)
    if (this.closed || this.claims.get(handle) !== claim || claim.generation !== generation) return
    if (!blob) {
      // Evicted between the check and the read: fetch again.
      void this.resolve(handle, claim)
      return
    }
    this.set(handle, claim, {
      kind: "media",
      state: "ready",
      blob,
      size: blob.size,
      ...(blob.type ? { mimeType: blob.type } : {}),
    })
  }

  private onEvent(event: MediaEvent) {
    if (event.type !== "download-progress" && event.type !== "download-queued") return
    for (const [handle, claim] of this.claims) {
      if (!claim.key || cacheId(claim.key) !== event.id) continue
      if (claim.resource?.state === "ready") continue
      if (event.type === "download-progress") {
        this.set(handle, claim, {
          kind: "media",
          state: "downloading",
          receivedBytes: event.receivedBytes,
          totalBytes: event.totalBytes,
        })
      }
    }
  }
}
