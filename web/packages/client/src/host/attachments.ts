/**
 * Attachments and media sends (`attachFile`, `discardAttachment`,
 * `sendMedia`, `retrySend` and cancel by `deleteMessages`).
 *
 * Storage, with no schema change:
 * - An attachment's bytes and upload job: the media core (`uploads/<id>.body`
 *   and its job row), keyed by the attachment ID. Its info (kind, name,
 *   dimensions, preview) beside them: `attachments/<id>.json` under the
 *   account's media root, so `MediaCore.erase` removes it with the rest.
 * - A send: a host record (`durable.ts`, kind `mediaSend`) committed in the
 *   same transaction as the optimistic message row (invariant 2). It names
 *   the attachment, the random ID and the temporary message ID.
 *
 * The send: wait for the upload's completion (the media core persists it
 * before telling anyone, and keeps it until released), then `SEND_MESSAGE`
 * with the server's media ID and the record's random ID. The server's result
 * and the record's deletion commit together; only then is the upload
 * released. A restart at any step resumes from the record: the upload
 * resumes or is already complete, and a send that may have reached the
 * server is sent again under the same random ID, which the server
 * deduplicates. Exactly one message.
 *
 * Sends of one chat go out in the order they were accepted.
 */
import { MessageSendMode, type InputMedia, type UploadComplete } from "@inline-chat/protocol/core"
import {
  ATTACHMENT_PREVIEW_MAX_BYTES,
  ATTACHMENT_THUMBNAIL_MAX_BYTES,
  rowKey,
  sentMessageRowId,
  type AttachmentInfo,
  type Intent,
  type IntentResult,
  type MessageUpload,
  type RowKey,
  type TxId,
  type WaitingFile,
} from "@inline/core-protocol"
import { isAttachmentId } from "@inline/core-protocol/media-sends"
import { messageId as makeMessageId, type ChatID, type MessageID, type UserID } from "@inline/ids"
import type { Log } from "@inline/log"
import type { AuthStore } from "../auth"
import type { Db } from "../database"
import { readBeforeRemoval, removeLocalMessage } from "../database/local-message"
import { DbObjectKind, messageKey, MessageSendingStatus, type Message, type PendingTransaction } from "../database/models"
import { decodeRecord, encodeRecord } from "../media/bytes"
import { isUnfinishedWrite } from "../media/store/opfs-write"
import type { ByteStore } from "../media/store/byte-store"
import type { ImagePreparer } from "../media/image/prepare-image"
import { withoutMetadata } from "../media/metadata"
import type { MediaCore } from "../media"
import { entitiesToProtocol } from "../queries/rows"
import type { RealtimeClient } from "../realtime/realtime"
import { TransactionFailure } from "../realtime/transactions"
import { generateTempId } from "../realtime/transactions/helpers"
import {
  sendMediaMessage,
  type SendMediaMessageContext,
} from "../realtime/transactions/send-media-message"
import { deleteHostRecord, hostRecordPayload, hostRecords, hostSend, newHostRecordId, writeHostRecord } from "./durable"
import { consumeDraft } from "./drafts"
import { hasErrorNamed } from "./errors"
import type { IntentReport, MediaSendIntents } from "./intents"
import type { MessageIdentity } from "./message-identity"
import type { MovedThreads } from "./moved-threads"
import type { OutgoingSend } from "../realtime/transactions/lanes"
import { nameForType, typeOf, uploadKindFor } from "./media"
import { inputPeerForChat } from "./peers"

/**
 * A core that starts drops an attachment no send names when it is this old. A
 * newer one may be on its way into a send: another tab's core was here before.
 * One that waits in a chat's composer stays, as the draft beside it does.
 */
export const UNSENT_ATTACHMENT_TTL_MS = 24 * 60 * 60 * 1000

/** `waiting`: the composer it waits in, and its place there. Absent for one that no composer shows (a voice message), and in records of before. */
type StoredAttachment = { id: string; info: AttachmentInfo; createdAt: number; waiting?: { chatId: ChatID; position: number } }

type SendContext = Omit<SendMediaMessageContext, "media"> & {
  clientKey: string
  attachmentId: string
  info: AttachmentInfo
}

type SendState = { stage: "uploading" | "failed"; failure?: string }

/** `context` says where the message goes now: its thread may be another one than it was written in (`MovedThreads`). */
type SendRecord = { id: string; tx?: string; readonly context: SendContext; state: SendState }

