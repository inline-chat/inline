import type { InputPeer } from "@inline-chat/protocol/core"
import { db } from "@in/server/db"
import { files, photoSizes, users, userNotDeleted, type DbFile } from "@in/server/db/schema"
import { INLINE_TRANSFER_MAX_LOCATOR_ID } from "@inline-chat/protocol/transfers"
import { and, eq, sql } from "drizzle-orm"

/**
 * The user a peer-photo reference names. Only user peers have photos today; chats and
 * spaces return undefined.
 */
export function peerPhotoUserId(peer: InputPeer | undefined, viewerUserId: number): number | undefined {
  switch (peer?.type.oneofKind) {
    case "self":
      return viewerUserId
    case "user": {
      const id = peer.type.user.userId
      if (id <= 0n || id > INLINE_TRANSFER_MAX_LOCATOR_ID) return undefined
      return Number(id)
    }
    default:
      return undefined
  }
}

/** Profile sizes a download may ask for, smallest first. "f" is the original. */
export const PROFILE_PHOTO_SIZE_ORDER = ["a", "c", "d", "f"] as const

const validPhotoId = (photoId: bigint): boolean => photoId > 0n && photoId <= BigInt(Number.MAX_SAFE_INTEGER)

/**
 * Users other people can see: not deleted, and done with signup. A user still in signup sees
 * their own photo (onboarding sets it before the name).
 */
const visibleUser = (userId: number, viewerUserId: number) => and(
  eq(users.id, userId),
  userNotDeleted(),
  userId === viewerUserId ? undefined : sql`${users.pendingSetup} is not true`,
)

/**
 * Whether photoId is the current photo of an active user. Like getUsers, a known user's public
 * profile and photo are visible to every signed-in caller; only the current photo resolves, so
 * a replaced or removed photo stops serving.
 */
export async function isCurrentPeerPhoto(userId: number, photoId: bigint, viewerUserId: number): Promise<boolean> {
  if (!validPhotoId(photoId)) return false
  const [row] = await db
    .select({ id: users.id })
    .from(users)
    .where(and(visibleUser(userId, viewerUserId), eq(users.photoId, Number(photoId))))
    .limit(1)
  return row !== undefined
}

/**
 * The file a peer-photo download names: the requested size of the user's current photo, or the
 * largest size below it when the photo lacks it (a small original has no "c" or "d"). Undefined
 * when the photo is no longer current or the size is not a profile size.
 */
export async function resolvePeerPhotoFile(
  userId: number,
  photoId: bigint,
  size: string,
  viewerUserId: number,
): Promise<DbFile | undefined> {
  const wanted = PROFILE_PHOTO_SIZE_ORDER.indexOf(size as (typeof PROFILE_PHOTO_SIZE_ORDER)[number])
  if (wanted < 0 || !validPhotoId(photoId)) return undefined
  const rows = await db
    .select({ size: photoSizes.size, file: files })
    .from(users)
    .innerJoin(photoSizes, eq(photoSizes.photoId, users.photoId))
    .innerJoin(files, eq(files.id, photoSizes.fileId))
    .where(and(visibleUser(userId, viewerUserId), eq(users.photoId, Number(photoId))))
  let best: { rank: number; file: DbFile } | undefined
  for (const row of rows) {
    const rank = PROFILE_PHOTO_SIZE_ORDER.indexOf(row.size as (typeof PROFILE_PHOTO_SIZE_ORDER)[number])
    if (rank < 0 || rank > wanted) continue
    if (!best || rank > best.rank) best = { rank, file: row.file }
  }
  return best?.file
}
