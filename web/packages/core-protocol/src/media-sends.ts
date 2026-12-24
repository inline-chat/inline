/**
 * Sending attachments: their IDs, the intents of one send, album grouping,
 * and the optimistic row. A module of its own because only the attachment
 * code uses it, after the first paint (`later` in web/vite.config.ts).
 */

import type { ChatID, MessageID, UserID } from "@inline/ids"
import type { MediaContent } from "./content"
import type { AttachmentId, AttachmentInfo, AttachmentKind } from "./data"
import { type Entity, type Intent, type MessageRow, sentMessageRowId, type TxId } from "./index"

const ATTACHMENT_ID = /^[a-f0-9]{24}$/

export const isAttachmentId = (value: unknown): value is AttachmentId =>
  typeof value === "string" && ATTACHMENT_ID.test(value)

/** A fresh attachment ID: 96 random bits, lowercase hex. */
export const newAttachmentId = (): AttachmentId => {
  const bytes = new Uint8Array(12)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")
}

/**
 * The intents for a message with attachments, as the Mac sends it: one
 * message per attachment, the text, entities and reply on the first. With no
 * attachments, nothing (send a `sendText`).
 */
export const mediaSendIntents = (input: {
  chatId: ChatID
  text?: string
  entities?: Entity[]
  replyToMessageId?: MessageID
  date?: number
  /** The composer's draft revision: consumed by the first send's commit (see `sendText.draftRevision`). */
  draftRevision?: number
  attachments: readonly { attachmentId: AttachmentId; clientKey: string; groupedId?: string }[]
  /** Every send without notifying the recipients. */
  silent?: boolean
}): Array<{
  kind: "sendMedia"
  chatId: ChatID
  clientKey: string
  attachmentId: AttachmentId
  groupedId?: string
  silent?: boolean
  text?: string
  entities?: Entity[]
  replyToMessageId?: MessageID
  date?: number
  draftRevision?: number
}> =>
  input.attachments.map((attachment, index) => ({
    kind: "sendMedia" as const,
    chatId: input.chatId,
    clientKey: attachment.clientKey,
    attachmentId: attachment.attachmentId,
    ...(attachment.groupedId ? { groupedId: attachment.groupedId } : {}),
    ...(input.silent ? { silent: true } : {}),
    ...(index === 0 && input.text ? { text: input.text } : {}),
    ...(index === 0 && input.entities && input.entities.length > 0 ? { entities: input.entities } : {}),
    ...(index === 0 && input.replyToMessageId ? { replyToMessageId: input.replyToMessageId } : {}),
    ...(input.date != null ? { date: input.date } : {}),
    ...(index === 0 && input.draftRevision != null ? { draftRevision: input.draftRevision } : {}),
  }))

/** The most items one album holds (Mac `MessageAlbums.maxSize`). */
export const ALBUM_SEND_MAX = 10

/**
 * Album ids for attachments sent together (Mac `albumSendRuns`): each run
 * of consecutive photos, videos and files, at most ten, gets one random
 * positive int64 when it has two or more; a voice note sends alone.
 */
export const albumGroupIds = (kinds: readonly AttachmentKind[], random: () => bigint = randomGroupedId): (string | undefined)[] => {
  const eligible = (kind: AttachmentKind | undefined) => kind === "photo" || kind === "video" || kind === "document"
  const ids: (string | undefined)[] = kinds.map(() => undefined)
  let start = 0
  while (start < kinds.length) {
    if (!eligible(kinds[start])) {
      start++
      continue
    }
    let end = start
    while (end + 1 < kinds.length && end + 1 - start < ALBUM_SEND_MAX && eligible(kinds[end + 1])) end++
    if (end > start) {
      const id = random().toString()
      for (let i = start; i <= end; i++) ids[i] = id
    }
    start = end + 1
  }
  return ids
}

/** A random positive int64. */
export const randomGroupedId = (): bigint => {
  const bytes = new Uint8Array(8)
  crypto.getRandomValues(bytes)
  let value = 0n
  for (const byte of bytes) value = (value << 8n) | BigInt(byte)
  value &= 0x7fff_ffff_ffff_ffffn
  return value === 0n ? 1n : value
}

/**
 * The optimistic row for a `sendMedia` intent, from the attachment's info
 * (the `media` query of the attachment gives it to the UI). The core commits
 * the same row.
 */
export const optimisticMediaRow = (
  intent: Extract<Intent, { kind: "sendMedia" }>,
  attachment: AttachmentInfo,
  fromId: UserID,
  /** Seconds since the epoch. */
  date: number,
  /** The intent's transaction ID, when known (`MessageRow.tx`). */
  tx?: TxId,
): MessageRow => {
  const media = localMedia(attachment)
  return {
    kind: "message",
    id: sentMessageRowId(intent.chatId, intent.clientKey),
    chatId: intent.chatId,
    clientKey: intent.clientKey,
    fromId,
    out: true,
    date,
    text: intent.text ?? "",
    ...(intent.entities && intent.entities.length > 0 ? { entities: intent.entities } : {}),
    ...(intent.replyToMessageId ? { replyToMessageId: intent.replyToMessageId } : {}),
    ...(intent.groupedId ? { groupedId: intent.groupedId } : {}),
    ...(intent.silent ? { silent: true } : {}),
    state: "sending",
    ...(media ? { media } : {}),
    upload: { attachmentId: intent.attachmentId, attachment },
    ...(tx ? { tx } : {}),
  }
}

/** `MessageRow.media` describing a local attachment, so a row has its final size at once. */
export const localMedia = (attachment: AttachmentInfo): MediaContent | undefined => {
  const local = "0" as never
  switch (attachment.kind) {
    case "photo":
      return attachment.width && attachment.height
        ? {
            kind: "photo",
            photo: {
              id: local,
              ...(attachment.mimeType === "image/png" ? { format: "png" as const } : attachment.mimeType === "image/jpeg" ? { format: "jpeg" as const } : {}),
              ...(attachment.transparent !== undefined ? { transparent: attachment.transparent } : {}),
              sizes: [{ type: "f", width: attachment.width, height: attachment.height, size: attachment.size }],
              ...(attachment.preview ? { preview: attachment.preview } : {}),
            },
          }
        : undefined
    case "video":
      return {
        kind: "video",
        video: {
          id: local,
          width: attachment.width ?? 0,
          height: attachment.height ?? 0,
          duration: attachment.duration ?? 0,
          size: attachment.size,
          ...(attachment.preview
            ? {
                // The poster frame only: it has no stored size to download.
                thumbnail: { id: local, sizes: [], preview: attachment.preview },
              }
            : {}),
        },
      }
    case "document":
      return {
        kind: "document",
        document: { id: local, fileName: attachment.fileName, mimeType: attachment.mimeType, size: attachment.size },
      }
    case "voice":
      return {
        kind: "voice",
        voice: {
          id: local,
          duration: attachment.duration ?? 0,
          size: attachment.size,
          mimeType: attachment.mimeType,
          ...(attachment.waveform ? { waveform: attachment.waveform } : {}),
        },
      }
  }
}
