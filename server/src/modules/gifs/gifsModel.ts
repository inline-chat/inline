import { createHash } from "node:crypto"
import type { Gif, SavedGifs, Video } from "@inline-chat/protocol/core"
import { db } from "@in/server/db"
import { FileModel, type DbFullVideo } from "@in/server/db/models/files"
import type { Transaction } from "@in/server/db/types"
import { files, gifs, libraryGifs, photoSizes, savedGifs, videos, type DbFile } from "@in/server/db/schema"
import { areGifsEnabled } from "@in/server/env"
import { encodeVideo } from "@in/server/realtime/encoders/encodeVideo"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import { RealtimeUpdates } from "@in/server/realtime/message"
import { randomStickerId } from "@in/server/modules/stickers/stickersModel"
import { and, desc, eq, inArray, isNotNull, or, sql } from "drizzle-orm"

export const MAX_SAVED_GIFS = 200

export const requireGifsEnabled = () => {
  if (!areGifsEnabled()) throw RealtimeRpcError.BadRequestWithReason("GIFs aren't available yet.")
}

/** Whether a video can be a GIF: it loops, and has no sound as far as we know. */
export const isGif = (video: { isAnimated: boolean; hasAudio: boolean | null }): boolean =>
  video.isAnimated && video.hasAudio !== true

/** A video on another site. */
export type GifOrigin = { provider: string; providerId: string }

/** The GIF a video is, made when it isn't one yet. `origin` is what the video is a copy of. */
export async function gifOfVideo(tx: Transaction, videoId: number, origin?: GifOrigin): Promise<bigint> {
  await tx.insert(gifs)
    .values({ id: randomStickerId(), videoId, provider: origin?.provider, providerId: origin?.providerId })
    .onConflictDoNothing({ target: gifs.videoId })
  const [gif] = await tx.select({ id: gifs.id }).from(gifs).where(eq(gifs.videoId, videoId)).limit(1)
  return gif!.id
}

/** Whether a file is a GIF's video, or its still picture. */
export async function isGifFile(fileId: number): Promise<boolean> {
  const [video] = await db.select({ id: gifs.id }).from(videos)
    .innerJoin(gifs, eq(gifs.videoId, videos.id))
    .where(eq(videos.fileId, fileId)).limit(1)
  if (video) return true
  const [still] = await db.select({ id: gifs.id }).from(photoSizes)
    .innerJoin(videos, eq(videos.photoId, photoSizes.photoId))
    .innerJoin(gifs, eq(gifs.videoId, videos.id))
    .where(eq(photoSizes.fileId, fileId)).limit(1)
  return still !== undefined
}

/**
 * A video without the addresses of its files, which clients load by the GIF's ID. Addresses are signed anew each
 * time: they would make an unchanged list look different, and weigh more than the rest of it.
 */
const withoutAddresses = (video: Video): Video => ({
  ...video,
  cdnUrl: undefined,
  photo: video.photo && { ...video.photo, sizes: video.photo.sizes.map((size) => ({ ...size, cdnUrl: undefined })) },
})

/** GIFs as clients get them, in the order given. */
export async function encodeGifs(ids: readonly bigint[]): Promise<Gif[]> {
  if (!ids.length) return []
  const rows = await db.select({
    id: gifs.id, videoId: gifs.videoId,
    title: libraryGifs.title, keywords: libraryGifs.keywords, publishedAt: libraryGifs.publishedAt,
  }).from(gifs)
    .leftJoin(libraryGifs, eq(libraryGifs.gifId, gifs.id))
    .where(inArray(gifs.id, [...ids]))
  const videosById = new Map(
    (await FileModel.getVideosByIds(rows.map((row) => row.videoId))).map((video) => [video.id, video]),
  )
  const encoded = new Map<bigint, Gif>()
  for (const row of rows) {
    const video = videosById.get(row.videoId)
    if (!video) continue
    const listed = row.publishedAt !== null
    encoded.set(row.id, {
      id: row.id, video: withoutAddresses(encodeVideo({ video })),
      title: listed ? row.title ?? undefined : undefined, keywords: listed ? row.keywords ?? [] : [],
    })
  }
  return ids.flatMap((id) => encoded.get(id) ?? [])
}