export type AttachmentCoordinatorOptions = {
  db: Db
  auth: AuthStore
  realtime: RealtimeClient
  identity: MessageIdentity
  threads: MovedThreads
  media: MediaCore
  store: ByteStore
  userId: UserID
  imagePreparer?: ImagePreparer
  now: () => number
  /** An attachment's info or upload state changed (resources and rows). */
  onChange: (attachmentId: string, messageKeys: readonly string[]) => void
  /** The files that wait in composers changed (`waiting`). */
  onWaiting: () => void
  /** The first sent file started to upload, or the last one ended (`sending`). */
  onSending: () => void
  track: <T>(task: Promise<T>) => Promise<T>
  log: Log
}

/** The media sends an earlier session accepted and did not finish, with when: they keep their places in their chats. */
export function* pendingMediaSends(db: Db): Iterable<{ send: OutgoingSend; at: number }> {
  for (const record of hostRecords(db)) {
    const payload = hostRecordPayload(record)
    if (payload?.kind !== "mediaSend" || (payload.state as SendState | undefined)?.stage === "failed") continue
    yield { send: payload.context as SendContext, at: record.createdAt }
  }
}

const rowOf = ({ context }: SendRecord) => messageKey(context.chatId, context.temporaryMessageId)

const result = (tx: TxId, status: IntentResult["status"], extra: Partial<IntentResult> = {}): IntentResult => ({
  tx,
  status,
  ...extra,
})

const rejection = (tx: TxId, error: unknown): IntentResult =>
  hasErrorNamed(error, "QuotaExceededError")
    ? result(tx, "rejected", { reason: "storageFull" })
    : result(tx, "rejected", { reason: hasErrorNamed(error, "InlineSqliteIoError") ? "unavailable" : "invalid" })

/** The `InputMedia` an upload's completion names. */
export const inputMediaFor = (complete: UploadComplete): InputMedia | undefined => {
  const media = complete.media
  switch (media.oneofKind) {
    case "photo":
      return { media: { oneofKind: "photo", photo: { photoId: media.photo.id } } }
    case "video":
      return { media: { oneofKind: "video", video: { videoId: media.video.id } } }
    case "document":
      return { media: { oneofKind: "document", document: { documentId: media.document.id } } }
    case "voice":
      return { media: { oneofKind: "voice", voice: { voiceId: media.voice.id } } }
    default:
      return undefined
  }
}

export class AttachmentCoordinator implements MediaSendIntents {
  private readonly attachments = new Map<string, StoredAttachment>()
  /** Sends by record ID, as committed. */
  private readonly sends = new Map<string, SendRecord>()
  /** The UI's transaction ID of each send, by random ID (`MessageRow.tx`). */
  private readonly txs = new Map<string, TxId>()
  /** `MessageRow.upload` by random ID; stable objects so rows memoize. */
  private readonly uploads = new Map<string, MessageUpload>()
  /** Running sends: record ID to its outcome. */
  private readonly running = new Map<string, Promise<"sent" | "failed" | "stopped">>()
  /** Attachments being staged. */
  private readonly staging = new Map<string, Promise<void>>()
  /** Attachments whose send is being committed. */
  private readonly claimed = new Set<string>()
  /** The stored attachments and sends are read. */
  private read = false
  private stopped = false

  constructor(private readonly options: AttachmentCoordinatorOptions) {
    options.media.subscribe((event) => {
      if (event.type === "upload-state" || event.type === "upload-progress") {
        this.options.onChange(event.jobId, this.messageKeysFor(event.jobId))
      }
    })
  }

  private get root() {
    return `${this.options.media.root}attachments/`
  }

  // -------------------------------------------------------------------------
  // Start and stop

