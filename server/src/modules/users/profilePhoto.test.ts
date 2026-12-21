import { describe, expect, test } from "bun:test"
import sharp from "sharp"
import { and, eq } from "drizzle-orm"
import { GetFilePartInput, RpcError_Code } from "@inline-chat/protocol/core"
import { setupTestLifecycle, testUtils } from "@in/server/__tests__/setup"
import { db } from "@in/server/db"
import { files, photoSizes, users, type DbFile } from "@in/server/db/schema"
import { encrypt } from "@in/server/modules/encryption/encryption"
import { resolveDownloadFile } from "@in/server/modules/files/downloadAccess"
import { NativeDownloadOperations } from "@in/server/modules/files/downloads"
import { prepareFileObjectRecord } from "@in/server/modules/files/uploadAFile"
import { encodeUser } from "@in/server/realtime/encoders/encodeUser"
import { getPeerPhotoHandler } from "@in/server/realtime/handlers/users.getPeerPhoto"
import type { HandlerContext } from "@in/server/realtime/types"
import {
  buildProfilePhoto,
  profilePhotoColumns,
  profilePhotoColumnsFor,
  renderProfilePhoto,
  type BuildProfilePhotoDeps,
} from "./profilePhoto"

const photoBytes = (width: number, height: number, alpha = false) =>
  alpha
    ? sharp({ create: { width, height, channels: 4, background: { r: 10, g: 120, b: 200, alpha: 0.3 } } }).png().toBuffer()
    : sharp({ create: { width, height, channels: 3, background: { r: 200, g: 80, b: 20 } } }).jpeg().toBuffer()

const sideOf = async (bytes: Buffer) => {
  const { width, height } = await sharp(bytes).metadata()
  return { width, height }
}

