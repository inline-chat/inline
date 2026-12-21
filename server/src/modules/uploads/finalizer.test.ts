import { createHash } from "node:crypto"
import sharp from "sharp"
import { describe, expect, test } from "bun:test"
import {
  inlineUploadFileUniqueId,
  inlineUploadPhotoSizeFileUniqueId,
  inlineUploadPublicationPath,
  type InlineUploadPartRecord,
  type InlineUploadRecord,
} from "@in/server/db/models/inlineUploads"
import { UploadIntegrityError, UploadMediaFinalizer } from "./finalizer"
import type { UploadPartStore } from "./partStore"
import { FileByteLengthError } from "@in/server/modules/files/readFileBytes"
import { prepareFileObjectRecord } from "@in/server/modules/files/uploadAFile"
import { INLINE_MEDIA_UPLOAD_MAX_BYTES, INLINE_TRANSFER_PART_SIZE } from "@inline-chat/protocol/transfers"

const bytes = new TextEncoder().encode("verified part")

const part: InlineUploadPartRecord = {
  partIndex: 0,
  byteCount: bytes.length,
  sha256: createHash("sha256").update(bytes).digest(),
  storedByteCount: bytes.length,
  storedSha256: createHash("sha256").update(bytes).digest(),
  objectKey: "part-0",
}

const upload = {
  fileName: "proof.bin",
  mimeType: "application/octet-stream",
  byteCount: BigInt(bytes.length),
  sha256: createHash("sha256").update(bytes).digest(),
  kind: "document",
  userId: 7,
} as InlineUploadRecord