  /** After the replica and the media core are open: load, clean up, resume sends. */
  async resume() {
    const { store, media, now } = this.options
    for (const item of await store.list(this.root)) {
      if (isUnfinishedWrite(item.path)) {
        await store.remove(item.path).catch(() => undefined)
        continue
      }
      const bytes = await store.read(item.path)
      if (!bytes) continue
      try {
        const stored = decodeRecord<StoredAttachment>(new TextDecoder().decode(bytes))
        if (isAttachmentId(stored.id)) this.attachments.set(stored.id, stored)
      } catch {
        await store.remove(item.path).catch(() => undefined)
      }
    }
    for (const record of hostRecords(this.options.db)) this.remember(record)
    await this.readRows()
    const named = new Set(Array.from(this.sends.values(), (send) => send.context.attachmentId))
    for (const job of media.uploads.list()) {
      if (named.has(job.id)) continue
      const stored = this.attachments.get(job.id)
      if (!stored || (!stored.waiting && now() - job.createdAt > UNSENT_ATTACHMENT_TTL_MS)) {
        await this.forget(job.id)
      } else if (stored.waiting && job.state === "failed") {
        // Older than the server keeps an upload, or refused then: it starts over.
        await media.retryUpload(job.id).catch(() => undefined)
      }
    }
    for (const [id] of this.attachments) {
      if (!named.has(id) && !media.uploads.get(id)) await this.forget(id)
    }
    this.read = true
    this.options.onWaiting()
    for (const send of this.sends.values()) {
      if (send.state.stage === "uploading") this.drive(send.id)
    }
  }

  /**
   * The messages of the sends an earlier session left, so each can say how
   * its send ends: the start reads only a chat's last one. A send without one
   * lost its chat and goes too, with the place it took in that chat's line.
   */
  private async readRows() {
    const { db, realtime, log } = this.options
    const sends = Array.from(this.sends.values())
    if (sends.length === 0) return
    await db.hydrateObjects(DbObjectKind.Message, sends.map(rowOf))
    for (const send of sends) {
      if (this.hasRow(send)) continue
      realtime.settleSend(send.context)
      try {
        await this.discard(send)
      } catch (error) {
        // A full disk: its record waits for the next start, and nothing goes out for it in this one.
        log.warn("media.send.discard_failed", { error })
        this.sends.delete(send.id)
      }
    }
  }

  stop() {
    this.stopped = true
  }

  /** A sent file is on its way: its upload or its message. */
  get sending(): boolean {
    return this.running.size > 0
  }

  // -------------------------------------------------------------------------
  // Queries

  attachment(attachmentId: string) {
    const stored = this.attachments.get(attachmentId)
    if (!stored) return undefined
    const job = this.options.media.uploads.get(attachmentId)
    return {
      info: stored.info,
      ...(job ? { job } : {}),
      source: async () => (job && job.state !== "canceled" ? await this.options.store.blob(job.sourcePath) : undefined),
    }
  }

  /** The files that wait in composers, in their order: in no send yet. Undefined until they are read. */
  waiting(): WaitingFile[] | undefined {
    if (!this.read) return undefined
    const files: (WaitingFile & { createdAt: number })[] = []
    for (const { id, info, createdAt, waiting } of this.attachments.values()) {
      if (waiting && !this.staging.has(id) && !this.isNamed(id)) files.push({ id, ...waiting, info, createdAt })
    }
    files.sort((left, right) => left.position - right.position || left.createdAt - right.createdAt)
    return files.map(({ createdAt: _, ...file }) => file)
  }

  private isNamed(attachmentId: string) {
    return Array.from(this.sends.values()).some((send) => send.context.attachmentId === attachmentId)
  }

  /** The composer a file waits in: its thread may be another one by now, or none (`MovedThreads`). */
  private placeOf(chatId: ChatID): ChatID {
    const { db, threads } = this.options
    return threads.to(chatId) ?? (db.get(db.ref(DbObjectKind.Chat, chatId)) ? chatId : (threads.instead(chatId) ?? chatId))
  }

  /** Chats went. The files that waited in a thread that is another one now wait there, after those already there. */
  async chatsWent(chatIds: ReadonlySet<string>) {
    const { log } = this.options
    const moving = (this.waiting() ?? []).filter(({ chatId }) => chatIds.has(chatId) && this.placeOf(chatId) !== chatId)
    for (const { id, chatId, position } of moving) {
      const to = this.placeOf(chatId)
      const last = Math.max(0, ...(this.waiting() ?? []).filter((file) => file.chatId === to && !moving.some((other) => other.id === file.id)).map((file) => file.position))
      await this.put(id, { chatId: to, position: last + position }).catch((error: unknown) => log.warn("attachment.move.failed", { error }))
    }
  }

  /** Where a stored one waits from now on. */
  private async put(attachmentId: string, waiting: { chatId: ChatID; position: number }) {
    const stored = this.attachments.get(attachmentId)
    if (!stored || (stored.waiting?.chatId === waiting.chatId && stored.waiting.position === waiting.position)) return
    const moved: StoredAttachment = { ...stored, waiting }
    this.attachments.set(attachmentId, moved)
    this.options.onWaiting()
    await this.writeRecord(moved)
  }