describe("profile photo sizes", () => {
  test("crops to a square and renders every size below its side, largest first", async () => {
    const rendered = await renderProfilePhoto(await photoBytes(1200, 900))
    expect(rendered.format).toBe("jpeg")
    expect(rendered.sizes.map((size) => [size.type, size.side])).toEqual([["d", 800], ["c", 320], ["a", 160]])
    for (const size of rendered.sizes) {
      expect(await sideOf(size.bytes)).toEqual({ width: size.side, height: size.side })
    }
    expect(rendered.stripped?.[0]).toBe(1)
  })

  test("always makes a small size, at the photo's own side when smaller", async () => {
    const rendered = await renderProfilePhoto(await photoBytes(100, 140))
    expect(rendered.sizes.map((size) => [size.type, size.side])).toEqual([["a", 100]])
  })

  test("keeps transparency as PNG", async () => {
    const rendered = await renderProfilePhoto(await photoBytes(400, 400, true))
    expect(rendered.format).toBe("png")
    expect(rendered.sizes.map((size) => size.type)).toEqual(["c", "a"])
    expect(rendered.sizes.every((size) => size.mimeType === "image/png")).toBe(true)
  })

  test("makes an opaque photo with an alpha channel JPEG", async () => {
    const opaque = await sharp({ create: { width: 400, height: 400, channels: 4, background: { r: 10, g: 120, b: 200, alpha: 1 } } })
      .png()
      .toBuffer()
    const rendered = await renderProfilePhoto(opaque)
    expect(rendered).toMatchObject({ format: "jpeg", transparent: false })
    expect(rendered.sizes.every((size) => size.mimeType === "image/jpeg")).toBe(true)
    expect((await sharp(rendered.sizes.at(-1)!.bytes).metadata()).format).toBe("jpeg")
  })

  test("keeps transparency from formats other than PNG", async () => {
    const webp = await sharp(await photoBytes(400, 400, true)).webp({ lossless: true }).toBuffer()
    const rendered = await renderProfilePhoto(webp)
    expect(rendered.format).toBe("png")
    expect((await sharp(rendered.sizes.at(-1)!.bytes).metadata()).hasAlpha).toBe(true)
  })

  test("pads a wide logo on a transparent background instead of cropping it", async () => {
    const block = await photoBytes(60, 200)
    const logo = await sharp({ create: { width: 600, height: 200, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
      .composite([{ input: block, left: 0, top: 0 }, { input: block, left: 540, top: 0 }])
      .png()
      .toBuffer()
    const rendered = await renderProfilePhoto(logo)
    expect(rendered.sizes.map((size) => [size.type, size.side])).toEqual([["c", 320], ["a", 160]])
    const small = await sharp(rendered.sizes.at(-1)!.bytes).raw().toBuffer({ resolveWithObject: true })
    const alphaAt = (x: number, y: number) => small.data[(y * small.info.width + x) * small.info.channels + 3]
    // Both ends are there, and the space above them is clear.
    expect([alphaAt(4, 80), alphaAt(155, 80), alphaAt(4, 10)]).toEqual([255, 255, 0])
  })

  test("pads a logo far wider than the largest size without building the square at full size", async () => {
    const block = await photoBytes(450, 450)
    const logo = await sharp({ create: { width: 9000, height: 450, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
      .composite([{ input: block, left: 0, top: 0 }, { input: block, left: 8550, top: 0 }])
      .png()
      .toBuffer()
    const rendered = await renderProfilePhoto(logo)
    expect(rendered).toMatchObject({ format: "png", transparent: true })
    expect(rendered.sizes.map((size) => [size.type, size.side])).toEqual([["d", 800], ["c", 320], ["a", 160]])
    const large = await sharp(rendered.sizes[0]!.bytes).raw().toBuffer({ resolveWithObject: true })
    const alphaAt = (x: number, y: number) => large.data[(y * large.info.width + x) * large.info.channels + 3]
    // The logo is 20 times wider than tall, so it sits in a 40 px band across the middle.
    expect([alphaAt(10, 400), alphaAt(790, 400), alphaAt(400, 400), alphaAt(10, 300)]).toEqual([255, 255, 0, 0])
  })

  test("still crops a wide photo that is opaque or already cut to a circle", async () => {
    const opaque = await sharp(await photoBytes(600, 200)).png().toBuffer()
    expect((await renderProfilePhoto(opaque)).sizes.map((size) => [size.type, size.side])).toEqual([["a", 160]])
    const circle = await sharp(Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400"><circle cx="200" cy="200" r="200" fill="#c85014"/></svg>',
    )).png().toBuffer()
    const rendered = await renderProfilePhoto(circle)
    expect(rendered.format).toBe("png")
    expect(rendered.sizes.map((size) => [size.type, size.side])).toEqual([["c", 320], ["a", 160]])
  })
})

describe("profile photo graph", () => {
  setupTestLifecycle()

  let fileCounter = 0
  const insertOriginal = async (userId: number, width = 1000, height = 1000): Promise<DbFile> => {
    fileCounter += 1
    const path = encrypt(`profile-original-${fileCounter}.jpg`)
    const [file] = await db.insert(files).values({
      fileUniqueId: `INP_profile_original_${fileCounter}`, userId, fileType: "photo", fileSize: 1000,
      width, height, mimeType: "image/jpeg",
      pathEncrypted: path.encrypted, pathIv: path.iv, pathTag: path.authTag,
    }).returning()
    return file!
  }

  const stored: string[] = []
  const fakeDeps = (width = 1000, height = 1000): BuildProfilePhotoDeps => ({
    readOriginal: async () => photoBytes(width, height),
    storeSize: async (file, fileType, metadata, context, identity) => {
      stored.push(identity!.fileUniqueId)
      return prepareFileObjectRecord(file.size, fileType, metadata, context, identity)
    },
  })

  const contextFor = (userId: number): HandlerContext => ({
    userId, sessionId: 1, connectionId: "profile-photo-test", sendRaw() {}, sendRpcReply() {},
  })

  const setPhoto = async (userId: number, original: DbFile, deps = fakeDeps()) => {
    const columns = await profilePhotoColumnsFor(original, deps)
    const [user] = await db.update(users).set(columns).where(eq(users.id, userId)).returning()
    return user!
  }

  test("builds the original plus square sizes and points the user at the photo", async () => {
    const owner = await testUtils.createUser("profile-graph-owner@example.test")
    const original = await insertOriginal(owner.id)
    const user = await setPhoto(owner.id, original)

    expect(user.photoFileId).toBe(original.id)
    expect(user.photoId).not.toBeNull()
    expect(user.photoStripped?.[0]).toBe(1)

    const sizes = await db.select().from(photoSizes).where(eq(photoSizes.photoId, user.photoId!))
    expect(sizes.map((size) => size.size).sort()).toEqual(["a", "c", "d", "f"])
    expect(sizes.find((size) => size.size === "f")?.fileId).toBe(original.id)
    const small = sizes.find((size) => size.size === "a")!
    expect([small.width, small.height]).toEqual([160, 160])
    const [smallFile] = await db.select().from(files).where(eq(files.id, small.fileId!))
    expect(smallFile?.userId).toBe(owner.id)

    const encoded = encodeUser({ user, photoFile: original, min: true })
    expect(encoded.profilePhoto?.photoId).toBe(BigInt(user.photoId!))
    expect(encoded.profilePhoto?.strippedThumb?.length).toBeGreaterThan(3)
    expect(encoded.profilePhoto?.transparent).toBe(false)
    // The legacy original rides along for older clients wherever its URL can be signed.
    expect(encoded.profilePhoto?.fileUniqueId).toBe(encoded.profilePhoto?.cdnUrl ? original.fileUniqueId : undefined)
  })

  test("encodes the compact photo without the original's file, and nothing when cleared", async () => {
    const owner = await testUtils.createUser("profile-compact-only@example.test")
    const user = await setPhoto(owner.id, await insertOriginal(owner.id))
    const encoded = encodeUser({ user, min: true })
    expect(encoded.profilePhoto?.photoId).toBe(BigInt(user.photoId!))
    expect(encoded.profilePhoto?.cdnUrl).toBeUndefined()
    // Not known: the apps check the pixels.
    expect(encodeUser({ user: { ...user, photoTransparent: null }, min: true }).profilePhoto?.transparent).toBeUndefined()
    expect(encoded.profilePhoto?.fileUniqueId).toBeUndefined()

    const [cleared] = await db.update(users).set(profilePhotoColumns(null, null)).where(eq(users.id, owner.id)).returning()
    expect(cleared?.photoId).toBeNull()
    expect(encodeUser({ user: cleared!, min: true }).profilePhoto).toBeUndefined()
  })

  test("falls back to the original alone when the graph can't be built", async () => {
    const owner = await testUtils.createUser("profile-graph-fallback@example.test")
    const original = await insertOriginal(owner.id)
    const columns = await profilePhotoColumnsFor(original, {
      ...fakeDeps(),
      readOriginal: async () => Buffer.from("not an image"),
    })
    expect(columns).toEqual({
      photoFileId: original.id, photoId: null, photoStripped: null, photoTransparent: null,
    })
  })

  test("getPeerPhoto returns every size of the current photo only", async () => {
    const owner = await testUtils.createUser("peer-photo-owner@example.test")
    const viewer = await testUtils.createUser("peer-photo-viewer@example.test")
    const first = await setPhoto(owner.id, await insertOriginal(owner.id))
    const peer = { type: { oneofKind: "user" as const, user: { userId: BigInt(owner.id) } } }

    const result = await getPeerPhotoHandler({ peerId: peer, photoId: BigInt(first.photoId!) }, contextFor(viewer.id))
    expect(result.photo?.id).toBe(BigInt(first.photoId!))
    expect(result.photo?.sizes.map((size) => size.type).sort()).toEqual(["a", "c", "d", "f", "s"])
    const self = { type: { oneofKind: "self" as const, self: {} } }
    expect((await getPeerPhotoHandler({ peerId: self, photoId: BigInt(first.photoId!) }, contextFor(owner.id))).photo?.id)
      .toBe(BigInt(first.photoId!))

    const second = await setPhoto(owner.id, await insertOriginal(owner.id))
    await expect(getPeerPhotoHandler({ peerId: peer, photoId: BigInt(first.photoId!) }, contextFor(viewer.id)))
      .rejects.toMatchObject({ code: RpcError_Code.BAD_REQUEST })
    await expect(getPeerPhotoHandler({ peerId: peer, photoId: BigInt(second.photoId! + 1000) }, contextFor(viewer.id)))
      .rejects.toMatchObject({ code: RpcError_Code.BAD_REQUEST })
    const chatPeer = { type: { oneofKind: "chat" as const, chat: { chatId: 1n } } }
    await expect(getPeerPhotoHandler({ peerId: chatPeer, photoId: BigInt(second.photoId!) }, contextFor(viewer.id)))
      .rejects.toMatchObject({ code: RpcError_Code.BAD_REQUEST })
  })

  test("a user still in signup gets their own photo; others don't until signup is done", async () => {
    const owner = await testUtils.createUser("peer-photo-pending@example.test")
    const viewer = await testUtils.createUser("peer-photo-pending-viewer@example.test")
    await db.update(users).set({ pendingSetup: true }).where(eq(users.id, owner.id))
    const photo = await setPhoto(owner.id, await insertOriginal(owner.id))
    const photoId = BigInt(photo.photoId!)
    const self = { type: { oneofKind: "self" as const, self: {} } }
    const peer = { type: { oneofKind: "user" as const, user: { userId: BigInt(owner.id) } } }

    expect((await getPeerPhotoHandler({ peerId: self, photoId }, contextFor(owner.id))).photo?.id).toBe(photoId)
    expect(await resolveDownloadFile("", owner.id, undefined, { peerId: self, photoId, size: "a" })).toBeDefined()
    await expect(getPeerPhotoHandler({ peerId: peer, photoId }, contextFor(viewer.id)))
      .rejects.toMatchObject({ code: RpcError_Code.BAD_REQUEST })
    expect(await resolveDownloadFile("", viewer.id, undefined, { peerId: peer, photoId, size: "a" })).toBeUndefined()
  })

  test("a peer photo location names its size, falls back below it, and serves the current photo only", async () => {
    const owner = await testUtils.createUser("peer-photo-download-owner@example.test")
    const viewer = await testUtils.createUser("peer-photo-download-viewer@example.test")
    const first = await setPhoto(owner.id, await insertOriginal(owner.id))
    const location = (photoId: number, size: string) => ({
      peerId: { type: { oneofKind: "user" as const, user: { userId: BigInt(owner.id) } } },
      photoId: BigInt(photoId),
      size,
    })
    const sizeFile = async (photoId: number, size: string) => {
      const [row] = await db.select({ file: files }).from(photoSizes)
        .innerJoin(files, eq(files.id, photoSizes.fileId))
        .where(and(eq(photoSizes.photoId, photoId), eq(photoSizes.size, size as "a")))
      return row!.file
    }

    for (const size of ["a", "c", "d", "f"]) {
      const resolved = await resolveDownloadFile("", viewer.id, undefined, location(first.photoId!, size))
      expect(resolved?.id).toBe((await sizeFile(first.photoId!, size)).id)
    }
    const small = await sizeFile(first.photoId!, "a")
    // A file ID, when sent, must be the one the location names.
    expect((await resolveDownloadFile(small.fileUniqueId, viewer.id, undefined, location(first.photoId!, "a")))?.id).toBe(small.id)
    expect(await resolveDownloadFile(small.fileUniqueId, viewer.id, undefined, location(first.photoId!, "c"))).toBeUndefined()
    // Not a profile size, both locations at once, or no location at all.
    expect(await resolveDownloadFile("", viewer.id, undefined, location(first.photoId!, "x"))).toBeUndefined()
    expect(await resolveDownloadFile("", viewer.id, { chatId: 1n, messageId: 1n }, location(first.photoId!, "a"))).toBeUndefined()
    expect(await resolveDownloadFile(small.fileUniqueId, viewer.id)).toBeUndefined()

    // A small original has only "a", which every larger request falls back to.
    const tiny = await setPhoto(owner.id, await insertOriginal(owner.id, 120, 120), fakeDeps(120, 120))
    const tinySmall = await sizeFile(tiny.photoId!, "a")
    for (const size of ["a", "c", "d"]) {
      expect((await resolveDownloadFile("", viewer.id, undefined, location(tiny.photoId!, size)))?.id).toBe(tinySmall.id)
    }

    // Replacing the photo stops the old one serving.
    expect(await resolveDownloadFile("", viewer.id, undefined, location(first.photoId!, "a"))).toBeUndefined()

    // Through getFilePart with an empty file ID; only a peer photo location may leave it empty.
    const operations = new NativeDownloadOperations(resolveDownloadFile, async (_path, _offset, length) => new Uint8Array(length))
    const request = GetFilePartInput.create({ fileUniqueId: "", limit: 16, peerPhoto: location(tiny.photoId!, "c") })
    expect((await operations.getPart(request, contextFor(viewer.id))).totalSize).toBe(BigInt(tinySmall.fileSize!))
    await expect(operations.getPart({ ...request, peerPhoto: location(first.photoId!, "c") }, contextFor(viewer.id)))
      .rejects.toMatchObject({ code: RpcError_Code.BAD_REQUEST })
    await expect(operations.getPart({ ...request, peerPhoto: undefined }, contextFor(viewer.id)))
      .rejects.toMatchObject({ code: RpcError_Code.BAD_REQUEST })
  })

  test("builds no graph rows when the commit fails", async () => {
    const owner = await testUtils.createUser("profile-graph-rollback@example.test")
    const original = await insertOriginal(owner.id)
    const before = (await db.select().from(photoSizes)).length
    await expect(db.transaction(async (tx) => {
      await buildProfilePhoto(original, { ...fakeDeps(), tx })
      throw new Error("abort")
    })).rejects.toThrow("abort")
    expect((await db.select().from(photoSizes)).length).toBe(before)
  })
})
