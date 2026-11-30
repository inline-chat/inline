import { describe, expect, test } from "bun:test"
import type { InlineUploadOwner } from "@in/server/db/models/inlineUploads"
import {
  expectedPartLength,
  isPartAccepted,
  markPartAccepted,
  UploadGeometryCache,
  type UploadGeometry,
} from "./geometryCache"

const owner: InlineUploadOwner = { userId: 1, accountSessionId: 10, permanentAuthKeyId: new Uint8Array([1, 2, 3]) }
const uploadId = (byte: number) => new Uint8Array(16).fill(byte)

const putUpload = (
  cache: UploadGeometryCache,
  input: { id?: number; partCount?: number; byteCount?: bigint | null; expiresAt?: number; acceptedParts?: number[] } = {},
): UploadGeometry =>
  cache.put({
    uploadId: uploadId(input.id ?? 1),
    uploadDbId: input.id ?? 1,
    byteCount: input.byteCount === undefined ? 1_000n : input.byteCount,
    partSize: 100,
    partCount: input.partCount ?? 10,
    hardExpiresAt: new Date(input.expiresAt ?? 10_000),
    owner,
    storageFormat: "blocks_v1",
    acceptedParts: input.acceptedParts ?? [],
  })

describe("UploadGeometryCache", () => {
  test("returns geometry to its owner and reports other owners as a mismatch", () => {
    const cache = new UploadGeometryCache(() => 0)
    const geometry = putUpload(cache)

    expect(cache.get(uploadId(1), { ...owner, permanentAuthKeyId: new Uint8Array([1, 2, 3]) })).toBe(geometry)
    expect(cache.get(uploadId(1), { ...owner, userId: 2 })).toBe("owner_mismatch")
    expect(cache.get(uploadId(1), { ...owner, accountSessionId: 11 })).toBe("owner_mismatch")
    expect(cache.get(uploadId(1), { ...owner, permanentAuthKeyId: new Uint8Array([1, 2, 4]) })).toBe("owner_mismatch")
    expect(cache.get(uploadId(1), { userId: 1, accountSessionId: 10 })).toBe("owner_mismatch")
    expect(cache.get(uploadId(2), owner)).toBeUndefined()
    // A mismatch leaves the entry for its owner.
    expect(cache.size).toBe(1)
  })

  test("an owner without an auth key matches only another owner without one", () => {
    const cache = new UploadGeometryCache(() => 0)
    cache.put({ uploadId: uploadId(1), uploadDbId: 1, byteCount: 10n, partSize: 10, partCount: 1,
      hardExpiresAt: new Date(1_000), owner: { userId: 1, accountSessionId: 10 }, storageFormat: null, acceptedParts: [] })

    expect(cache.get(uploadId(1), { userId: 1, accountSessionId: 10 })).not.toBe("owner_mismatch")
    expect(cache.get(uploadId(1), owner)).toBe("owner_mismatch")
  })

  test("copies the owner's auth key so a later caller mutation cannot change it", () => {
    const cache = new UploadGeometryCache(() => 0)
    const key = new Uint8Array([7, 7])
    cache.put({ uploadId: uploadId(1), uploadDbId: 1, byteCount: 10n, partSize: 10, partCount: 1,
      hardExpiresAt: new Date(1_000), owner: { userId: 1, accountSessionId: 10, permanentAuthKeyId: key },
      storageFormat: null, acceptedParts: [] })
    key[0] = 9

    expect(cache.get(uploadId(1), { userId: 1, accountSessionId: 10, permanentAuthKeyId: new Uint8Array([7, 7]) }))
      .not.toBe("owner_mismatch")
  })

  test("drops an entry once its hard expiry is reached", () => {
    let now = 0
    const cache = new UploadGeometryCache(() => now)
    putUpload(cache, { expiresAt: 5_000 })

    now = 4_999
    expect(cache.get(uploadId(1), owner)).toBeDefined()
    now = 5_000
    expect(cache.get(uploadId(1), owner)).toBeUndefined()
    expect(cache.size).toBe(0)
  })

  test("expiry wins over an owner mismatch", () => {
    let now = 0
    const cache = new UploadGeometryCache(() => now)
    putUpload(cache, { expiresAt: 100 })
    now = 100
    expect(cache.get(uploadId(1), { ...owner, userId: 2 })).toBeUndefined()
  })

  test("evicts the least recently used entry past its capacity", () => {
    const cache = new UploadGeometryCache(() => 0, 2)
    putUpload(cache, { id: 1 })
    putUpload(cache, { id: 2 })
    // Reading 1 makes 2 the least recently used.
    expect(cache.get(uploadId(1), owner)).toBeDefined()
    putUpload(cache, { id: 3 })

    expect(cache.size).toBe(2)
    expect(cache.get(uploadId(2), owner)).toBeUndefined()
    expect(cache.get(uploadId(1), owner)).toBeDefined()
    expect(cache.get(uploadId(3), owner)).toBeDefined()
  })

  test("replacing an entry refreshes its recency instead of growing the cache", () => {
    const cache = new UploadGeometryCache(() => 0, 2)
    putUpload(cache, { id: 1 })
    putUpload(cache, { id: 2 })
    putUpload(cache, { id: 1, acceptedParts: [0] })
    putUpload(cache, { id: 3 })

    expect(cache.size).toBe(2)
    expect(cache.get(uploadId(2), owner)).toBeUndefined()
    const replaced = cache.get(uploadId(1), owner)
    expect(replaced !== "owner_mismatch" && replaced !== undefined && isPartAccepted(replaced, 0)).toBe(true)
  })

  test("drops by upload id and by database id", () => {
    const cache = new UploadGeometryCache(() => 0)
    putUpload(cache, { id: 1 })
    putUpload(cache, { id: 2 })
    cache.drop(uploadId(1))
    cache.dropUploadDbId(2)
    expect(cache.size).toBe(0)
  })

  test("seeds accepted parts and ignores indices outside the upload", () => {
    const cache = new UploadGeometryCache(() => 0)
    const geometry = putUpload(cache, { partCount: 12, acceptedParts: [0, 9, 11, 12, -1, 1.5] })

    expect([...Array(12).keys()].filter((index) => isPartAccepted(geometry, index))).toEqual([0, 9, 11])
    expect(geometry.accepted.length).toBe(2)
  })
})

