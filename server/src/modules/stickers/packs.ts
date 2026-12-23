import type { InputSticker, StickerPack } from "@inline-chat/protocol/core"
import { db } from "@in/server/db"
import type { Transaction } from "@in/server/db/types"
import {
  documents,
  files,
  stickerPacks,
  stickerReports,
  stickers,
  userStickerPacks,
  type DbStickerPack,
} from "@in/server/db/schema"
import { areStickersEnabled } from "@in/server/env"
import { looksSealed } from "@in/server/modules/encryption/contentEncryption"
import { InMemoryRateLimiter } from "@in/server/modules/oauth/rateLimiter"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import { Log } from "@in/server/utils/log"
import { and, asc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm"
import { nanoid } from "nanoid"
import { MAX_STICKER_SOURCE_BYTES } from "./media/limits"
import {
  addPackToLibrary,
  encodePackForUser,
  notifyLibraryChanged,
  notifyPackChanged,
  randomStickerId,
} from "./stickersModel"
import { TelegramBotStickerSource, telegramPackName, type TelegramStickerSet, type TelegramStickerSource } from "./telegram"
import { wakeStickerWorker } from "./worker"

const log = new Log("stickers")

export const MAX_STICKERS_IN_PACK = 120
const MAX_REPORT_LENGTH = 1000
/** How often one person can report a pack. */
const MAX_REPORTS = 5
/** A pack read from Telegram this recently isn't read again. */
const REFRESH_AFTER_MS = 10 * 60_000

const importLimiter = new InMemoryRateLimiter({ capacity: 10_000 })
const saveLimiter = new InMemoryRateLimiter({ capacity: 10_000 })
const HOUR_MS = 60 * 60_000

type Caller = { userId: number; sessionId: number }

const reason = (text: string) => RealtimeRpcError.BadRequestWithReason(text)
const libraryFull = () => reason("Your sticker library is full. Remove a pack first.")
const unavailable = () => reason("This sticker pack isn't available.")
const newSlug = () => nanoid(12)
const requireEnabled = () => {
  if (!areStickersEnabled()) throw reason("Stickers aren't available yet.")
}

export async function importTelegramPack(
  input: { url: string; rightsConfirmed: boolean },
  caller: Caller,
  source: TelegramStickerSource | undefined = TelegramBotStickerSource.fromEnvironment(),
): Promise<StickerPack> {
  requireEnabled()
  const { userId } = caller
  const requested = telegramPackName(input.url)
  if (!requested) throw reason("That isn't a link to a Telegram sticker pack.")
  if (!input.rightsConfirmed) throw RealtimeRpcError.BadRequest()

  let pack = await findTelegramPack(requested)
  let isChanged = false
  if (pack?.takenDownAt) throw reason("This pack was removed from Inline and can't be added.")
  if (!pack || pack.deletedAt || !pack.refreshedAt || pack.refreshedAt.getTime() < Date.now() - REFRESH_AFTER_MS) {
    if (!source) throw reason("Importing from Telegram isn't set up on this server.")
    const limit = importLimiter.consume({ key: `${userId}`, nowMs: Date.now(), rule: { max: 30, windowMs: HOUR_MS } })
    if (!limit.allowed) throw RealtimeRpcError.RateLimit(limit.retryAfterSeconds)
    const set = await source.getStickerSet(requested)
    if (!set?.stickers.length) throw reason("Telegram has no sticker pack with this link.")
    ;({ pack, isChanged } = await copyTelegramSet(set, userId))
    wakeStickerWorker()
  }

  const isAdded = await db.transaction((tx) => addPackToLibrary(tx, userId, pack.id))
  // The others who have the pack hear of its changes either way.
  if (isChanged) announce(pack.id)
  else if (isAdded) notifyLibraryChanged(userId)
  if (!isAdded) throw libraryFull()
  return encodePackForUser(pack, userId)
}

const announce = (packId: bigint) =>
  void notifyPackChanged(packId).catch((error) => log.warn("pack change was not announced", { error }))

async function findTelegramPack(name: string): Promise<DbStickerPack | undefined> {
  const [pack] = await db.select().from(stickerPacks).where(eq(stickerPacks.telegramName, name.toLowerCase())).limit(1)
  return pack
}

/** Makes the pack match its Telegram set. Stickers it already has keep their ids and files. */
async function copyTelegramSet(set: TelegramStickerSet, userId: number): Promise<{ pack: DbStickerPack; isChanged: boolean }> {
  const now = new Date()
  const given = [...set.title.trim()].slice(0, 64).join("")
  const title = given && !looksSealed(given) ? given : set.name
  const telegramName = set.name.toLowerCase()
  // Telegram can list one file twice in a set; a pack has it once.
  const wanted = [...new Map(set.stickers.slice(0, MAX_STICKERS_IN_PACK).map((sticker) => [sticker.uniqueId, sticker])).values()]
  return db.transaction(async (tx) => {
    const [created] = await tx.insert(stickerPacks).values({
      id: randomStickerId(),
      slug: newSlug(),
      title,
      creatorId: userId,
      telegramName,
      sourceUrl: `https://t.me/addstickers/${set.name}`,
      rightsConfirmedAt: now,
      refreshedAt: now,
    }).onConflictDoNothing({ target: stickerPacks.telegramName }).returning({ id: stickerPacks.id })
    const [before] = await tx.select().from(stickerPacks).where(eq(stickerPacks.telegramName, telegramName)).for("update")
    if (!before) throw new Error("sticker pack was not stored")
    const listed = await tx.select().from(stickers)
      .where(and(eq(stickers.packId, before.id), isNotNull(stickers.position))).orderBy(asc(stickers.position))
    const isSame = !created && title === before.title && !before.deletedAt && listed.length === wanted.length &&
      listed.every((row, at) =>
        row.state === "ready" && row.telegramUniqueId === wanted[at]!.uniqueId && row.emojis[0] === wanted[at]!.emoji)
    const [pack] = await tx.update(stickerPacks).set({
      title, refreshedAt: now, deletedAt: null, version: created || isSame ? before.version : before.version + 1,
    }).where(eq(stickerPacks.id, before.id)).returning()
    if (!pack) throw new Error("sticker pack was not stored")
    if (isSame) return { pack, isChanged: false }

    await tx.update(stickers).set({ position: null }).where(eq(stickers.packId, pack.id))
    await tx.insert(stickers).values(wanted.map((sticker, position) => ({
      id: randomStickerId(),
      packId: pack.id,
      position,
      emojis: [sticker.emoji],
      keywords: [],
      telegramFileId: sticker.fileId,
      telegramUniqueId: sticker.uniqueId,
    }))).onConflictDoUpdate({
      target: [stickers.packId, stickers.telegramUniqueId],
      set: {
        position: sql`excluded.position`,
        emojis: sql`excluded.emojis`,
        telegramFileId: sql`excluded.telegram_file_id`,
        // One that failed before gets another try.
        state: sql`case when ${stickers.state} = 'failed' then 'pending' else ${stickers.state} end`,
        attempts: sql`case when ${stickers.state} = 'failed' then 0 else ${stickers.attempts} end`,
        dueAt: sql`case when ${stickers.state} = 'failed' then now() else ${stickers.dueAt} end`,
      },
    })
    return { pack, isChanged: true }
  })
}

export type SavePackInput = {
  packId?: bigint
  randomId?: bigint
  title: string
  stickers: readonly InputSticker[]
  rightsConfirmed: boolean
}

export async function savePack(input: SavePackInput, caller: Caller): Promise<StickerPack> {
  requireEnabled()
  const { userId } = caller
  const title = input.title.trim()
  if (!title || [...title].length > 64 || looksSealed(title)) throw reason("A pack's name has 1 to 64 characters.")
  if (input.stickers.length > MAX_STICKERS_IN_PACK) throw reason(`A pack holds at most ${MAX_STICKERS_IN_PACK} stickers.`)
  const items = input.stickers.map((sticker) => ({
    stickerId: sticker.source.oneofKind === "stickerId" ? sticker.source.stickerId : undefined,
    documentId: sticker.source.oneofKind === "documentId" ? Number(sticker.source.documentId) : undefined,
    emojis: validEmojis(sticker.emojis),
    keywords: validKeywords(sticker.keywords),
  }))
  const documentIds = items.flatMap((item) => item.documentId ?? [])
  if (items.some((item) => (item.stickerId === undefined) === (item.documentId === undefined))) throw RealtimeRpcError.BadRequest()
  if (new Set(documentIds).size !== documentIds.length) throw RealtimeRpcError.BadRequest()
  if (documentIds.length && !input.rightsConfirmed) throw RealtimeRpcError.BadRequest()
  await requireOwnDocuments(documentIds, userId)
  const limit = saveLimiter.consume({ key: `${userId}`, nowMs: Date.now(), rule: { max: 300, windowMs: HOUR_MS } })
  if (!limit.allowed) throw RealtimeRpcError.RateLimit(limit.retryAfterSeconds)

  const pack = await db.transaction(async (tx) => {
    const { pack, isNew } = await openPackForSaving(tx, { ...input, title }, userId)
    const current = await tx.select().from(stickers).where(eq(stickers.packId, pack.id))
    const byId = new Map(current.map((row) => [row.id, row]))
    const byDocument = new Map(current.flatMap((row) => row.sourceDocumentId === null ? [] : [[row.sourceDocumentId, row] as const]))

    await tx.update(stickers).set({ position: null }).where(eq(stickers.packId, pack.id))
    const named = new Set<bigint>()
    let addsFiles = false
    for (const [position, item] of items.entries()) {
      // A repeated save finds the document's sticker from the first time.
      const existing = item.stickerId === undefined ? byDocument.get(item.documentId!) : byId.get(item.stickerId)
      const facts = { position, emojis: item.emojis, keywords: item.keywords }
      if (existing) {
        named.add(existing.id)
        // One that failed before gets another try.
        const again = existing.state === "failed" ? { state: "pending" as const, attempts: 0, dueAt: new Date() } : {}
        await tx.update(stickers).set({ ...facts, ...again }).where(eq(stickers.id, existing.id))
      } else if (item.stickerId !== undefined) throw RealtimeRpcError.BadRequest()
      else {
        addsFiles = true
        await tx.insert(stickers).values({ id: randomStickerId(), packId: pack.id, sourceDocumentId: item.documentId!, ...facts })
      }
    }
    // The creator just said it for these files too. The first time is when the pack was made.
    if (addsFiles && !isNew) {
      await tx.update(stickerPacks).set({ rightsConfirmedAt: new Date() }).where(eq(stickerPacks.id, pack.id))
    }
    // An edit isn't shown stickers still being prepared, so leaving one out doesn't mean it should go. A new pack
    // sent again names all it wants.
    const waiting = input.packId === undefined ? [] : current
      .filter((row) => row.state === "pending" && row.position !== null && !named.has(row.id))
      .sort((a, b) => a.position! - b.position!)
    if (items.length + waiting.length > MAX_STICKERS_IN_PACK) throw reason(`A pack holds at most ${MAX_STICKERS_IN_PACK} stickers.`)
    for (const [index, row] of waiting.entries()) {
      await tx.update(stickers).set({ position: items.length + index }).where(eq(stickers.id, row.id))
    }
    if (isNew && !await addPackToLibrary(tx, userId, pack.id)) throw libraryFull()
    return pack
  })
  if (documentIds.length) wakeStickerWorker()
  announce(pack.id)
  return encodePackForUser(pack, userId)
}

async function openPackForSaving(tx: Transaction, input: SavePackInput, userId: number): Promise<{ pack: DbStickerPack; isNew: boolean }> {
  if (input.packId === undefined) {
    if (!input.stickers.length) throw reason("Add at least one sticker.")
    if (!input.randomId || input.randomId <= 0n) throw RealtimeRpcError.BadRequest()
    const [created] = await tx.insert(stickerPacks).values({
      id: input.randomId,
      slug: newSlug(),
      title: input.title,
      creatorId: userId,
      rightsConfirmedAt: new Date(),
    }).onConflictDoNothing().returning()
    if (created) return { pack: created, isNew: true }
  }
  const [pack] = await tx.update(stickerPacks)
    .set({ title: input.title, version: sql`${stickerPacks.version} + 1` })
    .where(and(
      eq(stickerPacks.id, input.packId ?? input.randomId!),
      eq(stickerPacks.creatorId, userId),
      sql`${stickerPacks.telegramName} is null and ${stickerPacks.deletedAt} is null and ${stickerPacks.takenDownAt} is null`,
    ))
    .returning()
  if (!pack) throw unavailable()
  return { pack, isNew: false }
}

async function requireOwnDocuments(ids: number[], userId: number): Promise<void> {
  if (!ids.length) return
  const rows = await db.select({ size: files.fileSize }).from(documents)
    .innerJoin(files, eq(files.id, documents.fileId))
    .where(and(inArray(documents.id, ids), eq(files.userId, userId)))
  if (rows.length !== ids.length) throw RealtimeRpcError.MediaNotOwned()
  if (rows.some((row) => (row.size ?? 0) > MAX_STICKER_SOURCE_BYTES)) throw reason("A sticker's file can be at most 10 MB.")
}

const EMOJI = /^(?:\p{Emoji}|\p{Emoji_Component})+$/u
const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" })

function validEmojis(values: readonly string[]): string[] {
  const emojis = [...new Set(values.map((value) => value.trim()))]
  const valid = emojis.every((emoji) =>
    emoji.length <= 32 && EMOJI.test(emoji) && /[^0-9#*]/u.test(emoji) && [...graphemes.segment(emoji)].length === 1)
  if (!emojis.length || emojis.length > 20 || !valid) throw reason("Each sticker needs 1 to 20 emoji.")
  return emojis
}

function validKeywords(values: readonly string[]): string[] {
  const keywords = [...new Set(values.map((value) => value.trim().toLowerCase()).filter(Boolean))]
  if (keywords.length > 20 || keywords.some((word) => word.length > 32)) {
    throw reason("A sticker can have 20 keywords of up to 32 characters.")
  }
  return keywords
}

export async function deletePack(packId: bigint, caller: Caller): Promise<void> {
  const holders = await db.transaction(async (tx) => {
    const [pack] = await tx.update(stickerPacks)
      .set({ deletedAt: new Date() })
      .where(and(eq(stickerPacks.id, packId), eq(stickerPacks.creatorId, caller.userId), sql`${stickerPacks.telegramName} is null`))
      .returning({ id: stickerPacks.id })
    if (!pack) throw unavailable()
    return tx.delete(userStickerPacks).where(eq(userStickerPacks.packId, packId)).returning({ userId: userStickerPacks.userId })
  })
  for (const { userId } of holders) notifyLibraryChanged(userId)
}

export async function reportPack(input: { packId: bigint; reason: string }, caller: Caller): Promise<void> {
  const text = input.reason.trim()
  if (!text || text.length > MAX_REPORT_LENGTH || looksSealed(text)) throw reason(`Say what is wrong in up to ${MAX_REPORT_LENGTH} characters.`)
  // One its creator deleted is still in messages, so it can still be reported.
  const [pack] = await db.select({ id: stickerPacks.id, slug: stickerPacks.slug }).from(stickerPacks)
    .where(and(eq(stickerPacks.id, input.packId), isNull(stickerPacks.takenDownAt)))
  if (!pack) throw unavailable()
  const earlier = await db.select({ reason: stickerReports.reason }).from(stickerReports)
    .where(and(eq(stickerReports.packId, pack.id), eq(stickerReports.userId, caller.userId)))
  // Sent again, as after a lost answer.
  if (earlier.some((report) => report.reason === text)) return
  if (earlier.length >= MAX_REPORTS) throw reason("You already reported this pack several times.")
  await db.insert(stickerReports).values({ packId: pack.id, userId: caller.userId, reason: text })
  log.warn("sticker pack reported", { slug: pack.slug })
}

/** Stops serving a pack and its stickers, in messages too, and keeps its Telegram pack from coming back. */
export async function takeDownPack(packId: bigint): Promise<boolean> {
  const [pack] = await db.update(stickerPacks).set({ takenDownAt: new Date(), version: sql`${stickerPacks.version} + 1` })
    .where(eq(stickerPacks.id, packId)).returning({ id: stickerPacks.id })
  if (!pack) return false
  await notifyPackChanged(packId)
  return true
}
