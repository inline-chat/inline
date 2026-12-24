import { db } from "@in/server/db"
import { padIdList, preparedShape } from "@in/server/db/preparedQueries"
import { files, photoSizes, stickerPacks, stickers, type DbFile } from "@in/server/db/schema"
import type { Transaction } from "@in/server/db/types"
import { and, desc, eq, inArray, isNull } from "drizzle-orm"
import type { DbMessageSticker } from "./encode"

/** The stickers messages point at, with the ones that left their pack. */
export async function getMessageStickers(ids: bigint[], tx?: Transaction): Promise<Map<bigint, DbMessageSticker>> {
  if (!ids.length) return new Map()
  const paddedIds = padIdList([...new Set(ids)])
  const rows = await preparedShape(`messages.stickers.${paddedIds.length}`, (tx ?? db)
    .select({ sticker: stickers, fileSize: files.fileSize, takenDownAt: stickerPacks.takenDownAt })
    .from(stickers)
    .innerJoin(stickerPacks, eq(stickerPacks.id, stickers.packId))
    .leftJoin(files, eq(files.id, stickers.fileId))
    .where(inArray(stickers.id, paddedIds)))
  return new Map(rows.map(({ sticker, fileSize, takenDownAt }) => [
    sticker.id,
    { ...sticker, file: { fileSize }, isTakenDown: takenDownAt !== null },
  ]))
}

/** What a sticker plays, or its still picture. Its random id is the permission: whoever was sent the sticker has it. */
export async function getStickerFile(id: bigint, still: boolean): Promise<DbFile | undefined> {
  const isShown = and(eq(stickers.id, id), eq(stickers.state, "ready"), isNull(stickerPacks.takenDownAt))
  const [row] = still
    ? await db.select({ file: files }).from(stickers)
      .innerJoin(stickerPacks, eq(stickerPacks.id, stickers.packId))
      .innerJoin(photoSizes, eq(photoSizes.photoId, stickers.photoId))
      .innerJoin(files, eq(files.id, photoSizes.fileId))
      .where(isShown).orderBy(desc(photoSizes.width)).limit(1)
    : await db.select({ file: files }).from(stickers)
      .innerJoin(stickerPacks, eq(stickerPacks.id, stickers.packId))
      .innerJoin(files, eq(files.id, stickers.fileId))
      .where(isShown).limit(1)
  return row?.file
}

/** Whether a file is the still picture of a sticker that may be shown. */
export async function isStickerStill(fileId: number): Promise<boolean> {
  const [row] = await db.select({ id: stickers.id }).from(photoSizes)
    .innerJoin(stickers, eq(stickers.photoId, photoSizes.photoId))
    .innerJoin(stickerPacks, eq(stickerPacks.id, stickers.packId))
    .where(and(eq(photoSizes.fileId, fileId), isNull(stickerPacks.takenDownAt)))
    .limit(1)
  return row !== undefined
}