  private writeRecord(stored: StoredAttachment) {
    return this.options.store.write(`${this.root}${stored.id}.json`, new TextEncoder().encode(encodeRecord(stored)))
  }

  /** The UI's transaction ID of a media send still in flight, by client key (`MessageRow.tx`). */
  txFor(clientKey: string): TxId | undefined {
    return this.txs.get(clientKey)
  }

  localUpload(message: Message): MessageUpload | undefined {
    if (message.randomId == null || message.status === MessageSendingStatus.Sent) return undefined
    return this.uploads.get(message.randomId.toString())
  }

  // -------------------------------------------------------------------------
  // Intents

  async run(
    tx: TxId,
    intent: Extract<Intent, { kind: "attachFile" | "discardAttachment" | "sendMedia" }>,
    report: IntentReport,
    now: number,
  ): Promise<void> {
    switch (intent.kind) {
      case "attachFile":
        return await this.attachOnce(tx, intent, report, now)
      case "discardAttachment":
        if (this.isNamed(intent.attachmentId)) {
          // A send owns it now; cancel the message instead.
          report(result(tx, "rejected", { reason: "invalid" }))
          return
        }
        await this.forget(intent.attachmentId)
        report(result(tx, "confirmed"))
        return
      case "sendMedia":
        return await this.send(tx, intent, report, now)
    }
  }

  /** Stage it, or for one that is here already (or about to be) only change its place. */
  private async attachOnce(tx: TxId, intent: Extract<Intent, { kind: "attachFile" }>, report: IntentReport, now: number) {
    const id = intent.attachmentId
    while (this.staging.has(id)) await this.staging.get(id)
    if (this.attachments.has(id)) {
      try {
        if (intent.chatId) await this.put(id, { chatId: this.placeOf(intent.chatId), position: intent.position ?? 0 })
        report(result(tx, "confirmed"))
      } catch (error) {
        report(rejection(tx, error))
      }
      return
    }
    const staged = this.attach(tx, intent, report, now).finally(() => {
      this.staging.delete(id)
      if (intent.chatId) this.options.onWaiting()
    })
    this.staging.set(id, staged)
    await staged
  }

  private async attach(tx: TxId, intent: Extract<Intent, { kind: "attachFile" }>, report: IntentReport, now: number) {
    const { file } = intent
    // They come from the file, which may lie.
    const dimension = (value: number | undefined) => value === undefined || (Number.isFinite(value) && value > 0 && value <= 100_000)
    if (
      file.size === 0 ||
      !dimension(intent.width) ||
      !dimension(intent.height) ||
      !dimension(intent.duration)
    ) {
      report(result(tx, "rejected", { reason: "invalid" }))
      return
    }
    const mimeType = typeOf(intent.fileName, intent.mimeType)
    let kind: AttachmentInfo["kind"] =
      intent.as ?? (mimeType.startsWith("image/") ? "photo" : mimeType.startsWith("video/") ? "video" : "document")
    // The server takes MP4 videos with a known size only; any other (a Mac's screen recording is a .mov) goes as a file.
    if (kind === "video" && !(mimeType === "video/mp4" && intent.width && intent.height)) kind = "document"
    let source: Blob = file
    let uploadType = mimeType
    let { width, height, preview } = intent
    let transparent: boolean | undefined
    // Pictures and videos never tell where, when or with what they were taken; a file that cannot be read does not go.
    try {
      if (kind === "photo" && this.options.imagePreparer) {
        const prepared = await this.options.imagePreparer.prepareImage(file)
        source = prepared.blob
        if (prepared.kind === "photo") {
          uploadType = prepared.mimeType
          width = prepared.width
          height = prepared.height
          preview = prepared.tinyPreview ?? preview
          transparent = prepared.transparent
        } else {
          kind = "document"
          width = height = preview = undefined
        }
      } else if (kind === "photo" || mimeType.startsWith("video/")) {
        source = await withoutMetadata(file)
        // Without a preparer: the server takes JPEG and PNG photos only.
        if (kind === "photo" && mimeType !== "image/jpeg" && mimeType !== "image/png") kind = "document"
      }
    } catch (error) {
      this.options.log.warn("attachment.unreadable", { error })
      report(result(tx, "rejected", { reason: "invalid" }))
      return
    }
    // The UI's poster frame (a video's) when the core made none; an oversized one is ignored.
    preview = preview && preview.length > 0 && preview.length <= ATTACHMENT_PREVIEW_MAX_BYTES ? preview.slice() : undefined
    const info: AttachmentInfo = {
      kind,
      fileName: nameForType(intent.fileName, kind, uploadType),
      mimeType: uploadType,
      size: source.size,
      ...(width ? { width: Math.round(width) } : {}),
      ...(height ? { height: Math.round(height) } : {}),
      ...(intent.duration ? { duration: Math.round(intent.duration) } : {}),
      ...(kind === "voice" && intent.waveform?.length ? { waveform: intent.waveform.slice() } : {}),
      ...(preview ? { preview } : {}),
      ...(transparent !== undefined ? { transparent } : {}),
    }
    const stored: StoredAttachment = {
      id: intent.attachmentId,
      info,
      createdAt: now,
      ...(intent.chatId ? { waiting: { chatId: this.placeOf(intent.chatId), position: intent.position ?? 0 } } : {}),
    }
    try {
      await this.writeRecord(stored)
      this.attachments.set(stored.id, stored)
      // A video's poster uploads first, as a photo; the video names it when it creates its upload.
      const thumbnail = kind === "video" ? this.uploadThumbnail(stored.id, intent.thumbnail) : undefined
      await this.options.media.startUpload({
        id: stored.id,
        ...(thumbnail ? { thumbnail } : {}),
        source,
        fileName: info.fileName,
        mimeType: info.mimeType,
        kind: uploadKindFor(kind),
        // The server stores a video's size and length from these, so the
        // sent message keeps the size its sending row had.
        ...(kind === "video" && info.width && info.height
          ? {
              metadata: {
                kind: "video" as const,
                value: { width: info.width, height: info.height, duration: info.duration ?? 0, isAnimated: false },
              },
            }
          : kind === "voice" && info.duration
            ? { metadata: { kind: "voice" as const, value: { duration: info.duration, waveform: info.waveform ?? new Uint8Array() } } }
            : {}),
      })
    } catch (error) {
      this.attachments.delete(stored.id)
      await this.options.store.remove(`${this.root}${stored.id}.json`).catch(() => undefined)
      this.options.log.warn("attachment.stage.failed", { error })
      report(rejection(tx, error))
      return
    }
    this.options.onChange(stored.id, [])
    report(result(tx, "confirmed"))
  }

