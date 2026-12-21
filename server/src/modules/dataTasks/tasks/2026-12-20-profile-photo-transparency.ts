import { files, photos, users } from "@in/server/db/schema"
import type { Transaction } from "@in/server/db/types"
import { publishCacheInvalidation } from "@in/server/modules/cache/cluster"
import { decryptBinary } from "@in/server/modules/encryption/encryption"
import { isPhotoTransparent } from "@in/server/modules/files/photoTransparency"
import {
  buildProfilePhoto,
  profilePhotoColumns,
  readOriginalPhotoBytes,
  type BuildProfilePhotoDeps,
} from "@in/server/modules/users/profilePhoto"
import { eq, sql } from "drizzle-orm"
import { DataTaskSkip, defineDataTask, type DataTaskChange, type DataTaskItem } from "../dataTask"

/**
 * Profile photos set before `photos.transparent` existed don't say whether they are see-through.
 * Each item reads one current photo's original and records the answer on the photo and its user.
 * JPEG originals can't be transparent and are recorded without being read.
 *
 * A transparent photo whose sizes lost part of it is also rebuilt from its original, as a new
 * photo: sizes used to be cropped to a square, and lost their transparency unless the original was
 * a PNG. The old graph stays, unreferenced, and revert points the user back at it.
 *
 * An item skips when the user changed or cleared their photo since the plan, or when the original
 * can't be read. That photo stays unknown, and apps check its pixels as before. The original is read
 * and rebuilt before the user row is locked, and the row is checked again under the lock, so a
 * profile edit never waits on storage.
 *
 * The production cohort was not counted when this was written: every user with a photo graph,
 * people and bots. The limits match 2026-11-29-profile-photo-graphs, which built those graphs.
 */
const cohortSql = `
select u.id as user_id, u.photo_id, u.bot is true as bot
from users u
where u.photo_id is not null
  and u.photo_file_id is not null
  and u.photo_transparent is null
  and u.deleted is not true
order by u.id
`

type Plan = { userId: number; photoId: number }

export async function recordTransparency(
  tx: Transaction,
  item: DataTaskItem,
  deps: BuildProfilePhotoDeps = {},
): Promise<DataTaskChange> {
  const { userId, photoId } = item.plan as Plan
  const current = (lock: boolean) => {
    const query = tx
      .select({ photoFileId: users.photoFileId, photoId: users.photoId, photoTransparent: users.photoTransparent })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1)
    return lock ? query.for("update") : query
  }
  const unchanged = (user: Awaited<ReturnType<typeof current>>[number] | undefined, fileId?: number) =>
    user !== undefined && user.photoFileId !== null && user.photoId === photoId && user.photoTransparent === null
    && (fileId === undefined || user.photoFileId === fileId)

  const [user] = await current(false)
  if (!unchanged(user)) throw new DataTaskSkip("photo changed since the plan")
  const [original] = await tx.select().from(files).where(eq(files.id, user!.photoFileId!)).limit(1)
  const [photo] = await tx.select({ format: photos.format }).from(photos).where(eq(photos.id, photoId)).limit(1)
  if (!original || !photo) throw new DataTaskSkip("original is missing")

  let transparent = false
  let built: Awaited<ReturnType<typeof buildProfilePhoto>> | undefined
  try {
    if (original.mimeType !== "image/jpeg") {
      const bytes = await (deps.readOriginal ?? readOriginalPhotoBytes)(original)
      transparent = await isPhotoTransparent(bytes)
      if (transparent && (photo.format === "jpeg" || original.width !== original.height)) {
        // Writes only the new graph's own rows; nothing points at it until the user row below.
        built = await buildProfilePhoto(original, { ...deps, readOriginal: async () => bytes, tx })
      }
    }
  } catch {
    throw new DataTaskSkip("original could not be read")
  }

  const [locked] = await current(true)
  if (!unchanged(locked, original.id)) throw new DataTaskSkip("photo changed since the plan")
  const currentId = built?.photoId ?? photoId
  if (built) {
    await tx.update(users).set(profilePhotoColumns(original, built)).where(eq(users.id, userId))
  } else {
    await tx.update(photos).set({ transparent }).where(eq(photos.id, photoId))
    await tx.update(users).set({ photoTransparent: transparent }).where(eq(users.id, userId))
  }
  return {
    before: { photoId },
    after: { photoId: currentId, transparent },
    publish: () => publishCacheInvalidation({ kind: "userDisplay", userId }),
  }
}

export default defineDataTask({
  id: "2026-12-20-profile-photo-transparency",
  description: "Record which current profile photos are transparent, rebuilding those whose sizes were cropped.",
  async select(query) {
    const result = await query.execute(sql.raw(cohortSql))
    const rows = result as unknown as Array<{ user_id: number; photo_id: number; bot: boolean }>
    return rows.map((row): DataTaskItem => ({
      key: `user:${row.user_id}`,
      tier: row.bot ? "bot" : "person",
      plan: { userId: Number(row.user_id), photoId: Number(row.photo_id) },
    }))
  },
  limits: {
    maxItems: 20_000,
    maxPerTier: { person: 20_000, bot: 5_000 },
    maxSkips: 200,
  },
  pauseMs: 50,
  apply: (tx, item) => recordTransparency(tx, item),
  async verify(tx, item, change) {
    const { userId } = item.plan as Plan
    const after = change.after as { photoId: number; transparent: boolean }
    const [row] = await tx
      .select({ photoId: users.photoId, copy: users.photoTransparent, transparent: photos.transparent })
      .from(users)
      .innerJoin(photos, eq(photos.id, users.photoId))
      .where(eq(users.id, userId))
      .limit(1)
    if (row?.photoId !== after.photoId) return "user row does not name the recorded photo"
    if (row.copy !== after.transparent || row.transparent !== after.transparent) return "photo and user row disagree"
    return undefined
  },
  async revert(tx, entry) {
    const { userId } = entry.plan as Plan
    const before = entry.before as { photoId: number }
    const after = entry.after as { photoId: number }
    const [user] = await tx
      .select({ photoId: users.photoId })
      .from(users)
      .where(eq(users.id, userId))
      .for("update")
      .limit(1)
    if (!user || user.photoId !== after.photoId) throw new DataTaskSkip("photo changed since the task")
    if (before.photoId === after.photoId) {
      await tx.update(photos).set({ transparent: null }).where(eq(photos.id, before.photoId))
      await tx.update(users).set({ photoTransparent: null }).where(eq(users.id, userId))
    } else {
      const [photo] = await tx.select().from(photos).where(eq(photos.id, before.photoId)).limit(1)
      if (!photo) throw new DataTaskSkip("the earlier photo is gone")
      const stripped = photo.stripped && photo.strippedIv && photo.strippedTag
        ? decryptBinary({ encrypted: photo.stripped, iv: photo.strippedIv, authTag: photo.strippedTag })
        : null
      await tx.update(users)
        .set({ photoId: photo.id, photoStripped: stripped, photoTransparent: null })
        .where(eq(users.id, userId))
    }
    return { publish: () => publishCacheInvalidation({ kind: "userDisplay", userId }) }
  },
})