describe("markPartAccepted", () => {
  test("reports each full group once, as its 1-based storage part number", () => {
    const geometry = putUpload(new UploadGeometryCache(() => 0), { partCount: 25, byteCount: 2_450n })
    const completed: number[] = []
    // Out of order within each group: only the part that fills it reports.
    for (const index of [9, 8, 7, 6, 5, 4, 3, 2, 1, 0, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]) {
      const group = markPartAccepted(geometry, index)
      if (group !== undefined) completed.push(group)
      if (index !== 0 && index !== 19) expect(group).toBeUndefined()
    }
    expect(completed).toEqual([1, 2])
    // A repeated part never reports its group again.
    expect(markPartAccepted(geometry, 0)).toBeUndefined()
    expect(markPartAccepted(geometry, 19)).toBeUndefined()
  })

  test("leaves the tail group to finish", () => {
    const geometry = putUpload(new UploadGeometryCache(() => 0), { partCount: 25, byteCount: 2_450n })
    for (let index = 20; index < 25; index += 1) expect(markPartAccepted(geometry, index)).toBeUndefined()
    expect([20, 21, 22, 23, 24].every((index) => isPartAccepted(geometry, index))).toBe(true)
  })

  test("a full tail group still reports when the part count is a multiple of the group size", () => {
    const geometry = putUpload(new UploadGeometryCache(() => 0), { partCount: 20, byteCount: 2_000n })
    for (let index = 10; index < 19; index += 1) expect(markPartAccepted(geometry, index)).toBeUndefined()
    expect(markPartAccepted(geometry, 19)).toBe(2)
  })

  test("an upload of a single group is stored by finish", () => {
    const geometry = putUpload(new UploadGeometryCache(() => 0), { partCount: 10 })
    for (let index = 0; index < 10; index += 1) expect(markPartAccepted(geometry, index)).toBeUndefined()
    expect(isPartAccepted(geometry, 9)).toBe(true)
  })

  test("counts parts seeded from the database toward a group", () => {
    const geometry = putUpload(new UploadGeometryCache(() => 0), {
      partCount: 30,
      byteCount: 3_000n,
      acceptedParts: [10, 11, 12, 13, 14, 15, 16, 17, 18],
    })
    expect(markPartAccepted(geometry, 19)).toBe(2)
  })
})

describe("expectedPartLength", () => {
  test("only the last part of a known size is short", () => {
    const geometry = { byteCount: 950n, partSize: 100, partCount: 10 }
    expect(expectedPartLength(geometry, 0)).toBe(100)
    expect(expectedPartLength(geometry, 8)).toBe(100)
    expect(expectedPartLength(geometry, 9)).toBe(50)
  })

  test("every part is full while the size is unknown", () => {
    const geometry = { byteCount: null, partSize: 100, partCount: 10 }
    expect(expectedPartLength(geometry, 9)).toBe(100)
  })
})