  /**
   * Upload a video's poster (a JPEG the UI made) as a photo and resolve with
   * its file's unique ID, or undefined when there is none or it failed. Its
   * job is released once it is done: only the ID is needed.
   */
  private uploadThumbnail(attachmentId: string, thumbnail: Blob | undefined): Promise<string | undefined> | undefined {
    if (!thumbnail || thumbnail.size === 0 || thumbnail.size > ATTACHMENT_THUMBNAIL_MAX_BYTES) return undefined
    if (thumbnail.type !== "image/jpeg" && thumbnail.type !== "image/png") return undefined
    const { media } = this.options
    const id = `${attachmentId}_poster`
    return media
      .startUpload({ id, source: thumbnail, fileName: "poster.jpg", mimeType: thumbnail.type, kind: uploadKindFor("photo") })
      .then(() => media.uploadCompletion(id))
      .then(
        (complete) => complete.fileUniqueId || undefined,
        (error: unknown) => {
          this.options.log.warn("attachment.poster.failed", { error })
          return undefined
        },
      )
      .finally(() => void media.releaseUpload(id).catch(() => undefined))
  }

  private async send(tx: TxId, intent: Extract<Intent, { kind: "sendMedia" }>, report: IntentReport, now: number) {
    const { db, auth, realtime, userId } = this.options
    const rows: RowKey[] = [rowKey("message", sentMessageRowId(intent.chatId, intent.clientKey))]
    const existing = this.recordFor(intent.chatId, intent.clientKey)
    if (existing) {
      // A retried command: follow the send that is already committed.
      report(result(tx, "accepted", { rows }))
      report(await this.outcome(tx, existing.id, rows))
      return
    }
    const stored = this.attachments.get(intent.attachmentId)
    if (!stored || this.claimed.has(stored.id) || this.isNamed(stored.id)) {
      report(result(tx, "rejected", { reason: "invalid" }))
      return
    }
    this.claimed.add(stored.id)
    const entities = entitiesToProtocol(intent.entities)
    const context: SendContext = {
      chatId: intent.chatId,
      peerId: inputPeerForChat(db, intent.chatId),
      clientKey: intent.clientKey,
      randomId: BigInt(intent.clientKey),
      temporaryMessageId: generateTempId(),
      temporarySendDate: intent.date ?? Math.floor(now / 1000),
      attachmentId: intent.attachmentId,
      info: stored.info,
      ...(intent.text ? { text: intent.text } : {}),
      ...(entities ? { entities } : {}),
      ...(intent.replyToMessageId ? { replyToMsgId: intent.replyToMessageId } : {}),
      ...(intent.groupedId ? { groupedId: BigInt(intent.groupedId) } : {}),
      ...(intent.silent === true ? { silent: true } : {}),
    }
    const record = this.recordOf(newHostRecordId("mediaSend", now), tx, context, { stage: "uploading" })
    this.uploads.set(context.randomId.toString(), { attachmentId: context.attachmentId, attachment: context.info })
    this.txs.set(context.randomId.toString(), tx)
    try {
      await db.commit(() => {
        const acceptedAt = realtime.admitSend(context)
        writeHostRecord(db, record.id, { kind: "mediaSend", tx, context, state: record.state }, acceptedAt)
        this.insertOptimistic(db, context, auth.getState().currentUserId ?? userId)
        // The composer's draft goes with the send, in the same commit.
        if (intent.draftRevision != null) consumeDraft(db, intent.chatId, intent.draftRevision)
      })
    } catch (error) {
      realtime.settleSend(context)
      this.uploads.delete(context.randomId.toString())
      this.txs.delete(context.randomId.toString())
      this.claimed.delete(stored.id)
      report(rejection(tx, error))
      return
    }
    this.sends.set(record.id, record)
    this.claimed.delete(stored.id)
    if (stored.waiting) this.options.onWaiting()
    void this.options.track(
      db.promoteResidentMessageWindowToLatest(context.chatId).catch((error: unknown) => {
        this.options.log.warn("media.send.window.failed", { error })
      }),
    )
    if (intent.draftRevision != null) rows.push(rowKey("draft", intent.chatId))
    report(result(tx, "accepted", { rows }))
    this.drive(record.id)
    report(await this.outcome(tx, record.id, rows))
  }

