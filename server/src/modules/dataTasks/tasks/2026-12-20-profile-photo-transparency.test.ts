import { describe, expect, test } from "bun:test"
import { eq } from "drizzle-orm"
import sharp from "sharp"
import { setupTestLifecycle, testUtils } from "@in/server/__tests__/setup"
import { db } from "@in/server/db"
import { files, photos, photoSizes, users } from "@in/server/db/schema"
import { encryptBinary } from "@in/server/modules/encryption/encryption"
import { prepareFileObjectRecord } from "@in/server/modules/files/uploadAFile"
import type { BuildProfilePhotoDeps } from "@in/server/modules/users/profilePhoto"
import { DataTaskSkip, type DataTaskItem } from "../dataTask"
import task, { recordTransparency } from "./2026-12-20-profile-photo-transparency"

const clear = { r: 0, g: 0, b: 0, alpha: 0 }
/** An opaque block on a clear background, or filling the photo. */
const png = async (width: number, height: number, fills: boolean) => {
  const block = await sharp({
    create: { width: fills ? width : width >> 1, height: fills ? height : height >> 1, channels: 4, background: "#c85014" },
  }).png().toBuffer()
  return sharp({ create: { width, height, channels: 4, background: clear } })
    .composite([{ input: block, gravity: "centre" }]).png().toBuffer()
}

describe("2026-12-20-profile-photo-transparency", () => {
  setupTestLifecycle()

  let count = 0
  /** A user whose photo graph predates the flag. */
  const userWithPhoto = async (mimeType: string, width: number, height: number, format: "jpeg" | "png") => {
    count += 1
    const user = await testUtils.createUser(`transparency-${count}@example.test`)
    const [file] = await db.insert(files).values({
      fileUniqueId: `INP_transparency_${count}`, userId: user.id, fileType: "photo", fileSize: 10, width, height, mimeType,
    }).returning()
    const stripped = encryptBinary(Buffer.from([1, 40, 40, count]))
    const [photo] = await db.insert(photos).values({
      format, width, height, stripped: stripped.encrypted, strippedIv: stripped.iv, strippedTag: stripped.authTag,
    }).returning()
    await db.update(users).set({
      photoFileId: file!.id, photoId: photo!.id, photoStripped: Buffer.from([1, 40, 40, count]),
    }).where(eq(users.id, user.id))
    return { userId: user.id, photoId: photo!.id }
  }
  const rowOf = async (userId: number) => (await db.select().from(users).where(eq(users.id, userId)))[0]!
  const itemFor = async (userId: number): Promise<DataTaskItem> =>
    (await task.select(db)).find((item) => item.key === `user:${userId}`)!
  const deps = (bytes: Buffer): BuildProfilePhotoDeps => ({
    readOriginal: async () => bytes,
    storeSize: async (file, fileType, metadata, context, identity) =>
      prepareFileObjectRecord(file.size, fileType, metadata, context, identity),
  })
  const run = (item: DataTaskItem, bytes: Buffer) => db.transaction(async (tx) => {
    const change = await recordTransparency(tx, item, deps(bytes))
    expect(await task.verify!(tx, item, change)).toBeUndefined()
    return { key: item.key, tier: item.tier, plan: item.plan, before: change.before, after: change.after }
  })

  test("records JPEG originals as opaque without reading them", async () => {
    const { userId, photoId } = await userWithPhoto("image/jpeg", 400, 300, "jpeg")
    const item = await itemFor(userId)
    await db.transaction((tx) => task.apply(tx, item))
    expect((await rowOf(userId)).photoTransparent).toBe(false)
    expect((await db.select().from(photos).where(eq(photos.id, photoId)))[0]?.transparent).toBe(false)
    expect(await itemFor(userId)).toBeUndefined()
  })

  test("reads other originals, and keeps a square photo's graph", async () => {
    const logo = await userWithPhoto("image/png", 200, 200, "png")
    await run(await itemFor(logo.userId), await png(200, 200, false))
    expect(await rowOf(logo.userId)).toMatchObject({ photoId: logo.photoId, photoTransparent: true })

    const opaque = await userWithPhoto("image/png", 300, 200, "png")
    await run(await itemFor(opaque.userId), await png(300, 200, true))
    expect(await rowOf(opaque.userId)).toMatchObject({ photoId: opaque.photoId, photoTransparent: false })
  })

  test("rebuilds a wide transparent photo, and revert restores the earlier one", async () => {
    const { userId, photoId } = await userWithPhoto("image/png", 600, 200, "png")
    const earlier = await rowOf(userId)
    const entry = await run(await itemFor(userId), await png(600, 200, false))

    const rebuilt = await rowOf(userId)
    expect(rebuilt.photoId).not.toBe(photoId)
    expect(rebuilt.photoTransparent).toBe(true)
    const sizes = await db.select().from(photoSizes).where(eq(photoSizes.photoId, rebuilt.photoId!))
    // Padded to the long side (600), so the 320 size exists; cropping to 200 would leave only "a".
    expect(sizes.map((size) => size.size).sort()).toEqual(["a", "c", "f"])

    await db.transaction((tx) => task.revert!(tx, entry))
    const reverted = await rowOf(userId)
    expect(reverted.photoId).toBe(photoId)
    expect(reverted.photoTransparent).toBeNull()
    expect(reverted.photoStripped).toEqual(earlier.photoStripped)
  })

  test("reads the original without holding the user row, and skips if the photo changed meanwhile", async () => {
    const { userId } = await userWithPhoto("image/png", 600, 200, "png")
    const item = await itemFor(userId)
    const bytes = await png(600, 200, false)
    const changing: BuildProfilePhotoDeps = {
      ...deps(bytes),
      readOriginal: async () => {
        // From another connection: this would wait forever if the item held the row.
        await db.update(users).set({ photoId: null }).where(eq(users.id, userId))
        return bytes
      },
    }
    await expect(db.transaction((tx) => recordTransparency(tx, item, changing))).rejects.toThrow("photo changed since the plan")
    expect(await rowOf(userId)).toMatchObject({ photoId: null, photoTransparent: null })
  })

  test("skips photos that changed since the plan or can't be read", async () => {
    const { userId } = await userWithPhoto("image/png", 200, 200, "png")
    const item = await itemFor(userId)
    await expect(run(item, Buffer.from("not an image"))).rejects.toBeInstanceOf(DataTaskSkip)
    expect((await rowOf(userId)).photoTransparent).toBeNull()
    await db.update(users).set({ photoId: null }).where(eq(users.id, userId))
    await expect(run(item, await png(200, 200, false))).rejects.toThrow("photo changed since the plan")
  })
})
