import { files, users } from "@in/server/db/schema"
import { publishCacheInvalidation } from "@in/server/modules/cache/cluster"
import { buildProfilePhoto, profilePhotoColumns } from "@in/server/modules/users/profilePhoto"
import { eq, sql } from "drizzle-orm"
import { DataTaskSkip, defineDataTask, type DataTaskItem } from "../dataTask"

/**
 * Profile photos set before photo graphs existed point only at their original file
 * (users.photo_file_id). Each item builds the square graph for one such user (original "f" plus
 * "a" 160, "c" 320, "d" 800, stripped bytes) and points the user at it (photo_id, photo_stripped),
 * as setProfilePhoto now does for new photos. The original and photo_file_id never change.
 *
 * An item skips when the user changed or cleared their photo since the plan, or when their
 * original can't be rendered (not a photo, missing or corrupt): that user keeps showing the
 * original through the legacy fields, as before. Revert clears photo_id and photo_stripped, which
 * returns the user to the legacy fields; the graph rows stay, unreferenced.
 *
 * The production cohort was not counted when this was written (no read-only profile was set
 * up): every user with a photo and no graph, people and bots. The limits allow a cohort far
 * larger than Inline's user count, and maxSkips bounds unrenderable originals.
 */
const cohortSql = `
select u.id as user_id, u.photo_file_id, u.bot is true as bot
from users u
where u.photo_file_id is not null
  and u.photo_id is null
  and u.deleted is not true
order by u.id
`

export default defineDataTask({
  id: "2026-11-29-profile-photo-graphs",
  description: "Build square sizes and stripped thumbnails for profile photos that have only an original.",
  async select(query) {
    const result = await query.execute(sql.raw(cohortSql))
    const rows = result as unknown as Array<{ user_id: number; photo_file_id: number; bot: boolean }>
    return rows.map((row): DataTaskItem => ({
      key: `user:${row.user_id}`,
      tier: row.bot ? "bot" : "person",
      plan: { userId: Number(row.user_id), photoFileId: Number(row.photo_file_id) },
    }))
  },
  limits: {
    maxItems: 20_000,
    maxPerTier: { person: 20_000, bot: 5_000 },
    maxSkips: 200,
  },
  pauseMs: 50,
  async apply(tx, item) {
    const { userId, photoFileId } = item.plan as { userId: number; photoFileId: number }
    const [user] = await tx
      .select({ photoFileId: users.photoFileId, photoId: users.photoId })
      .from(users)
      .where(eq(users.id, userId))
      .for("update")
      .limit(1)
    if (!user || user.photoFileId !== photoFileId || user.photoId !== null) {
      throw new DataTaskSkip("photo changed since the plan")
    }
    const [original] = await tx.select().from(files).where(eq(files.id, photoFileId)).limit(1)
    if (!original || original.fileType !== "photo") throw new DataTaskSkip("original is not a photo")

    let built
    try {
      built = await buildProfilePhoto(original, { tx })
    } catch {
      throw new DataTaskSkip("original could not be rendered")
    }
    const columns = profilePhotoColumns(original, built)
    await tx.update(users).set(columns).where(eq(users.id, userId))
    return {
      before: { photoId: null },
      after: { photoId: built.photoId },
      publish: () => publishCacheInvalidation({ kind: "userDisplay", userId }),
    }
  },
  async verify(tx, item, change) {
    const { userId } = item.plan as { userId: number }
    const after = change.after as { photoId: number }
    const [user] = await tx
      .select({ photoId: users.photoId })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1)
    if (user?.photoId !== after.photoId) return "user row does not name the built photo"
    return undefined
  },
  async revert(tx, entry) {
    const { userId, photoFileId } = entry.plan as { userId: number; photoFileId: number }
    const after = entry.after as { photoId: number }
    const [user] = await tx
      .select({ photoFileId: users.photoFileId, photoId: users.photoId })
      .from(users)
      .where(eq(users.id, userId))
      .for("update")
      .limit(1)
    if (!user || user.photoFileId !== photoFileId || user.photoId !== after.photoId) {
      throw new DataTaskSkip("photo changed since the backfill")
    }
    await tx.update(users).set({ photoId: null, photoStripped: null }).where(eq(users.id, userId))
    return { publish: () => publishCacheInvalidation({ kind: "userDisplay", userId }) }
  },
})