  retry(tx: TxId, chatId: ChatID, clientKey: string, report: IntentReport): Promise<void> | undefined {
    const record = this.recordFor(chatId, clientKey)
    return record ? this.retryRecord(tx, record, report) : undefined
  }

  private async retryRecord(tx: TxId, record: SendRecord, report: IntentReport): Promise<void> {
    const { chatId, clientKey } = record.context
    const rows: RowKey[] = [rowKey("message", sentMessageRowId(chatId, clientKey))]
    if (record.state.stage === "failed") {
      const job = this.options.media.uploads.get(record.context.attachmentId)
      if (!job || job.state === "canceled") {
        report(result(tx, "rejected", { reason: "invalid" }))
        return
      }
      await this.options.media.retryUpload(record.context.attachmentId)
      try {
        await this.setStage(record, { stage: "uploading" }, MessageSendingStatus.Sending)
      } catch (error) {
        report(rejection(tx, error))
        return
      }
      this.drive(record.id)
    }
    report(result(tx, "accepted", { rows }))
    report(await this.outcome(tx, record.id, rows))
  }

  cancel(chatId: ChatID, clientKey: string): Promise<"cancelled" | MessageID | "unknown"> | undefined {
    const record = this.recordFor(chatId, clientKey)
    if (!record) return undefined
    return this.cancelRecord(record)
  }

  // -------------------------------------------------------------------------

  private async cancelRecord(record: SendRecord): Promise<"cancelled" | MessageID | "unknown"> {
    const running = this.running.get(record.id)
    const job = this.options.media.uploads.get(record.context.attachmentId)
    if (running && job?.state === "complete" && !this.options.realtime.cancelUnsent(record.context)) {
      // The message may be on the wire: let it land, then delete it there.
      const outcome = await running
      const landed = this.options.identity.serverKeyFor(record.context.clientKey)
      if (outcome === "sent" && landed) return makeMessageId(landed.slice(landed.indexOf(":") + 1))
      if (outcome !== "failed") return "unknown"
    }
    await this.options.media.cancelUpload(record.context.attachmentId).catch(() => undefined)
    await this.discard(record)
    return "cancelled"
  }

