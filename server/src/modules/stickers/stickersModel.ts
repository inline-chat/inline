import { createHash } from "node:crypto"
import type { Sticker, StickerLibrary, StickerPack } from "@inline-chat/protocol/core"
import { areStickersEnabled } from "@in/server/env"
import { db } from "@in/server/db"
import type { Transaction } from "@in/server/db/types"
import {
  files,
  stickerPacks,
  stickers,
  userStickerPacks,
  userStickers,
  type DbStickerPack,
} from "@in/server/db/schema"
import { RealtimeUpdates } from "@in/server/realtime/message"
import { and, asc, count, desc, eq, inArray, isNotNull, isNull, sql, type SQL } from "drizzle-orm"
import { encodeSticker, encodeStickerPack, type DbMessageSticker, type DbStickerWithFile, type StickerPackFacts } from "./encode"

export const MAX_PACKS_IN_LIBRARY = 200
export const MAX_FAVORITES = 200
export const MAX_RECENTS = 40

/** A random positive int64, for ids that must not be guessable. */
export function randomStickerId(): bigint {
  const bytes = crypto.getRandomValues(new Uint8Array(8))
  bytes[0]! &= 0x7f
  return new DataView(bytes.buffer).getBigUint64(0) || 1n
}

/** Not deleted by its creator, and not taken down. */
export const isAvailable = and(isNull(stickerPacks.deletedAt), isNull(stickerPacks.takenDownAt))

export async function findPack(by: { id: bigint } | { slug: string }): Promise<DbStickerPack | undefined> {
  const [pack] = await db.select().from(stickerPacks)
    .where(and("id" in by ? eq(stickerPacks.id, by.id) : eq(stickerPacks.slug, by.slug), isAvailable))
    .limit(1)
  return pack
}

async function loadReadyStickers(where: SQL | undefined, order: SQL): Promise<DbStickerWithFile[]> {
  const rows = await db.select({ sticker: stickers, fileSize: files.fileSize })
    .from(stickers)
    .innerJoin(files, eq(files.id, stickers.fileId))
    .where(and(eq(stickers.state, "ready"), where))
    .orderBy(order)
  return rows.map(({ sticker, fileSize }) => ({ ...sticker, file: { fileSize } }))
}

const encodeAll = (rows: DbStickerWithFile[]): Sticker[] =>
  rows.flatMap((row) => encodeSticker(row, { keywords: true }) ?? [])

export async function packStickers(packId: bigint): Promise<Sticker[]> {
  return encodeAll(await loadReadyStickers(
    and(eq(stickers.packId, packId), isNotNull(stickers.position)),
    asc(stickers.position),
  ))
}

/** Packs as `userId` sees them, in the order given. */
export async function encodePacksForUser(packs: DbStickerPack[], userId: number): Promise<StickerPack[]> {
  if (!packs.length) return []
  const ids = packs.map((pack) => pack.id)
  const inPack = and(inArray(stickers.packId, ids), isNotNull(stickers.position))
  const [counts, coverRows, added] = await Promise.all([
    db.select({ packId: stickers.packId, state: stickers.state, count: count() })
      .from(stickers).where(inPack).groupBy(stickers.packId, stickers.state),
    db.selectDistinctOn([stickers.packId], { sticker: stickers, fileSize: files.fileSize })
      .from(stickers).innerJoin(files, eq(files.id, stickers.fileId))
      .where(and(inPack, eq(stickers.state, "ready")))
      .orderBy(stickers.packId, asc(stickers.position)),
    db.select({ packId: userStickerPacks.packId }).from(userStickerPacks)
      .where(and(eq(userStickerPacks.userId, userId), inArray(userStickerPacks.packId, ids))),
  ])
  const facts = new Map<bigint, StickerPackFacts>(
    ids.map((id) => [id, { ready: 0, pending: 0, failed: 0, cover: undefined, added: false }]),
  )
  for (const row of counts) facts.get(row.packId)![row.state] = row.count
  for (const row of coverRows) facts.get(row.sticker.packId)!.cover = { ...row.sticker, file: { fileSize: row.fileSize } }
  for (const row of added) facts.get(row.packId)!.added = true
  return packs.map((pack) => encodeStickerPack(pack, facts.get(pack.id)!, userId))
}

export async function encodePackForUser(pack: DbStickerPack, userId: number): Promise<StickerPack> {
  return (await encodePacksForUser([pack], userId))[0]!
}

const ofUser = (userId: number, listed: typeof userStickers.favoriteAt | typeof userStickers.usedAt, limit: number) =>
  db.select({ sticker: stickers, fileSize: files.fileSize })
    .from(userStickers)
    .innerJoin(stickers, eq(stickers.id, userStickers.stickerId))
    .innerJoin(stickerPacks, eq(stickerPacks.id, stickers.packId))
    .innerJoin(files, eq(files.id, stickers.fileId))
    .where(and(eq(userStickers.userId, userId), isNotNull(listed), isAvailable))
    .orderBy(desc(listed), desc(userStickers.stickerId))
    .limit(limit)
    .then((rows) => encodeAll(rows.map(({ sticker, fileSize }) => ({ ...sticker, file: { fileSize } }))))

export async function loadLibrary(userId: number): Promise<StickerLibrary> {
  return (await loadLibraryUnless(userId, undefined))!
}