describe("native upload finalizer integrity", () => {
  test("prepares a 500 MB stored video without whole-file buffering or video transcoding", async () => {
    const size = INLINE_MEDIA_UPLOAD_MAX_BYTES.video
    const chunk = new Uint8Array(INLINE_TRANSFER_PART_SIZE).fill(73)
    const digest = createHash("sha256")
    for (let offset = 0; offset < size; offset += chunk.length) digest.update(chunk.subarray(0, Math.min(chunk.length, size - offset)))
    let emitted = 0
    let largestChunk = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (emitted === size) { controller.close(); return }
        const bytes = chunk.subarray(0, Math.min(chunk.length, size - emitted))
        largestChunk = Math.max(largestChunk, bytes.length)
        emitted += bytes.length
        controller.enqueue(bytes)
      },
    })
    const store: UploadPartStore = {
      async put() { throw new Error("not used") },
      async read() { throw new Error("not used") },
      async remove() {},
    }
    const publication = await new UploadMediaFinalizer(store).prepareStoredPublication({
      upload: {
        ...upload, uploadId: Buffer.alloc(16), kind: "video", fileName: "proof.mp4", mimeType: "video/mp4",
        byteCount: BigInt(size), sha256: digest.digest(), videoWidth: 1280, videoHeight: 720, duration: 100,
      },
      stream,
      assertOwnership: async () => {},
    })
    expect(publication.file.record.fileSize).toBe(size)
    expect(publication.media).toMatchObject({ kind: "video", width: 1280, height: 720, duration: 100 })
    expect(emitted).toBe(size)
    expect(largestChunk).toBeLessThanOrEqual(INLINE_TRANSFER_PART_SIZE)
  }, 30_000)
  test("treats bounded storage length mismatch as terminal integrity failure", async () => {
    const store: UploadPartStore = {
      async put() { throw new Error("not used") },
      async read() { throw new FileByteLengthError() },
      async remove() {},
    }
    await expect(new UploadMediaFinalizer(store).preparePublication({
      upload, parts: [part], assertOwnership: async () => {},
    })).rejects.toBeInstanceOf(UploadIntegrityError)
  })

  test("refills before the slowest initial read completes", async () => {
    let unblock!: () => void
    const slow = new Promise<void>((resolve) => { unblock = resolve })
    const partBytes = Array.from({ length: 6 }, (_, index) => new Uint8Array([index]))
    const parts = partBytes.map((data, partIndex) => ({
      partIndex, byteCount: 1, sha256: createHash("sha256").update(data).digest(),
      storedByteCount: 1, storedSha256: createHash("sha256").update(data).digest(),
      objectKey: String(partIndex),
    }))
    const reads: number[] = []
    const store: UploadPartStore = {
      async put() { throw new Error("not used") },
      async read(key) {
        const index = Number(key)
        reads.push(index)
        if (index === 3) await slow
        if (index === 4) unblock()
        return partBytes[index]!
      },
      async remove() {},
    }
    const boundary = new Error("verified assembly")
    let ownershipChecks = 0
    try {
      await expect(new UploadMediaFinalizer(store).preparePublication({
        upload: { ...upload, byteCount: 6n, sha256: createHash("sha256").update(Buffer.concat(partBytes)).digest() },
        parts,
        assertOwnership: async () => { if (++ownershipChecks === 2) throw boundary },
      })).rejects.toBe(boundary)
      expect(reads).toEqual([0, 1, 2, 3, 4, 5])
    } finally { unblock() }
  })

  test("cancellation stops refill and drains the already admitted reads", async () => {
    const abort = new AbortController()
    let reads = 0
    let active = 0
    const store: UploadPartStore = {
      async put() { throw new Error("not used") },
      async read() {
        reads += 1
        active += 1
        await Bun.sleep(1)
        abort.abort()
        active -= 1
        return bytes
      },
      async remove() {},
    }
    await expect(new UploadMediaFinalizer(store).preparePublication({
      upload, parts: Array.from({ length: 8 }, (_, partIndex) => ({ ...part, partIndex })),
      assertOwnership: async () => {}, signal: abort.signal,
    })).rejects.toMatchObject({ name: "AbortError" })
    expect(reads).toBe(4)
    expect(active).toBe(0)
  })

  test("does not begin publication after cancellation", async () => {
    let reads = 0
    const store: UploadPartStore = {
      async put() { throw new Error("not used") },
      async read() { reads += 1; return bytes },
      async remove() {},
    }
    const controller = new AbortController()
    controller.abort()

    await expect(new UploadMediaFinalizer(store).preparePublication({
      upload,
      parts: [part],
      assertOwnership: async () => {},
      signal: controller.signal,
    })).rejects.toMatchObject({ name: "AbortError" })
    expect(reads).toBe(0)
  })

  test("cancels a stalled stored-object body after response headers", async () => {
    const store: UploadPartStore = {
      async put() { throw new Error("not used") },
      async read() { throw new Error("not used") },
      async remove() {},
    }
    const controller = new AbortController()
    let canceled = false
    const stream = new ReadableStream<Uint8Array>({
      pull() {},
      cancel() { canceled = true },
    })
    const finalization = new UploadMediaFinalizer(store).prepareStoredPublication({
      upload,
      stream,
      assertOwnership: async () => {},
      signal: controller.signal,
    })
    await Bun.sleep(1)
    controller.abort(new DOMException("test cancellation", "AbortError"))

    await expect(finalization).rejects.toMatchObject({ name: "AbortError" })
    expect(canceled).toBe(true)
  })

  test("rejects substituted part bytes before media publication", async () => {
    const store: UploadPartStore = {
      async put() { throw new Error("not used") },
      async read() { return new TextEncoder().encode("altered part!") },
      async remove() {},
    }
    await expect(new UploadMediaFinalizer(store).preparePublication({
      upload,
      parts: [part],
      assertOwnership: async () => {},
    }))
      .rejects.toBeInstanceOf(UploadIntegrityError)
  })

  test("rejects an incorrect whole-file commitment", async () => {
    const store: UploadPartStore = {
      async put() { throw new Error("not used") },
      async read() { return bytes },
      async remove() {},
    }
    const wrongCommitment = {
      ...upload,
      sha256: Buffer.alloc(32, 9),
    }
    await expect(new UploadMediaFinalizer(store).preparePublication({
      upload: wrongCommitment,
      parts: [part],
      assertOwnership: async () => {},
    })).rejects.toBeInstanceOf(UploadIntegrityError)
  })

  test("prefetches four parts while preserving ordered assembly", async () => {
    const partBytes = Array.from({ length: 9 }, (_, index) => new Uint8Array([index + 1]))
    const parts = partBytes.map((value, partIndex): InlineUploadPartRecord => ({
      partIndex,
      byteCount: value.length,
      sha256: createHash("sha256").update(value).digest(),
      storedByteCount: value.length,
      storedSha256: createHash("sha256").update(value).digest(),
      objectKey: `part-${partIndex}`,
    }))
    let activeReads = 0
    let maximumActiveReads = 0
    let readCount = 0
    const store: UploadPartStore = {
      async put() { throw new Error("not used") },
      async read(key) {
        const index = Number(key.slice("part-".length))
        activeReads += 1
        readCount += 1
        maximumActiveReads = Math.max(maximumActiveReads, activeReads)
        await Bun.sleep(9 - index)
        activeReads -= 1
        return partBytes[index]!
      },
      async remove() {},
    }
    const publicationBoundary = new Error("publication boundary")
    let ownershipChecks = 0

    await expect(new UploadMediaFinalizer(store).preparePublication({
      upload: {
        ...upload,
        byteCount: 9n,
        sha256: createHash("sha256").update(Buffer.concat(partBytes)).digest(),
      },
      parts,
      assertOwnership: async () => {
        ownershipChecks += 1
        if (ownershipChecks === 2) throw publicationBoundary
      },
    })).rejects.toBe(publicationBoundary)

    expect(readCount).toBe(parts.length)
    expect(maximumActiveReads).toBe(4)
  })

  const unusedStore: UploadPartStore = {
    async put() { throw new Error("not used") },
    async read() { throw new Error("not used") },
    async remove() {},
  }

  test("publishes a verified document from metadata alone", async () => {
    const size = 300 * 1024 * 1024
    const publication = await new UploadMediaFinalizer(unusedStore).prepareBufferedPublication({
      upload: { ...upload, uploadId: Buffer.alloc(16), fileName: "report.pdf", mimeType: "application/pdf", byteCount: BigInt(size) },
      assertOwnership: async () => {},
    })
    expect(publication.file.record.fileSize).toBe(size)
    expect(publication.media.kind).toBe("document")
  })

  test("decodes a buffered photo from its frames and requires them", async () => {
    const png = Uint8Array.from(await sharp({
      create: { width: 2, height: 1, channels: 3, background: { r: 10, g: 20, b: 30 } },
    }).png().toBuffer())
    const photo = {
      ...upload, uploadId: Buffer.alloc(16), kind: "photo", fileName: "pixel.png", mimeType: "image/png",
      byteCount: BigInt(png.length), sha256: createHash("sha256").update(png).digest(),
    } as InlineUploadRecord
    const finalizer = new UploadMediaFinalizer(unusedStore)
    await expect(finalizer.prepareBufferedPublication({ upload: photo, assertOwnership: async () => {} }))
      .rejects.toBeInstanceOf(UploadIntegrityError)
    const publication = await finalizer.prepareBufferedPublication({
      upload: photo,
      frames: [png.subarray(0, 10), png.subarray(10)],
      assertOwnership: async () => {},
    })
    expect(publication.media).toMatchObject({ kind: "photo", width: 2, height: 1, format: "png", transparent: false })
    await expect(finalizer.prepareBufferedPublication({
      upload: photo, frames: [png.subarray(0, 10)], assertOwnership: async () => {},
    })).rejects.toBeInstanceOf(UploadIntegrityError)
  })

  test("records that a photo is transparent", async () => {
    const png = Uint8Array.from(await sharp({
      create: { width: 40, height: 40, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 0 } },
    }).png().toBuffer())
    const publication = await new UploadMediaFinalizer(unusedStore).prepareBufferedPublication({
      upload: {
        ...upload, uploadId: Buffer.alloc(16), kind: "photo", fileName: "logo.png", mimeType: "image/png",
        byteCount: BigInt(png.length), sha256: createHash("sha256").update(png).digest(),
      } as InlineUploadRecord,
      frames: [png],
      assertOwnership: async () => {},
    })
    expect(publication.media).toMatchObject({ kind: "photo", transparent: true })
  })

  test("publishes a staged GPS-tagged photo verbatim so the stored object matches the verified upload", async () => {
    const jpeg = Uint8Array.from(await sharp({
      create: { width: 120, height: 80, channels: 3, background: { r: 10, g: 20, b: 30 } },
    })
      .withMetadata({ orientation: 6 })
      .withExifMerge({ IFD3: { GPSLatitudeRef: "N", GPSLatitude: "37/1 46/1 30/1" } })
      .jpeg()
      .toBuffer())
    const photo = {
      ...upload, uploadId: Buffer.alloc(16), kind: "photo", fileName: "located.jpg", mimeType: "image/jpeg",
      byteCount: BigInt(jpeg.length), sha256: createHash("sha256").update(jpeg).digest(),
    } as InlineUploadRecord
    const stored: Buffer[] = []
    const finalizer = new UploadMediaFinalizer(unusedStore, async () => {}, async (file, fileType, metadata, context, identity) => {
      stored.push(Buffer.from(await file.arrayBuffer()))
      return prepareFileObjectRecord(file.size, fileType, metadata, context, identity)
    })

    // The worker already stored and verified these exact bytes at the publication key.
    const publication = await finalizer.prepareBufferedPublication({
      upload: photo,
      frames: [jpeg],
      assertOwnership: async () => {},
    })

    expect(stored).toHaveLength(0)
    expect(publication.file.record.fileSize).toBe(jpeg.length)
    expect(publication.media).toMatchObject({ kind: "photo", width: 80, height: 120, format: "jpeg", transparent: false })
  })

  describe("photo sizes", () => {
    const cameraPhoto = async () => {
      const jpeg = Uint8Array.from(await sharp({
        create: { width: 1600, height: 1200, channels: 3, background: { r: 10, g: 20, b: 30 } },
      }).jpeg().toBuffer())
      return {
        jpeg,
        upload: {
          ...upload, id: 41, uploadId: Buffer.alloc(16, 3), kind: "photo", fileName: "camera.jpg",
          mimeType: "image/jpeg", byteCount: BigInt(jpeg.length), sha256: createHash("sha256").update(jpeg).digest(),
          resultFileUniqueId: null,
        } as unknown as InlineUploadRecord,
      }
    }
    const recordingStore = () => {
      const paths: string[] = []
      const store = async (...args: Parameters<typeof prepareFileObjectRecord>) => {
        paths.push(args[4]!.path)
        return prepareFileObjectRecord(...args)
      }
      return {
        paths,
        store: async (file: File, fileType: Parameters<typeof prepareFileObjectRecord>[1],
          metadata: Parameters<typeof prepareFileObjectRecord>[2], context: { userId: number },
          identity?: Parameters<typeof prepareFileObjectRecord>[4]) =>
          store(file.size, fileType, metadata, context, identity),
      }
    }

    test("a published photo carries its sizes, each stored under the upload's own identity", async () => {
      const { jpeg, upload: photo } = await cameraPhoto()
      const { paths, store } = recordingStore()
      const finalizer = new UploadMediaFinalizer(unusedStore, async () => {}, store)
      const publication = await finalizer.prepareBufferedPublication({
        upload: photo, frames: [jpeg], assertOwnership: async () => {},
      })
      if (publication.media.kind !== "photo") throw new Error("expected a photo")
      const sizes = publication.media.sizes ?? []
      expect(sizes.map((size) => [size.type, size.width, size.height])).toEqual([
        ["e", 1280, 960], ["d", 800, 600], ["c", 320, 240],
      ])
      for (const size of sizes) {
        const id = inlineUploadPhotoSizeFileUniqueId(photo, size.type)
        expect(id).toMatch(/^INP[A-Za-z0-9_-]{21}$/)
        expect(size.file.record).toMatchObject({ fileUniqueId: id, userId: 7, fileType: "photo", mimeType: "image/jpeg" })
        expect(size.file.path).toBe(inlineUploadPublicationPath(id))
      }
      // The original was stored by the worker; only the three sizes were written here.
      expect(paths.sort()).toEqual(sizes.map((size) => size.file.path).sort())
      expect(new Set([inlineUploadFileUniqueId(photo), ...sizes.map((size) => size.file.record.fileUniqueId)]).size).toBe(4)
    })

    test("a photo whose sizes fail still publishes with its full size", async () => {
      const { jpeg, upload: photo } = await cameraPhoto()
      const finalizer = new UploadMediaFinalizer(unusedStore, async () => {}, async () => {
        throw new Error("storage down")
      })
      const publication = await finalizer.prepareBufferedPublication({
        upload: photo, frames: [jpeg], assertOwnership: async () => {},
      })
      expect(publication.media).toMatchObject({ kind: "photo", width: 1600, height: 1200, sizes: [] })
    })

    test("sizes that stored publish even when another size failed", async () => {
      const { jpeg, upload: photo } = await cameraPhoto()
      const finalizer = new UploadMediaFinalizer(unusedStore, async () => {}, async (...args) => {
        if (args[4]!.fileUniqueId === inlineUploadPhotoSizeFileUniqueId(photo, "d")) throw new Error("storage blip")
        return prepareFileObjectRecord(args[0].size, args[1], args[2], args[3], args[4])
      })
      const publication = await finalizer.prepareBufferedPublication({
        upload: photo, frames: [jpeg], assertOwnership: async () => {},
      })
      expect(publication.media.kind === "photo" && publication.media.sizes?.map((size) => size.type)).toEqual(["e", "c"])
    })

    test("sizes made before the finish are used, not made again", async () => {
      const { jpeg, upload: photo } = await cameraPhoto()
      const { paths, store } = recordingStore()
      let renders = 0
      const finalizer = new UploadMediaFinalizer(unusedStore, async () => {}, store, async (bytes) => {
        renders += 1
        const { renderPhotoSizes } = await import("@in/server/modules/files/photoSizes")
        return renderPhotoSizes(bytes)
      })
      finalizer.warmPhotoSizes(photo, jpeg)
      finalizer.warmPhotoSizes(photo, jpeg)
      const publication = await finalizer.prepareBufferedPublication({
        upload: photo, frames: [jpeg], assertOwnership: async () => {},
      })
      expect(renders).toBe(1)
      expect(paths).toHaveLength(3)
      expect(publication.media.kind === "photo" && publication.media.sizes?.length).toBe(3)
    })

    test("a large transparent photo is recorded as transparent, also when its sizes were made early", async () => {
      const block = await sharp({ create: { width: 800, height: 600, channels: 4, background: "#c85014" } }).png().toBuffer()
      const png = Uint8Array.from(await sharp({
        create: { width: 1600, height: 1200, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
      }).composite([{ input: block, gravity: "centre" }]).png().toBuffer())
      const { upload: camera } = await cameraPhoto()
      const photo = {
        ...camera, fileName: "logo.png", mimeType: "image/png",
        byteCount: BigInt(png.length), sha256: createHash("sha256").update(png).digest(),
      } as InlineUploadRecord
      for (const warm of [false, true]) {
        const { store } = recordingStore()
        const finalizer = new UploadMediaFinalizer(unusedStore, async () => {}, store)
        if (warm) finalizer.warmPhotoSizes(photo, png)
        const publication = await finalizer.prepareBufferedPublication({
          upload: photo, frames: [png], assertOwnership: async () => {},
        })
        expect(publication.media).toMatchObject({ kind: "photo", format: "png", transparent: true })
        expect(publication.media.kind === "photo" && publication.media.sizes?.map((size) => size.type)).toEqual(["e", "d", "c"])
      }
    })

    test("discarding a photo removes its sizes after any early write lands", async () => {
      const { jpeg, upload } = await cameraPhoto()
      const photo = { ...upload, resultFileUniqueId: inlineUploadFileUniqueId(upload) } as InlineUploadRecord
      const events: string[] = []
      const finalizer = new UploadMediaFinalizer(unusedStore, async (key) => { events.push(`remove ${key}`) },
        async (...args) => {
          await new Promise((resolve) => setTimeout(resolve, 20))
          events.push(`store ${args[4]!.path}`)
          return prepareFileObjectRecord(args[0].size, args[1], args[2], args[3], args[4])
        })
      finalizer.warmPhotoSizes(photo, jpeg)
      await finalizer.discardPublication(photo)
      const removed = events.filter((event) => event.startsWith("remove")).map((event) => event.slice(7))
      expect(removed.sort()).toEqual([photo.resultFileUniqueId!, ...["c", "d", "e"].map((type) =>
        inlineUploadPhotoSizeFileUniqueId(photo, type as "c"))]
        .map((id) => `files/${inlineUploadPublicationPath(id)}`).sort())
      expect(events.findIndex((event) => event.startsWith("remove")))
        .toBeGreaterThan(events.findLastIndex((event) => event.startsWith("store")))
    })
  })
})