  /** Nothing is left of it: neither its message nor its bytes. */
  private async discard(record: SendRecord) {
    const { db } = this.options
    const { chatId, temporaryMessageId } = record.context
    await readBeforeRemoval(db, chatId, temporaryMessageId)
    await db.commit(() => {
      deleteHostRecord(db, record.id)
      removeLocalMessage(db, chatId, temporaryMessageId)
    })
    this.sends.delete(record.id)
    this.uploads.delete(record.context.randomId.toString())
    this.txs.delete(record.context.randomId.toString())
    await this.forget(record.context.attachmentId)
  }

  private recordOf(id: string, tx: TxId | undefined, context: SendContext, state: SendState): SendRecord {
    const { threads } = this.options
    return {
      id,
      ...(tx ? { tx } : {}),
      state,
      get context() {
        return threads.inPlace(context)
      },
    }
  }

  private hasRow(record: SendRecord) {
    const { db } = this.options
    return db.get(db.ref(DbObjectKind.Message, rowOf(record))) != null
  }

  private recordFor(chatId: ChatID, clientKey: string): SendRecord | undefined {
    for (const send of this.sends.values()) {
      if (send.context.chatId === chatId && send.context.clientKey === clientKey) return send
    }
    return undefined
  }

  private remember(record: PendingTransaction) {
    const payload = hostRecordPayload(record)
    if (payload?.kind !== "mediaSend") return
    const context = payload.context as SendContext
    const send = this.recordOf(record.id, payload.tx, context, (payload.state as SendState | undefined) ?? { stage: "uploading" })
    this.sends.set(send.id, send)
    this.uploads.set(context.randomId.toString(), { attachmentId: context.attachmentId, attachment: context.info })
    if (payload.tx) this.txs.set(context.randomId.toString(), payload.tx)
  }

  private messageKeysFor(attachmentId: string): string[] {
    for (const send of this.sends.values()) {
      if (send.context.attachmentId === attachmentId) return [rowOf(send)]
    }
    return []
  }

  /** The intent's result once its send ends (or the core stops: none). */
  private async outcome(tx: TxId, recordId: string, rows: RowKey[]): Promise<IntentResult> {
    const running = this.running.get(recordId)
    if (!running) {
      const record = this.sends.get(recordId)
      return record?.state.stage === "failed"
        ? result(tx, "rejected", { reason: "server", rows })
        : result(tx, "confirmed", { rows })
    }
    const outcome = await running
    if (outcome === "sent") return result(tx, "confirmed", { rows })
    if (outcome === "failed") return result(tx, "rejected", { reason: "server", rows })
    return result(tx, "uncertain", { rows })
  }

  /** Upload, then send, once. The message keeps the place in its chat it has, or takes one (a retry) at the end. */
  private drive(recordId: string) {
    if (this.running.has(recordId)) return
    const record = this.sends.get(recordId)
    if (!record) return
    const { realtime } = this.options
    realtime.admitSend(record.context)
    const settled = this.deliver(record)
      .catch((error: unknown): "stopped" => {
        this.options.log.warn("media.send.failed", { error })
        return "stopped"
      })
      .finally(() => realtime.settleSend(record.context))
    this.running.set(recordId, settled)
    if (this.running.size === 1) this.options.onSending()
    void this.options.track(
      settled.finally(() => {
        this.running.delete(recordId)
        if (this.running.size === 0) this.options.onSending()
      }),
    )
  }

  private async deliver(record: SendRecord): Promise<"sent" | "failed" | "stopped"> {
    const { media, realtime } = this.options
    if (this.stopped || !this.sends.has(record.id)) return "stopped"
    let complete: UploadComplete
    try {
      complete = await media.uploadCompletion(record.context.attachmentId)
    } catch (error) {
      const code = (error as { code?: string } | undefined)?.code
      if (this.stopped || code === "closed") return "stopped"
      if (code === "canceled") return "stopped"
      return await this.fail(record, code ?? "upload")
    }
    const input = inputMediaFor(complete)
    if (!input) return await this.fail(record, "media")
    if (this.stopped) return "stopped"
    const { clientKey, attachmentId, info: _info, ...context } = record.context
    const transaction = sendMediaMessage({ ...context, media: input })
    try {
      await realtime.execute(
        hostSend(transaction, record.id, {
          afterApply: (rpcResult) => {
            if (rpcResult?.oneofKind !== "sendMessage") return
            for (const update of rpcResult.sendMessage.updates) {
              if (
                update.update.oneofKind === "updateMessageId" &&
                update.update.updateMessageId.randomId === record.context.randomId
              ) {
                this.options.identity.register(
                  messageKey(record.context.chatId, makeMessageId(update.update.updateMessageId.messageId)),
                  clientKey,
                )
              }
            }
          },
        }),
      )
    } catch (error) {
      const kind = error instanceof TransactionFailure ? error.kind : "ambiguous-result"
      // The record went with a refusal, of the message or of the thread it was for; `fail` keeps it for a retry.
      return kind === "rpc-error" || kind === "invalid" || kind === "dependency-failed" ? await this.fail(record, "server") : "stopped"
    }
    // Sent: the record went with the result. Keep the bytes as the server's file, then let the upload go.
    this.sends.delete(record.id)
    this.uploads.delete(record.context.randomId.toString())
    this.txs.delete(record.context.randomId.toString())
    await this.keepSentBytes(attachmentId, complete).catch(() => undefined)
    await this.forget(attachmentId)
    return "sent"
  }