/** Undefined when the library still has the hash the client knows. */
export async function loadLibraryUnless(userId: number, knownHash: bigint | undefined): Promise<StickerLibrary | undefined> {
  const [packRows, favorites, recents] = await Promise.all([
    db.select({ pack: stickerPacks }).from(userStickerPacks)
      .innerJoin(stickerPacks, eq(stickerPacks.id, userStickerPacks.packId))
      .where(and(eq(userStickerPacks.userId, userId), isAvailable))
      .orderBy(asc(userStickerPacks.position), desc(userStickerPacks.addedAt)),
    ofUser(userId, userStickers.favoriteAt, MAX_FAVORITES),
    ofUser(userId, userStickers.usedAt, MAX_RECENTS),
  ])
  const packs = packRows.map((row) => row.pack)
  const hash = libraryHash(packs, favorites, recents)
  // Counts and covers read every sticker of every pack, so only when something changed.
  return hash === knownHash ? undefined : { hash, packs: await encodePacksForUser(packs, userId), favorites, recents }
}

/** Changes whenever a client would show something different. */
function libraryHash(packs: DbStickerPack[], favorites: Sticker[], recents: Sticker[]): bigint {
  // A favorite's pack may not be in the library, so its own facts count too.
  const ofSticker = (sticker: Sticker) => [`${sticker.id}`, sticker.emojis, sticker.keywords]
  const facts = [packs.map((pack) => `${pack.id}.${pack.version}`), favorites.map(ofSticker), recents.map(ofSticker)]
  const digest = createHash("sha256").update(JSON.stringify(facts)).digest()
  return digest.readBigInt64BE(0) & 0x7fff_ffff_ffff_ffffn
}

/** Puts a pack at the top of a library. False when the library is full. */
export async function addPackToLibrary(tx: Transaction, userId: number, packId: bigint): Promise<boolean> {
  const rows = await tx.select({
    packId: userStickerPacks.packId, position: userStickerPacks.position,
    deletedAt: stickerPacks.deletedAt, takenDownAt: stickerPacks.takenDownAt,
  }).from(userStickerPacks).innerJoin(stickerPacks, eq(stickerPacks.id, userStickerPacks.packId))
    .where(eq(userStickerPacks.userId, userId))
    // The same order as in `orderLibrary`, so the two can't block each other.
    .orderBy(asc(userStickerPacks.packId)).for("update", { of: userStickerPacks })
  // Ones that are gone aren't shown, so they can't be removed to make room.
  const shown = rows.filter((row) => !row.deletedAt && !row.takenDownAt)
  if (shown.length >= MAX_PACKS_IN_LIBRARY && !rows.some((row) => row.packId === packId)) return false
  const position = rows.reduce((lowest, row) => Math.min(lowest, row.position), 1) - 1
  await tx.insert(userStickerPacks).values({ userId, packId, position }).onConflictDoUpdate({
    target: [userStickerPacks.userId, userStickerPacks.packId],
    set: { position },
  })
  return true
}

export async function orderLibrary(tx: Transaction, userId: number, packIds: readonly bigint[]): Promise<void> {
  const rows = await tx.select().from(userStickerPacks)
    .where(eq(userStickerPacks.userId, userId)).orderBy(asc(userStickerPacks.packId)).for("update")
  rows.sort((one, other) => one.position - other.position || other.addedAt.getTime() - one.addedAt.getTime())
  const have = new Set(rows.map((row) => row.packId))
  const order = [...new Set([...packIds.filter((id) => have.has(id)), ...have])]
  for (const [position, packId] of order.entries()) {
    await tx.update(userStickerPacks).set({ position })
      .where(and(eq(userStickerPacks.userId, userId), eq(userStickerPacks.packId, packId)))
  }
}

/** Puts a sticker first among the sender's recents. */
export async function recordStickerUse(userId: number, stickerId: bigint): Promise<void> {
  const usedAt = new Date()
  await db.insert(userStickers).values({ userId, stickerId, usedAt }).onConflictDoUpdate({
    target: [userStickers.userId, userStickers.stickerId],
    set: { usedAt },
  })
  // Recents past the list are dropped here, so a user's rows stay few.
  await db.execute(sql`
    delete from user_stickers where user_id = ${userId} and favorite_at is null and sticker_id in (
      select sticker_id from user_stickers where user_id = ${userId} and used_at is not null
      order by used_at desc offset ${MAX_RECENTS * 2}
    )
  `)
}

export type SendableSticker = { sticker: DbMessageSticker; photoId: number }

/** A sticker someone may send. Forwarding also takes ones whose pack its creator deleted. */
export async function findSendableSticker(id: bigint, options: { forwarding: boolean }): Promise<SendableSticker | undefined> {
  if (!options.forwarding && !areStickersEnabled()) return undefined
  const [row] = await db.select({ sticker: stickers, fileSize: files.fileSize })
    .from(stickers)
    .innerJoin(stickerPacks, eq(stickerPacks.id, stickers.packId))
    .innerJoin(files, eq(files.id, stickers.fileId))
    .where(and(
      eq(stickers.id, id),
      eq(stickers.state, "ready"),
      isNull(stickerPacks.takenDownAt),
      options.forwarding ? undefined : isNull(stickerPacks.deletedAt),
    ))
    .limit(1)
  if (!row?.sticker.photoId) return undefined
  return { sticker: { ...row.sticker, file: { fileSize: row.fileSize }, isTakenDown: false }, photoId: row.sticker.photoId }
}

/** Tells connected sessions of a user to fetch their library again. */
export function notifyLibraryChanged(userId: number, skipSessionId?: number): void {
  void RealtimeUpdates.pushToUser(
    userId,
    [{ update: { oneofKind: "stickers", stickers: {} } }],
    skipSessionId === undefined ? undefined : { skipSessionId },
  )
}

/** The same for everyone who has the pack. */
export async function notifyPackChanged(packId: bigint): Promise<void> {
  const rows = await db.select({ userId: userStickerPacks.userId }).from(userStickerPacks)
    .where(eq(userStickerPacks.packId, packId))
  for (const row of rows) notifyLibraryChanged(row.userId)
}
