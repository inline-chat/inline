import { StickerFormat, type Sticker, type StickerPack } from "@inline-chat/protocol/core"
import type { DbSticker, DbStickerPack } from "@in/server/db/schema"

/** A sticker with what is needed to send it to a client. */
export type DbStickerWithFile = DbSticker & { file: { fileSize: number | null } | null }
/** A message's sticker. */
export type DbMessageSticker = DbStickerWithFile & { isTakenDown: boolean }

/** Shown in place of a sticker whose pack was taken down. */
export const REMOVED_STICKER_TEXT = "This sticker was removed"

const FORMATS = {
  still: StickerFormat.STILL,
  animated_webp: StickerFormat.ANIMATED_WEBP,
  lottie: StickerFormat.LOTTIE,
  webm: StickerFormat.WEBM,
} as const

/** Undefined for a sticker that isn't ready. */
export function encodeSticker(sticker: DbStickerWithFile, options: { keywords: boolean }): Sticker | undefined {
  if (sticker.state !== "ready" || !sticker.format || !sticker.file) return undefined
  return {
    id: sticker.id,
    packId: sticker.packId,
    emojis: sticker.emojis,
    keywords: options.keywords ? sticker.keywords : [],
    format: FORMATS[sticker.format],
    w: sticker.width ?? 0,
    h: sticker.height ?? 0,
    size: sticker.file.fileSize ?? 0,
  }
}

export type StickerPackFacts = {
  ready: number
  pending: number
  failed: number
  cover: DbStickerWithFile | undefined
  added: boolean
}

export function encodeStickerPack(pack: DbStickerPack, facts: StickerPackFacts, userId: number): StickerPack {
  return {
    id: pack.id,
    title: pack.title,
    slug: pack.slug,
    version: pack.version,
    count: facts.ready,
    cover: facts.cover && encodeSticker(facts.cover, { keywords: true }),
    editable: pack.creatorId === userId && pack.telegramName === null,
    added: facts.added,
    sourceUrl: pack.sourceUrl ?? undefined,
    pending: facts.pending,
    failed: facts.failed,
  }
}