  /** The bytes just sent, cached under the server's file, so the sent row shows without a download. */
  private async keepSentBytes(attachmentId: string, complete: UploadComplete) {
    const job = this.options.media.uploads.get(attachmentId)
    const blob = job ? await this.options.store.blob(job.sourcePath) : undefined
    if (!blob) return
    const media = complete.media
    if (media.oneofKind === "photo") {
      const sizes = media.photo.sizes.filter((size) => size.type !== "s")
      const largest = sizes.reduce<(typeof sizes)[number] | undefined>(
        (best, size) => (!best || size.w * size.h > best.w * best.h ? size : best),
        undefined,
      )
      const fileUniqueId = largest?.fileUniqueId || media.photo.fileUniqueId
      if (largest && fileUniqueId) await this.options.media.cache.put({ fileUniqueId, variant: largest.type }, blob)
      return
    }
    if (complete.fileUniqueId) await this.options.media.cache.put({ fileUniqueId: complete.fileUniqueId, variant: "file" }, blob)
  }

  /** Its message says so and can be sent again. Without one (its chat went meanwhile) there is nothing to send. */
  private async fail(record: SendRecord, failure: string): Promise<"failed"> {
    const kept = this.hasRow(record)
      ? this.setStage(record, { stage: "failed", failure }, MessageSendingStatus.Failed)
      : this.discard(record)
    await kept.catch(() => undefined)
    return "failed"
  }

  private async setStage(record: SendRecord, state: SendState, status: MessageSendingStatus) {
    const { db } = this.options
    await db.commit(() => {
      writeHostRecord(
        db,
        record.id,
        { kind: "mediaSend", ...(record.tx ? { tx: record.tx } : {}), context: record.context, state },
        db.get(db.ref(DbObjectKind.PendingTransaction, record.id))?.createdAt ?? this.options.now(),
      )
      const message = db.get(db.ref(DbObjectKind.Message, rowOf(record)))
      if (message) db.update({ ...message, status })
    })
    record.state = state
    this.sends.set(record.id, record)
  }

  private insertOptimistic(db: Db, context: SendContext, fromId: UserID) {
    db.insert({
      kind: DbObjectKind.Message,
      id: messageKey(context.chatId, context.temporaryMessageId),
      messageId: context.temporaryMessageId,
      randomId: context.randomId,
      fromId,
      chatId: context.chatId,
      ...(context.text ? { message: context.text } : {}),
      out: true,
      date: context.temporarySendDate,
      ...(context.replyToMsgId ? { replyToMsgId: context.replyToMsgId } : {}),
      ...(context.entities ? { entities: context.entities } : {}),
      ...(context.groupedId ? { groupedId: context.groupedId } : {}),
      ...(context.silent ? { sendMode: MessageSendMode.MODE_SILENT } : {}),
      status: MessageSendingStatus.Sending,
    })
    const chat = db.get(db.ref(DbObjectKind.Chat, context.chatId))
    if (chat) db.update({ ...chat, lastMsgId: context.temporaryMessageId, date: context.temporarySendDate })
  }

  /** Forget an attachment: its upload (cancelled if unfinished), its bytes and its info. */
  private async forget(attachmentId: string) {
    const waited = this.attachments.get(attachmentId)?.waiting !== undefined
    this.attachments.delete(attachmentId)
    if (waited) this.options.onWaiting()
    await this.options.media.releaseUpload(attachmentId).catch(() => undefined)
    await this.options.store.remove(`${this.root}${attachmentId}.json`).catch(() => undefined)
    this.options.onChange(attachmentId, [])
  }
}