/** A user's GIFs, last used first. Undefined when `knownHash` is still right. */
export async function loadSavedGifs(userId: number, knownHash?: bigint): Promise<SavedGifs | undefined> {
  const rows = await db.select({
    gifId: savedGifs.gifId, title: libraryGifs.title, keywords: libraryGifs.keywords,
  }).from(savedGifs)
    .leftJoin(libraryGifs, and(eq(libraryGifs.gifId, savedGifs.gifId), isNotNull(libraryGifs.publishedAt)))
    .where(eq(savedGifs.userId, userId))
    .orderBy(desc(savedGifs.usedAt), desc(savedGifs.gifId))
    .limit(MAX_SAVED_GIFS)
  // It changes whenever a client would show something different.
  const facts = JSON.stringify(rows.map((row) => [row.gifId.toString(), row.title, row.keywords]))
  const hash = createHash("sha256").update(facts).digest().readBigInt64BE(0) & 0x7fff_ffff_ffff_ffffn
  if (hash === knownHash) return undefined
  return { hash, gifs: await encodeGifs(rows.map((row) => row.gifId)) }
}

/** The copy of a video on another site that a user already has. IDs are encrypted, so they are compared here. */
export async function savedCopyOf(tx: Transaction, userId: number, origin: GifOrigin): Promise<bigint | undefined> {
  const copies = await tx.select({ id: gifs.id, providerId: gifs.providerId }).from(savedGifs)
    .innerJoin(gifs, eq(gifs.id, savedGifs.gifId))
    .where(and(eq(savedGifs.userId, userId), eq(gifs.provider, origin.provider)))
    .orderBy(desc(savedGifs.usedAt), desc(savedGifs.gifId))
  return copies.find((copy) => copy.providerId === origin.providerId)?.id
}

/** Puts a GIF first in a user's list. The least recently used one drops off a full list. */
export async function putSavedGif(tx: Transaction, userId: number, gifId: bigint): Promise<void> {
  const usedAt = new Date()
  await tx.insert(savedGifs).values({ userId, gifId, usedAt }).onConflictDoUpdate({
    target: [savedGifs.userId, savedGifs.gifId],
    set: { usedAt },
  })
  await tx.execute(sql`
    delete from saved_gifs where user_id = ${userId} and gif_id in (
      select gif_id from saved_gifs where user_id = ${userId}
      order by used_at desc, gif_id desc offset ${MAX_SAVED_GIFS}
    )
  `)
}

/** Keeps a GIF someone sent, first in their list. */
export async function recordGifUse(userId: number, videoId: number): Promise<void> {
  await db.transaction(async (tx) => putSavedGif(tx, userId, await gifOfVideo(tx, videoId)))
  notifySavedGifsChanged(userId)
}

/** The video of a GIF someone may send: whoever has the id was given the GIF. */
export async function findGifVideo(id: bigint): Promise<DbFullVideo | undefined> {
  if (!areGifsEnabled()) return undefined
  const [gif] = await db.select({ videoId: gifs.videoId }).from(gifs).where(eq(gifs.id, id)).limit(1)
  if (!gif) return undefined
  const [video] = await FileModel.getVideosByIds([gif.videoId])
  return video
}

/** A file of a GIF: its video, or the size of its still picture that `fileUniqueId` names. */
export async function getGifFile(id: bigint, fileUniqueId: string): Promise<DbFile | undefined> {
  const [row] = await db.select({ file: files }).from(gifs)
    .innerJoin(videos, eq(videos.id, gifs.videoId))
    .innerJoin(files, fileUniqueId === ""
      ? eq(files.id, videos.fileId)
      : and(eq(files.fileUniqueId, fileUniqueId), or(
          eq(files.id, videos.fileId),
          sql`exists (select 1 from ${photoSizes} where ${photoSizes.photoId} = ${videos.photoId} and ${photoSizes.fileId} = ${files.id})`,
        )))
    .where(eq(gifs.id, id))
    .limit(1)
  return row?.file
}

/** Tells connected sessions of a user to fetch their saved GIFs again. */
export function notifySavedGifsChanged(userId: number, skipSessionId?: number): void {
  void RealtimeUpdates.pushToUser(
    userId,
    [{ update: { oneofKind: "savedGifs", savedGifs: {} } }],
    skipSessionId === undefined ? undefined : { skipSessionId },
  )
}
