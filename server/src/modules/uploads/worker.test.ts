import { createHash } from "node:crypto"
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { eq } from "drizzle-orm"
import { RpcError_Code, UploadKind, type UploadComplete } from "@inline-chat/protocol/core"
import { INLINE_TRANSFER_PART_SIZE } from "@inline-chat/protocol/transfers"
import { setupTestLifecycle, testUtils } from "@in/server/__tests__/setup"
import { db } from "@in/server/db"
import {
  InlineUploadRepository,
  inlineUploadPublicationPath,
  type InlineUploadPublication,
  type InlineUploadRecord,
} from "@in/server/db/models/inlineUploads"
import { filePartHashes, files, inlineUploadParts, inlineUploadStorageParts, inlineUploads } from "@in/server/db/schema"
import { encrypt } from "@in/server/modules/encryption/encryption"
import type { HandlerContext } from "@in/server/realtime/types"
import { ApiError, InlineError } from "@in/server/types/errors"
import { UploadMediaFinalizer, type MediaUploadFinalizer } from "./finalizer"
import {
  MultipartStorageUnavailableError,
  MultipartUploadNotFoundError,
  multipartEtag,
  type MultipartObjectHead,
  type MultipartObjectStore,
  type MultipartUploadedPart,
} from "./multipartStore"
import { NativeUploadOperations } from "./operations"
import { UploadPartStorageUnavailableError, type UploadPartStore } from "./partStore"
import { NativeUploadWorker, storagePartGeometry } from "./worker"
import { UploadGroupBuffer } from "./groupBuffer"
import { UploadBlockBuffer } from "./blockBuffer"

setDefaultTimeout(120_000)

// Always stop test-owned workers, including when an assertion or wait fails.
// Otherwise their background DB work races the next test's TRUNCATE.
const activeWorkers = new Set<NativeUploadWorker>()
const createWorker = (...args: ConstructorParameters<typeof NativeUploadWorker>) => {
  const worker = new NativeUploadWorker(...args)
  activeWorkers.add(worker)
  return worker
}
afterEach(async () => {
  const stopped = await Promise.allSettled([...activeWorkers].map((worker) => worker.stop()))
  activeWorkers.clear()
  const failures = stopped.filter((result) => result.status === "rejected")
  if (failures.length) throw new AggregateError(failures.map((result) => result.reason), "Test upload workers failed to stop")
})


const context = (userId: number, sessionId: number): HandlerContext => ({
  userId,
  sessionId,
  connectionId: "native-upload-worker-test",
  sendRaw: () => {},
  sendRpcReply: () => {},
})

class MemoryPartStore implements UploadPartStore {
  readonly objects = new Map<string, Uint8Array>()
  puts = 0

  async put(input: {
    uploadId: Uint8Array
    partIndex: number
    sha256: Uint8Array
    data: Uint8Array
  }): Promise<string> {
    this.puts += 1
    const key = `${Buffer.from(input.uploadId).toString("hex")}/${input.partIndex}`
    this.objects.set(key, input.data.slice())
    return key
  }

  reads = 0
  removes = 0
  async read(key: string): Promise<Uint8Array> {
    this.reads += 1
    const bytes = this.objects.get(key)
    if (!bytes) throw new Error(`Missing staging object ${key}`)
    return bytes.slice()
  }

  async remove(key: string): Promise<void> {
    this.removes += 1
    this.objects.delete(key)
  }
}

class BatchingPartStore extends MemoryPartStore {
  batchRemoves = 0
  async removeMany(keys: readonly string[]): Promise<void> {
    this.batchRemoves += 1
    for (const key of keys) this.objects.delete(key)
  }
}

class MemoryMultipartStore implements MultipartObjectStore {
  readonly sessions = new Map<string, { key: string; parts: Map<number, Uint8Array> }>()
  readonly objects = new Map<string, { bytes: Uint8Array; etag: string }>()
  readonly uploadedByteCounts: number[] = []
  readonly uploadPartCounts = new Map<number, number>()
  createCount = 0
  completeCount = 0
  uploadDelayMs = 0
  loseCompleteResponseOnce = false
  expireFirstPartSessionOnce = false
  invalidateCompleteOnce = false

  async create(key: string): Promise<string> {
    const uploadId = `session-${++this.createCount}`
    this.sessions.set(uploadId, { key, parts: new Map() })
    return uploadId
  }

  async uploadPart(input: {
    key: string
    uploadId: string
    partNumber: number
    bytes: Uint8Array
  }): Promise<MultipartUploadedPart> {
    this.uploadPartCounts.set(
      input.partNumber,
      (this.uploadPartCounts.get(input.partNumber) ?? 0) + 1,
    )
    if (this.uploadDelayMs > 0) await Bun.sleep(this.uploadDelayMs)
    if (this.expireFirstPartSessionOnce) {
      this.expireFirstPartSessionOnce = false
      this.sessions.delete(input.uploadId)
      throw new MultipartUploadNotFoundError()
    }
    const session = this.sessions.get(input.uploadId)
    if (!session || session.key !== input.key) throw new MultipartUploadNotFoundError()
    session.parts.set(input.partNumber, input.bytes.slice())
    this.uploadedByteCounts.push(input.bytes.byteLength)
    return {
      partNumber: input.partNumber,
      etag: createHash("md5").update(input.bytes).digest("hex"),
    }
  }

  async complete(input: {
    key: string
    uploadId: string
    parts: MultipartUploadedPart[]
  }): Promise<{ etag: string }> {
    const session = this.sessions.get(input.uploadId)
    if (!session || session.key !== input.key) throw new MultipartUploadNotFoundError()
    if (this.invalidateCompleteOnce) {
      this.invalidateCompleteOnce = false
      throw new MultipartUploadNotFoundError()
    }
    const bytes = Buffer.concat(input.parts.map(({ partNumber }) => {
      const part = session.parts.get(partNumber)
      if (!part) throw new Error(`Missing multipart part ${partNumber}`)
      return Buffer.from(part)
    }))
    const etag = multipartEtag(input.parts)
    this.objects.set(input.key, { bytes, etag })
    this.sessions.delete(input.uploadId)
    this.completeCount += 1
    if (this.loseCompleteResponseOnce) {
      this.loseCompleteResponseOnce = false
      throw new MultipartStorageUnavailableError()
    }
    return { etag }
  }

  async abort(_key: string, uploadId: string): Promise<void> {
    this.sessions.delete(uploadId)
  }

  async head(key: string): Promise<MultipartObjectHead | undefined> {
    const object = this.objects.get(key)
    return object ? { byteCount: object.bytes.byteLength, etag: object.etag } : undefined
  }

  streams = 0
  async stream(key: string): Promise<ReadableStream<Uint8Array>> {
    this.streams += 1
    const object = this.objects.get(key)
    if (!object) throw new Error(`Missing completed object ${key}`)
    return new Blob([Uint8Array.from(object.bytes)]).stream()
  }

  async remove(key: string): Promise<void> {
    this.objects.delete(key)
  }
}

/** A store that also writes whole objects in one request, like R2's PutObject. */
class PuttingMultipartStore extends MemoryMultipartStore {
  putCount = 0

  async put(input: { key: string; bytes: Uint8Array }): Promise<{ etag: string }> {
    this.putCount += 1
    const etag = createHash("md5").update(input.bytes).digest("hex")
    this.objects.set(input.key, { bytes: input.bytes.slice(), etag })
    return { etag }
  }
}

/** Holds every final-object PUT until released; the first `failures` PUTs fail. */
class GatedPuttingMultipartStore extends PuttingMultipartStore {
  attempts = 0
  #release!: () => void
  readonly released = new Promise<void>((resolve) => { this.#release = resolve })

  constructor(private readonly failures = 0, private readonly gated = false) {
    super()
  }

  release(): void {
    this.#release()
  }

  override async put(input: { key: string; bytes: Uint8Array; signal?: AbortSignal }): Promise<{ etag: string }> {
    this.attempts += 1
    if (this.attempts <= this.failures) throw new MultipartStorageUnavailableError()
    if (this.gated) {
      await Promise.race([
        this.released,
        new Promise<void>((resolve) => {
          input.signal?.addEventListener("abort", () => resolve(), { once: true })
          if (input.signal?.aborted) resolve()
        }),
      ])
      if (input.signal?.aborted) throw new MultipartStorageUnavailableError()
    }
    return await super.put(input)
  }
}

/** Staging that is down. */
class FailingPartStore extends BatchingPartStore {
  override async put(): Promise<string> {
    throw new UploadPartStorageUnavailableError()
  }
}

class ThumbnailLookupRepository extends InlineUploadRepository {
  thumbnailLookups = 0

  override async completedPhotoId(
    ...args: Parameters<InlineUploadRepository["completedPhotoId"]>
  ): Promise<number | undefined> {
    this.thumbnailLookups += 1
    return await super.completedPhotoId(...args)
  }
}

/** Holds staging writes until released. */
class GatedPartStore extends BatchingPartStore {
  writes = 0
  #release!: () => void
  readonly released = new Promise<void>((resolve) => { this.#release = resolve })

  release(): void {
    this.#release()
  }

  override async put(input: Parameters<MemoryPartStore["put"]>[0]): Promise<string> {
    this.writes += 1
    await this.released
    return await super.put(input)
  }
}

class CountingRenewRepository extends InlineUploadRepository {
  renewCalls = 0

  override async renew(
    input: Parameters<InlineUploadRepository["renew"]>[0],
    signal?: AbortSignal,
  ): Promise<boolean> {
    this.renewCalls += 1
    return await super.renew(input, signal)
  }
}

class LostInstallResponseRepository extends InlineUploadRepository {
  #loseResponse = true

  override async installStorageSession(
    input: Parameters<InlineUploadRepository["installStorageSession"]>[0],
  ): Promise<Awaited<ReturnType<InlineUploadRepository["installStorageSession"]>>> {
    const result = await super.installStorageSession(input)
    if (this.#loseResponse && result.installed) {
      this.#loseResponse = false
      throw new Error("lost storage-session commit response")
    }
    return result
  }
}

class HangingRenewRepository extends InlineUploadRepository {
  renewCalls = 0
  renewSignal: AbortSignal | undefined

  override async renew(
    _input: Parameters<InlineUploadRepository["renew"]>[0],
    signal?: AbortSignal,
  ): Promise<boolean> {
    this.renewCalls += 1
    this.renewSignal = signal
    return new Promise<boolean>((_, reject) => {
      const onAbort = () => reject(signal?.reason)
      signal?.addEventListener("abort", onAbort, { once: true })
      if (signal?.aborted) onAbort()
    })
  }
}

class HangingCleanupRepository extends InlineUploadRepository {
  listExpiredCalls = 0

  override async listExpired(): Promise<Array<{ id: number }>> {
    this.listExpiredCalls += 1
    return await new Promise<Array<{ id: number }>>(() => {})
  }
}

const publicationFor = (upload: InlineUploadRecord): InlineUploadPublication => {
  if (!upload.resultFileUniqueId) throw new Error("Missing publication identity")
  const path = inlineUploadPublicationPath(upload.resultFileUniqueId)
  const encryptedPath = encrypt(path)
  const encryptedName = encrypt(upload.fileName)
  const encryptedDocumentName = encrypt(upload.fileName)
  return {
    file: {
      record: {
        fileUniqueId: upload.resultFileUniqueId,
        userId: upload.userId,
        pathEncrypted: encryptedPath.encrypted,
        pathIv: encryptedPath.iv,
        pathTag: encryptedPath.authTag,
        nameEncrypted: encryptedName.encrypted,
        nameIv: encryptedName.iv,
        nameTag: encryptedName.authTag,
        fileType: "document",
        fileSize: Number(upload.byteCount),
        mimeType: upload.mimeType,
      },
      path,
      fileName: upload.fileName,
    },
    media: {
      kind: "document",
      fileName: encryptedDocumentName.encrypted,
      fileNameIv: encryptedDocumentName.iv,
      fileNameTag: encryptedDocumentName.authTag,
    },
  }
}

const makeFinalizer = (expected: Uint8Array, onStored?: () => void): MediaUploadFinalizer => ({
  async preparePublication() { throw new Error("Legacy path was not expected") },
  async prepareStoredPublication({ upload, stream, assertOwnership }) {
    const bytes = new Uint8Array(await new Response(stream).arrayBuffer())
    expect(Buffer.from(bytes).equals(Buffer.from(expected))).toBe(true)
    expect(createHash("sha256").update(bytes).digest("hex"))
      .toBe(Buffer.from(upload.sha256!).toString("hex"))
    await assertOwnership()
    onStored?.()
    return publicationFor(upload)
  },
  async prepareBufferedPublication({ upload, frames, assertOwnership }) {
    if (frames) expect(Buffer.concat(frames.map((frame) => Buffer.from(frame))).equals(Buffer.from(expected))).toBe(true)
    await assertOwnership()
    onStored?.()
    return publicationFor(upload)
  },
  async discardPublication() {},
  async project(_kind, fileUniqueId): Promise<UploadComplete> {
    return { fileUniqueId, media: { oneofKind: undefined } }
  },
})

const waitFor = async (condition: () => boolean | Promise<boolean>, timeoutMs = 15_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (!await condition()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for upload worker")
    await Bun.sleep(20)
  }
}

const saveBody = async (
  operations: NativeUploadOperations,
  requestContext: HandlerContext,
  body: Uint8Array,
  clientByte: number,
) => {
  const created = await operations.create({
    clientUploadId: new Uint8Array(16).fill(clientByte),
    fileName: `worker-${clientByte}.bin`,
    mimeType: "application/octet-stream",
    byteCount: BigInt(body.byteLength),
    sha256: createHash("sha256").update(body).digest(),
    kind: UploadKind.DOCUMENT,
    metadata: { oneofKind: undefined },
  }, requestContext)
  for (let partIndex = 0; partIndex < created.partCount; partIndex += 1) {
    const offset = partIndex * created.partSize
    await operations.savePart({
      uploadId: created.uploadId,
      partIndex,
      data: body.subarray(offset, Math.min(offset + created.partSize, body.byteLength)),
    }, requestContext)
  }
  return created
}

describe("native upload multipart worker", () => {
  setupTestLifecycle()

  test.each([[true, false], [false, false], [true, true]] as const)("processing cancellation fences late publication and cleans a provider that settles late (local abort %s, stop %s)", async (localAbort, stopDuringCancel) => {
    const user = await testUtils.createUser(`native-upload-worker-cancel-${localAbort}-${stopDuringCancel}@example.test`)
    const account = await testUtils.createSessionForUser(user.id)
    const caller = context(user.id, account.session.id)
    const owner = { userId: user.id, accountSessionId: account.session.id }
    const repository = new InlineUploadRepository()
    const staging = new MemoryPartStore()
    const multipart = new MemoryMultipartStore()
    const body = new Uint8Array([91, 92])
    let enteredResolve!: () => void
    const entered = new Promise<void>((resolve) => { enteredResolve = resolve })
    let release!: () => void
    const blocked = new Promise<void>((resolve) => { release = resolve })
    let activeSignal: AbortSignal | undefined
    let finalizerSettled = false
    const lateWrite = async ({ upload, signal, stream }: {
      upload: InlineUploadRecord
      signal?: AbortSignal
      stream?: ReadableStream<Uint8Array>
    }) => {
      activeSignal = signal
      if (stream) await new Response(stream).arrayBuffer()
      enteredResolve()
      // Model a provider write that ignores cancellation until settlement.
      await blocked
      const key = `files/${inlineUploadPublicationPath(upload.resultFileUniqueId!)}`
      multipart.objects.set(key, { bytes: body, etag: "late-write" })
      finalizerSettled = true
      return publicationFor(upload)
    }
    const finalizer: MediaUploadFinalizer = {
      ...makeFinalizer(body),
      prepareStoredPublication: lateWrite,
      prepareBufferedPublication: lateWrite,
      async discardPublication(upload) {
        await multipart.remove(`files/${inlineUploadPublicationPath(upload.resultFileUniqueId!)}`)
      },
    }
    const worker = createWorker(repository, staging, multipart, finalizer, { concurrency: 1, pollIntervalMs: 20 })
    const operations = new NativeUploadOperations(repository, staging, finalizer,
      (id) => worker.wake(id), (upload) => worker.discardStorage(upload),
      localAbort ? (id) => worker.cancel(id) : () => {})
    const created = await saveBody(operations, caller, body, localAbort ? 90 : 91)
    await operations.finish({ uploadId: created.uploadId }, caller)
    worker.start()
    try {
      await entered
      expect((await operations.cancel({ uploadId: created.uploadId }, caller)).canceled).toBe(true)
      expect(activeSignal?.aborted).toBe(localAbort)
      expect(await repository.activeReservedBytes(owner)).toBe(0n)
      const stopping = stopDuringCancel ? worker.stop() : undefined
      release()
      await waitFor(() => finalizerSettled && multipart.objects.size === 0)
      await worker.stop()
      await stopping
      const stored = await repository.get(created.uploadId, owner)
      expect(stored?.status).toBe("canceled")
      expect(stored?.resultMediaId).toBeNull()
      expect(await db.select().from(files).where(eq(files.fileUniqueId, stored!.resultFileUniqueId!))).toHaveLength(0)
      expect(staging.objects.size).toBe(0)
      expect(multipart.sessions.size).toBe(0)
      expect(multipart.objects.size).toBe(0)
    } finally { release() }
  })

  test("keeps 5 MiB provider geometry with only a short final tail", () => {
    expect(storagePartGeometry(1)).toEqual([{ partNumber: 1, firstFrameIndex: 0, frameCount: 1 }])
    expect(storagePartGeometry(10)).toEqual([{ partNumber: 1, firstFrameIndex: 0, frameCount: 10 }])
    expect(storagePartGeometry(11)).toEqual([
      { partNumber: 1, firstFrameIndex: 0, frameCount: 10 },
      { partNumber: 2, firstFrameIndex: 10, frameCount: 1 },
    ])
    const large = storagePartGeometry(391)
    expect(large).toHaveLength(40)
    expect(large.slice(0, -1).every(({ frameCount }) => frameCount === 10)).toBe(true)
    expect(large.at(-1)?.frameCount).toBe(1)
    expect(() => storagePartGeometry(0)).toThrow(RangeError)
  })

  test("coalesces repeated wakes while opportunistically compacting one upload", async () => {
    const user = await testUtils.createUser("native-upload-worker-coalesce@example.com")
    const account = await testUtils.createSessionForUser(user.id)
    const requestContext = context(user.id, account.session.id)
    const repository = new InlineUploadRepository()
    const staging = new MemoryPartStore()
    const multipart = new MemoryMultipartStore()
    multipart.uploadDelayMs = 500
    const body = new Uint8Array(INLINE_TRANSFER_PART_SIZE * 20).fill(19)
    const finalizer = makeFinalizer(body)
    const worker = createWorker(repository, staging, multipart, finalizer, {
      concurrency: 4,
      pollIntervalMs: 5_000,
    })
    const operations = new NativeUploadOperations(
      repository,
      staging,
      finalizer,
      (uploadDbId, groupNumber) => worker.wake(uploadDbId, groupNumber),
    )
    worker.start()
    const created = await saveBody(operations, requestContext, body, 79)
    const upload = await repository.get(created.uploadId, {
      userId: user.id,
      accountSessionId: account.session.id,
    })
    if (!upload) throw new Error("Expected an upload row")
    await waitFor(async () =>
      (await repository.getStorageWork(upload.id))?.storageParts.length === 2)
    await worker.stop()

    expect(multipart.uploadPartCounts).toEqual(new Map([[1, 1], [2, 1]]))
  })

  test("serializes opportunistic provider writes across worker processes and finish", async () => {
    const user = await testUtils.createUser("native-upload-worker-cross-process-compaction@example.com")
    const account = await testUtils.createSessionForUser(user.id)
    const requestContext = context(user.id, account.session.id)
    const owner = { userId: user.id, accountSessionId: account.session.id }
    const repository = new InlineUploadRepository()
    const staging = new MemoryPartStore()
    const multipart = new MemoryMultipartStore()
    multipart.uploadDelayMs = 250
    const body = new Uint8Array(INLINE_TRANSFER_PART_SIZE * 20).fill(23)
    const finalizer = makeFinalizer(body)
    const operations = new NativeUploadOperations(repository, staging, finalizer)
    const created = await saveBody(operations, requestContext, body, 82)
    const upload = await repository.get(created.uploadId, owner)
    if (!upload) throw new Error("Expected an upload row")

    const first = createWorker(repository, staging, multipart, finalizer, {
      concurrency: 2,
      pollIntervalMs: 20,
    })
    const second = createWorker(repository, staging, multipart, finalizer, {
      concurrency: 2,
      pollIntervalMs: 20,
    })
    first.start()
    second.start()
    first.wake(upload.id)
    second.wake(upload.id)
    await waitFor(() => multipart.uploadPartCounts.size > 0)
    await operations.finish({ uploadId: created.uploadId }, requestContext)
    await waitFor(async () => (await repository.get(created.uploadId, owner))?.status === "complete")
    await Promise.all([first.stop(), second.stop()])

    expect(multipart.uploadPartCounts).toEqual(new Map([[1, 1], [2, 1]]))
    expect(multipart.completeCount).toBe(1)
  })

  test("does not start a new worker generation while the prior stop is draining", async () => {
    const worker = createWorker(
      new InlineUploadRepository(),
      new MemoryPartStore(),
      new MemoryMultipartStore(),
      makeFinalizer(new Uint8Array()),
      { pollIntervalMs: 5_000 },
    )
    worker.start()
    const stopping = worker.stop()
    expect(() => worker.start()).toThrow("Native upload worker is still draining")
    await Promise.all([stopping, worker.stop()])

    worker.start()
    await worker.stop()
  })

  test("bounds shutdown when expiry discovery is stalled and blocks a new generation", async () => {
    const repository = new HangingCleanupRepository()
    const worker = createWorker(
      repository,
      new MemoryPartStore(),
      new MemoryMultipartStore(),
      makeFinalizer(new Uint8Array()),
      { pollIntervalMs: 5_000, shutdownDrainTimeoutMs: 10 },
    )
    worker.start()
    await waitFor(() => repository.listExpiredCalls === 1)

    const startedAt = performance.now()
    await worker.stop()

    // The discovery never settles: an unbounded stop would never return. The bound tells that
    // apart from a slow host; it is not a latency budget.
    expect(performance.now() - startedAt).toBeLessThan(5_000)
    expect(() => worker.start()).toThrow("Native upload worker is still draining")
  })

  test("recovers a lost Complete response in a fresh worker without reuploading", async () => {
    const user = await testUtils.createUser("native-upload-worker-restart@example.com")
    const account = await testUtils.createSessionForUser(user.id)
    const requestContext = context(user.id, account.session.id)
    const repository = new InlineUploadRepository()
    const staging = new MemoryPartStore()
    const multipart = new MemoryMultipartStore()
    multipart.loseCompleteResponseOnce = true
    const body = new Uint8Array(INLINE_TRANSFER_PART_SIZE * 53)
    for (let index = 0; index < body.length; index += INLINE_TRANSFER_PART_SIZE) {
      body.fill((index / INLINE_TRANSFER_PART_SIZE) % 251, index, index + INLINE_TRANSFER_PART_SIZE)
    }
    const finalizer = makeFinalizer(body)
    const operations = new NativeUploadOperations(repository, staging, finalizer)
    const created = await saveBody(operations, requestContext, body, 71)
    // With no worker here, finish only records the intent: it reads no staged part.
    const readsBeforeFinish = staging.reads
    expect((await operations.finish({ uploadId: created.uploadId }, requestContext)).state.oneofKind)
      .toBe("processing")
    expect(staging.reads).toBe(readsBeforeFinish)

    const firstWorker = createWorker(repository, staging, multipart, finalizer, {
      concurrency: 2, pollIntervalMs: 5_000, random: () => 1,
    })
    firstWorker.start()
    await waitFor(async () => {
      const row = await repository.get(created.uploadId, {
        userId: user.id, accountSessionId: account.session.id,
      })
      return multipart.objects.size === 1 && row?.status === "processing" && row.attempts === 1
    })
    await firstWorker.stop()

    const secondWorker = createWorker(repository, staging, multipart, finalizer, {
      concurrency: 2, pollIntervalMs: 20, random: () => 0,
    })
    secondWorker.start()
    await waitFor(async () => (await repository.get(created.uploadId, {
      userId: user.id, accountSessionId: account.session.id,
    }))?.status === "complete")
    await secondWorker.stop()

    expect(multipart.createCount).toBe(1)
    expect(multipart.completeCount).toBe(1)
    expect(multipart.uploadedByteCounts).toEqual([
      ...Array.from({ length: 5 }, () => 5 * 1_024 * 1_024),
      3 * INLINE_TRANSFER_PART_SIZE,
    ])
    await waitFor(() => staging.objects.size === 0)
  })

  test("rebuilds an expired provider session and admits only one competing worker", async () => {
    const user = await testUtils.createUser("native-upload-worker-lease@example.com")
    const account = await testUtils.createSessionForUser(user.id)
    const requestContext = context(user.id, account.session.id)
    const repository = new InlineUploadRepository()
    const staging = new MemoryPartStore()
    const multipart = new MemoryMultipartStore()
    multipart.expireFirstPartSessionOnce = true
    const body = new Uint8Array(INLINE_TRANSFER_PART_SIZE + 17).fill(42)
    let publications = 0
    const finalizer = makeFinalizer(body, () => { publications += 1 })
    const operations = new NativeUploadOperations(repository, staging, finalizer)
    const created = await saveBody(operations, requestContext, body, 72)
    await operations.finish({ uploadId: created.uploadId }, requestContext)

    const first = createWorker(repository, staging, multipart, finalizer, {
      concurrency: 1, pollIntervalMs: 20,
    })
    const second = createWorker(repository, staging, multipart, finalizer, {
      concurrency: 1, pollIntervalMs: 20,
    })
    first.start()
    second.start()
    await waitFor(async () => (await repository.get(created.uploadId, {
      userId: user.id, accountSessionId: account.session.id,
    }))?.status === "complete")
    await Promise.all([first.stop(), second.stop()])

    expect(multipart.createCount).toBe(2)
    expect(multipart.completeCount).toBe(1)
    expect(publications).toBe(1)
  })

  test("rebuilds a provider session rejected at Complete without leaking the stale session", async () => {
    const user = await testUtils.createUser("native-upload-worker-invalid-part@example.com")
    const account = await testUtils.createSessionForUser(user.id)
    const requestContext = context(user.id, account.session.id)
    const owner = { userId: user.id, accountSessionId: account.session.id }
    const repository = new InlineUploadRepository()
    const staging = new MemoryPartStore()
    const multipart = new MemoryMultipartStore()
    multipart.invalidateCompleteOnce = true
    const body = new Uint8Array(INLINE_TRANSFER_PART_SIZE + 7).fill(44)
    const finalizer = makeFinalizer(body)
    const operations = new NativeUploadOperations(repository, staging, finalizer)
    const created = await saveBody(operations, requestContext, body, 76)
    await operations.finish({ uploadId: created.uploadId }, requestContext)

    const worker = createWorker(repository, staging, multipart, finalizer, {
      concurrency: 1, pollIntervalMs: 20,
    })
    worker.start()
    await waitFor(async () => (await repository.get(created.uploadId, owner))?.status === "complete")
    await worker.stop()

    expect(multipart.createCount).toBe(2)
    expect(multipart.completeCount).toBe(1)
    expect(multipart.sessions.size).toBe(0)
  })

  test("reconciles a lost storage-session commit response without creating an orphan", async () => {
    const user = await testUtils.createUser("native-upload-worker-install-reconcile@example.com")
    const account = await testUtils.createSessionForUser(user.id)
    const requestContext = context(user.id, account.session.id)
    const owner = { userId: user.id, accountSessionId: account.session.id }
    const repository = new LostInstallResponseRepository()
    const staging = new MemoryPartStore()
    const multipart = new MemoryMultipartStore()
    const body = new Uint8Array([8, 6, 7, 5, 3, 0, 9])
    const finalizer = makeFinalizer(body)
    const operations = new NativeUploadOperations(repository, staging, finalizer)
    const created = await saveBody(operations, requestContext, body, 77)
    await operations.finish({ uploadId: created.uploadId }, requestContext)

    const worker = createWorker(repository, staging, multipart, finalizer, {
      concurrency: 1, pollIntervalMs: 20,
    })
    worker.start()
    await waitFor(async () => (await repository.get(created.uploadId, owner))?.status === "complete")
    await worker.stop()

    expect(multipart.createCount).toBe(1)
    expect(multipart.completeCount).toBe(1)
    expect(multipart.sessions.size).toBe(0)
  })

  test("graceful stop releases an active processing lease for the next process", async () => {
    const user = await testUtils.createUser("native-upload-worker-shutdown@example.com")
    const account = await testUtils.createSessionForUser(user.id)
    const requestContext = context(user.id, account.session.id)
    const owner = { userId: user.id, accountSessionId: account.session.id }
    const repository = new InlineUploadRepository()
    const staging = new MemoryPartStore()
    const multipart = new MemoryMultipartStore()
    const body = new Uint8Array([91])
    let enteredResolve!: () => void
    const entered = new Promise<void>((resolve) => { enteredResolve = resolve })
    const block = async ({ signal }: { signal?: AbortSignal }) => {
      enteredResolve()
      return new Promise<never>((_, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true })
      })
    }
    const blockedFinalizer: MediaUploadFinalizer = {
      ...makeFinalizer(body),
      prepareStoredPublication: block,
      prepareBufferedPublication: block,
    }
    const operations = new NativeUploadOperations(repository, staging, blockedFinalizer)
    const created = await saveBody(operations, requestContext, body, 73)
    await operations.finish({ uploadId: created.uploadId }, requestContext)

    const first = createWorker(repository, staging, multipart, blockedFinalizer, {
      concurrency: 1, pollIntervalMs: 20,
    })
    first.start()
    await entered
    await first.stop()
    const released = await repository.get(created.uploadId, owner)
    expect(released?.status).toBe("processing")
    expect(released?.lockToken).toBeNull()
    expect(released?.lockedAt).toBeNull()

    const second = createWorker(repository, staging, multipart, makeFinalizer(body), {
      concurrency: 1, pollIntervalMs: 20,
    })
    second.start()
    await waitFor(async () => (await repository.get(created.uploadId, owner))?.status === "complete")
    await second.stop()
    expect(multipart.completeCount).toBe(1)
  })

  test("bounds a stalled lease renewal instead of pinning worker shutdown", async () => {
    const user = await testUtils.createUser("native-upload-worker-renew-timeout@example.com")
    const account = await testUtils.createSessionForUser(user.id)
    const requestContext = context(user.id, account.session.id)
    const owner = { userId: user.id, accountSessionId: account.session.id }
    const repository = new HangingRenewRepository()
    const staging = new MemoryPartStore()
    const multipart = new MemoryMultipartStore()
    const body = new Uint8Array([6, 2, 6])
    const finalizer = makeFinalizer(body)
    const operations = new NativeUploadOperations(repository, staging, finalizer)
    const created = await saveBody(operations, requestContext, body, 80)
    await operations.finish({ uploadId: created.uploadId }, requestContext)

    const worker = createWorker(repository, staging, multipart, finalizer, {
      concurrency: 1,
      leaseRenewTimeoutMs: 10,
      // Every ownership check goes to the database.
      freshLeaseMs: 0,
      pollIntervalMs: 20,
      // A stop pinned by the renewal would last this long; the lease timeout must end it first.
      shutdownDrainTimeoutMs: 60_000,
    })
    worker.start()
    await waitFor(() => repository.renewCalls > 0)
    const stopStartedAt = performance.now()
    await worker.stop()

    expect(performance.now() - stopStartedAt).toBeLessThan(10_000)
    expect(repository.renewSignal?.aborted).toBe(true)
    expect((await repository.get(created.uploadId, owner))?.status).toBe("processing")
  })

  test("finalizes pre-migration null-format rows through the retained assembler", async () => {
    const user = await testUtils.createUser("native-upload-worker-legacy@example.com")
    const account = await testUtils.createSessionForUser(user.id)
    const requestContext = context(user.id, account.session.id)
    const owner = { userId: user.id, accountSessionId: account.session.id }
    const repository = new InlineUploadRepository()
    const staging = new MemoryPartStore()
    const multipart = new MemoryMultipartStore()
    const body = new Uint8Array([4, 3, 2, 1])
    const baseFinalizer = makeFinalizer(body)
    const legacyFinalizer: MediaUploadFinalizer = {
      ...baseFinalizer,
      async preparePublication({ upload, parts, assertOwnership }) {
        expect(parts).toHaveLength(1)
        expect(staging.objects.get(parts[0]!.objectKey)).toEqual(Uint8Array.from(body))
        await assertOwnership()
        return publicationFor(upload)
      },
    }
    const operations = new NativeUploadOperations(repository, staging, legacyFinalizer)
    const created = await saveBody(operations, requestContext, body, 74)
    await db.update(inlineUploads).set({ storageFormat: null })
      .where(eq(inlineUploads.uploadId, Buffer.from(created.uploadId)))
    await operations.finish({ uploadId: created.uploadId }, requestContext)

    const worker = createWorker(repository, staging, multipart, legacyFinalizer, {
      concurrency: 1, pollIntervalMs: 20,
    })
    worker.start()
    await waitFor(async () => (await repository.get(created.uploadId, owner))?.status === "complete")
    await worker.stop()
    expect(multipart.createCount).toBe(0)
  })

  test("fails permanent media validation once and removes durable staging", async () => {
    const user = await testUtils.createUser("native-upload-worker-invalid-media@example.com")
    const account = await testUtils.createSessionForUser(user.id)
    const requestContext = context(user.id, account.session.id)
    const owner = { userId: user.id, accountSessionId: account.session.id }
    const repository = new InlineUploadRepository()
    const staging = new MemoryPartStore()
    const multipart = new MemoryMultipartStore()
    const body = new Uint8Array([7, 7, 7])
    const reject = async (): Promise<never> => { throw new InlineError(ApiError.PHOTO_INVALID_TYPE) }
    const invalidFinalizer: MediaUploadFinalizer = {
      ...makeFinalizer(body),
      prepareStoredPublication: reject,
      prepareBufferedPublication: reject,
    }
    const operations = new NativeUploadOperations(repository, staging, invalidFinalizer)
    const created = await saveBody(operations, requestContext, body, 75)
    await operations.finish({ uploadId: created.uploadId }, requestContext)

    const worker = createWorker(repository, staging, multipart, invalidFinalizer, {
      concurrency: 1, pollIntervalMs: 20,
    })
    worker.start()
    await waitFor(async () => (await repository.get(created.uploadId, owner))?.status === "failed")
    await worker.stop()

    const failed = await repository.get(created.uploadId, owner)
    expect(failed?.failureCode).toBe("invalid_media")
    expect(failed?.attempts).toBe(0)
    expect(staging.objects.size).toBe(0)
    expect(multipart.objects.size).toBe(0)
  })

  test("aborts the current provider session after terminal staging corruption", async () => {
    const user = await testUtils.createUser("native-upload-worker-terminal-session-cleanup@example.com")
    const account = await testUtils.createSessionForUser(user.id)
    const requestContext = context(user.id, account.session.id)
    const owner = { userId: user.id, accountSessionId: account.session.id }
    const repository = new InlineUploadRepository()
    const staging = new MemoryPartStore()
    const multipart = new MemoryMultipartStore()
    const body = new Uint8Array([4, 2, 4, 2])
    const finalizer = makeFinalizer(body)
    const operations = new NativeUploadOperations(repository, staging, finalizer)
    const created = await saveBody(operations, requestContext, body, 81)
    for (const [key, value] of staging.objects) {
      staging.objects.set(key, new Uint8Array(value.byteLength).fill(99))
    }
    await operations.finish({ uploadId: created.uploadId }, requestContext)

    const worker = createWorker(repository, staging, multipart, finalizer, {
      concurrency: 1,
      pollIntervalMs: 20,
    })
    worker.start()
    await waitFor(async () => (await repository.get(created.uploadId, owner))?.status === "failed")
    await worker.stop()

    expect((await repository.get(created.uploadId, owner))?.failureCode).toBe("integrity")
    expect(multipart.createCount).toBe(1)
    expect(multipart.sessions.size).toBe(0)
    expect(staging.objects.size).toBe(0)
  })

  test("reclaims expired uploads without waiting for another client RPC", async () => {
    const user = await testUtils.createUser("native-upload-worker-expiry-reaper@example.com")
    const account = await testUtils.createSessionForUser(user.id)
    const requestContext = context(user.id, account.session.id)
    const owner = { userId: user.id, accountSessionId: account.session.id }
    const repository = new InlineUploadRepository()
    const staging = new MemoryPartStore()
    const multipart = new MemoryMultipartStore()
    const body = new Uint8Array([1, 4, 1, 4])
    const finalizer = makeFinalizer(body)
    const operations = new NativeUploadOperations(repository, staging, finalizer)
    const created = await saveBody(operations, requestContext, body, 78)
    await db.update(inlineUploads).set({
      expiresAt: new Date(0),
      hardExpiresAt: new Date(0),
    }).where(eq(inlineUploads.uploadId, Buffer.from(created.uploadId)))

    const worker = createWorker(repository, staging, multipart, finalizer, {
      concurrency: 1,
      expiryCleanupIntervalMs: 20,
      pollIntervalMs: 20,
    })
    worker.start()
    await waitFor(async () => await repository.get(created.uploadId, owner) === undefined)
    await worker.stop()

    expect(staging.objects.size).toBe(0)
  })

  const pipeline = (options: {
    staging?: MemoryPartStore
    buffer?: UploadGroupBuffer
    finalizerFor: (body: Uint8Array) => MediaUploadFinalizer
    body: Uint8Array
    inline?: boolean
    early?: boolean
    multipart?: MemoryMultipartStore
    repository?: InlineUploadRepository
    /**
     * False keeps the worker's poll from claiming queued uploads, so only the request's own
     * inline finish can. With a fast poll it otherwise wins that claim at random on a busy host.
     */
    pollClaims?: boolean
  }) => {
    const repository = options.repository ?? new InlineUploadRepository()
    if (options.pollClaims === false) {
      const claimProcessing = repository.claimProcessing.bind(repository)
      repository.claimProcessing = async (uploadDbId?: number) =>
        uploadDbId === undefined ? undefined : await claimProcessing(uploadDbId)
    }
    const staging = options.staging ?? new BatchingPartStore()
    const multipart = options.multipart ?? new MemoryMultipartStore()
    const buffer = options.buffer ?? new UploadGroupBuffer()
    const finalizer = options.finalizerFor(options.body)
    const worker = createWorker(repository, staging, multipart, finalizer, {
      concurrency: 4, pollIntervalMs: 20, groupBuffer: buffer,
    })
    const operations = new NativeUploadOperations(repository, staging, finalizer,
      (uploadDbId, groupNumber) => worker.wake(uploadDbId, groupNumber), undefined, undefined, {
        groupBuffer: buffer,
        finishInline: options.inline === false
          ? undefined
          : (upload, signal, stored) => worker.processNow(upload, signal, stored),
        storeEarly: options.early === false ? undefined : (upload, bytes, signal) => worker.storeEarly(upload, bytes, signal),
      })
    return { repository, staging, multipart, buffer, worker, operations, finalizer }
  }

  const storageOps = (staging: MemoryPartStore, multipart: MemoryMultipartStore, partCount: number) => {
    const batch = staging instanceof BatchingPartStore ? staging.batchRemoves : 0
    const groupPuts = [...multipart.uploadPartCounts.values()].reduce((total, count) => total + count, 0)
    return {
      stagingPuts: partCount,
      stagingGets: staging.reads,
      stagingDeletes: staging.removes + batch,
      multipartPuts: groupPuts,
      finalGets: multipart.streams,
      perGroup: (staging.reads + staging.removes + batch + groupPuts + multipart.streams) /
        Math.ceil(partCount / 10),
    }
  }

  test("finishes a small document inline without staging or final-object reads", async () => {
    const user = await testUtils.createUser("native-upload-inline-finish@example.com")
    const account = await testUtils.createSessionForUser(user.id)
    const requestContext = context(user.id, account.session.id)
    const owner = { userId: user.id, accountSessionId: account.session.id }
    const body = new Uint8Array(INLINE_TRANSFER_PART_SIZE * 2 + 1234).fill(5)
    const paths: string[] = []
    const { staging, multipart, worker, operations, repository } = pipeline({
      body,
      finalizerFor: (expected) => {
        const base = makeFinalizer(expected)
        return {
          ...base,
          prepareStoredPublication: async (input) => { paths.push("stored"); return base.prepareStoredPublication(input) },
          prepareBufferedPublication: async (input) => { paths.push("buffered"); return base.prepareBufferedPublication(input) },
        }
      },
    })
    worker.start()
    const created = await saveBody(operations, requestContext, body, 120)
    const finished = await operations.finish({ uploadId: created.uploadId }, requestContext)
    // finish answers "processing" when the worker's poll claimed the upload first (likely on a slow
    // machine); it completes the same way either way.
    expect(["complete", "processing"]).toContain(finished.state.oneofKind!)
    await waitFor(async () => (await repository.get(created.uploadId, owner))?.status === "complete")
    expect(paths).toEqual(["buffered"])
    expect(staging.reads).toBe(0)
    expect(multipart.streams).toBe(0)
    await waitFor(() => staging.objects.size === 0)
    const ops = storageOps(staging, multipart, created.partCount)
    console.log("UPLOAD_STORAGE_OPS inline 3-part", JSON.stringify(ops))
    expect(ops.perGroup).toBeLessThanOrEqual(2)
  })

  test("writes a single-group upload with one PUT instead of a multipart session", async () => {
    const user = await testUtils.createUser("native-upload-single-put@example.com")
    const account = await testUtils.createSessionForUser(user.id)
    const requestContext = context(user.id, account.session.id)
    const body = new Uint8Array(INLINE_TRANSFER_PART_SIZE * 2 + 99)
    for (let index = 0; index < body.length; index += 1) body[index] = index % 253
    const multipart = new PuttingMultipartStore()
    const owner = { userId: user.id, accountSessionId: account.session.id }
    const { worker, operations, repository } = pipeline({ body, multipart, finalizerFor: makeFinalizer })
    worker.start()
    const created = await saveBody(operations, requestContext, body, 140)
    const finished = await operations.finish({ uploadId: created.uploadId }, requestContext)
    // finish answers "processing" when the worker's poll claimed the upload first (likely on a slow
    // machine); it completes the same way either way.
    expect(["complete", "processing"]).toContain(finished.state.oneofKind!)
    await waitFor(async () => (await repository.get(created.uploadId, owner))?.status === "complete")
    expect(multipart.putCount).toBe(1)
    expect(multipart.createCount).toBe(0)
    expect(multipart.completeCount).toBe(0)
    const [stored] = [...multipart.objects.values()]
    expect(Buffer.from(stored!.bytes).equals(Buffer.from(body))).toBe(true)
  })

  test("fails a single-group upload whose bytes do not match the declared digest, storing nothing", async () => {
    const user = await testUtils.createUser("native-upload-single-put-digest@example.com")
    const account = await testUtils.createSessionForUser(user.id)
    const requestContext = context(user.id, account.session.id)
    const owner = { userId: user.id, accountSessionId: account.session.id }
    const body = new Uint8Array(INLINE_TRANSFER_PART_SIZE + 7).fill(3)
    const multipart = new PuttingMultipartStore()
    const { worker, operations, repository } = pipeline({ body, multipart, finalizerFor: makeFinalizer })
    worker.start()
    const created = await operations.create({
      clientUploadId: new Uint8Array(16).fill(142),
      fileName: "mismatch.bin",
      mimeType: "application/octet-stream",
      byteCount: BigInt(body.byteLength),
      // The declared digest is for different bytes.
      sha256: createHash("sha256").update(new Uint8Array(body.byteLength).fill(4)).digest(),
      kind: UploadKind.DOCUMENT,
      metadata: { oneofKind: undefined },
    }, requestContext)
    for (let partIndex = 0; partIndex < created.partCount; partIndex += 1) {
      const offset = partIndex * created.partSize
      await operations.savePart({
        uploadId: created.uploadId,
        partIndex,
        data: body.subarray(offset, Math.min(offset + created.partSize, body.byteLength)),
      }, requestContext)
    }
    await operations.finish({ uploadId: created.uploadId }, requestContext)
    await waitFor(async () => (await repository.get(created.uploadId, owner))?.status === "failed")
    expect((await repository.get(created.uploadId, owner))?.failureCode).toBe("integrity")
    expect(multipart.putCount).toBe(0)
    expect(multipart.objects.size).toBe(0)
  })

  test("finishes a single-part upload sent inline with create in one call", async () => {
    const user = await testUtils.createUser("native-upload-inline-create@example.com")
    const account = await testUtils.createSessionForUser(user.id)
    const requestContext = context(user.id, account.session.id)
    const body = new Uint8Array(40_000).fill(8)
    const multipart = new PuttingMultipartStore()
    const { worker, operations } = pipeline({ body, multipart, finalizerFor: makeFinalizer, pollClaims: false })
    worker.start()
    const input = {
      clientUploadId: new Uint8Array(16).fill(150),
      fileName: "inline.bin",
      mimeType: "application/octet-stream",
      byteCount: BigInt(body.byteLength),
      sha256: createHash("sha256").update(body).digest(),
      kind: UploadKind.DOCUMENT,
      metadata: { oneofKind: undefined } as const,
      inlineData: body,
    }
    const created = await operations.create(input, requestContext)
    expect(created.complete?.fileUniqueId).toBeString()
    expect(created.acceptedParts).toEqual([0])
    expect(multipart.putCount).toBe(1)

    // A retried create (lost reply) returns the same result without storing again.
    const retried = await operations.create(input, requestContext)
    expect(retried.complete?.fileUniqueId).toBe(created.complete!.fileUniqueId)
    expect(multipart.putCount).toBe(1)

    // Inline bytes that are not the whole file are rejected before any upload row is created.
    const rows = (await db.select().from(inlineUploads)).length
    await expect(operations.create({ ...input, clientUploadId: new Uint8Array(16).fill(151), inlineData: body.subarray(1) },
      requestContext)).rejects.toMatchObject({ code: RpcError_Code.BAD_REQUEST })
    expect((await db.select().from(inlineUploads)).length).toBe(rows)
  })

  test("writes a file sent with create to its final key alongside staging, once", async () => {
    const user = await testUtils.createUser("native-upload-inline-early-store@example.com")
    const account = await testUtils.createSessionForUser(user.id)
    const requestContext = context(user.id, account.session.id)
    const body = new Uint8Array(30_000).fill(9)
    const staging = new GatedPartStore()
    const multipart = new GatedPuttingMultipartStore()
    const repository = new CountingRenewRepository()
    const { worker, operations } = pipeline({ body, staging, multipart, repository, finalizerFor: makeFinalizer, pollClaims: false })
    worker.start()
    const creating = operations.create({
      clientUploadId: new Uint8Array(16).fill(152),
      fileName: "early.bin",
      mimeType: "application/octet-stream",
      byteCount: BigInt(body.byteLength),
      sha256: createHash("sha256").update(body).digest(),
      kind: UploadKind.DOCUMENT,
      metadata: { oneofKind: undefined },
      inlineData: body,
    }, requestContext)
    // The final object is written while the staging write is still running.
    await waitFor(() => multipart.putCount === 1 && staging.writes === 1)
    expect(staging.objects.size).toBe(0)
    staging.release()
    const created = await creating
    expect(created.complete?.fileUniqueId).toBeString()
    // The worker did not write it again, and a fresh claim needed no lease renewal.
    expect(multipart.attempts).toBe(1)
    const [stored] = [...multipart.objects.values()]
    expect(Buffer.from(stored!.bytes).equals(Buffer.from(body))).toBe(true)
    expect(repository.renewCalls).toBe(0)
  })

  test("writes the final object in the worker when the early write failed", async () => {
    const user = await testUtils.createUser("native-upload-inline-early-store-failed@example.com")
    const account = await testUtils.createSessionForUser(user.id)
    const requestContext = context(user.id, account.session.id)
    const body = new Uint8Array(20_000).fill(6)
    const multipart = new GatedPuttingMultipartStore(1)
    const { worker, operations } = pipeline({ body, multipart, finalizerFor: makeFinalizer, pollClaims: false })
    worker.start()
    const created = await operations.create({
      clientUploadId: new Uint8Array(16).fill(153),
      fileName: "early-failed.bin",
      mimeType: "application/octet-stream",
      byteCount: BigInt(body.byteLength),
      sha256: createHash("sha256").update(body).digest(),
      kind: UploadKind.DOCUMENT,
      metadata: { oneofKind: undefined },
      inlineData: body,
    }, requestContext)
    expect(created.complete?.fileUniqueId).toBeString()
    expect(multipart.attempts).toBe(2)
    expect(multipart.putCount).toBe(1)
    const [stored] = [...multipart.objects.values()]
    expect(Buffer.from(stored!.bytes).equals(Buffer.from(body))).toBe(true)
  })

  test("a claim that fails before its write waits for the early write, so cleanup removes it", async () => {
    const user = await testUtils.createUser("native-upload-inline-early-store-thumbnail@example.com")
    const account = await testUtils.createSessionForUser(user.id)
    const requestContext = context(user.id, account.session.id)
    const owner = { userId: user.id, accountSessionId: account.session.id }
    const body = new Uint8Array(12_000).fill(3)
    const multipart = new GatedPuttingMultipartStore(0, true)
    const repository = new ThumbnailLookupRepository()
    const { worker, operations } = pipeline({ body, multipart, repository, finalizerFor: makeFinalizer, pollClaims: false })
    worker.start()
    const creating = operations.create({
      clientUploadId: new Uint8Array(16).fill(155),
      fileName: "early-thumbnail.bin",
      mimeType: "application/octet-stream",
      byteCount: BigInt(body.byteLength),
      sha256: createHash("sha256").update(body).digest(),
      kind: UploadKind.DOCUMENT,
      // No completed photo has this id, so the claim fails as invalid media before its write.
      thumbnailFileUniqueId: "missing-thumbnail",
      metadata: { oneofKind: undefined },
      inlineData: body,
    }, requestContext)
    await waitFor(() => repository.thumbnailLookups > 0 && multipart.attempts === 1)
    await new Promise((resolve) => setTimeout(resolve, 50))
    multipart.release()
    const created = await creating
    expect(created.complete).toBeUndefined()
    await waitFor(async () => (await repository.get(created.uploadId, owner))?.status === "failed")
    expect((await repository.get(created.uploadId, owner))?.failureCode).toBe("invalid_media")
    expect(multipart.putCount).toBe(1)
    expect(multipart.objects.size).toBe(0)
  })

  test("create does not wait for an early write once staging has failed", async () => {
    const user = await testUtils.createUser("native-upload-inline-early-store-stop@example.com")
    const account = await testUtils.createSessionForUser(user.id)
    const requestContext = context(user.id, account.session.id)
    const body = new Uint8Array(8_000).fill(7)
    const multipart = new GatedPuttingMultipartStore(0, true)
    const { worker, operations } = pipeline({
      body, multipart, staging: new FailingPartStore(), finalizerFor: makeFinalizer,
    })
    worker.start()
    const startedAt = performance.now()
    const created = await operations.create({
      clientUploadId: new Uint8Array(16).fill(156),
      fileName: "early-stop.bin",
      mimeType: "application/octet-stream",
      byteCount: BigInt(body.byteLength),
      sha256: createHash("sha256").update(body).digest(),
      kind: UploadKind.DOCUMENT,
      metadata: { oneofKind: undefined },
      inlineData: body,
    }, requestContext)
    expect(performance.now() - startedAt).toBeLessThan(5_000)
    expect(created.complete).toBeUndefined()
    expect(created.acceptedParts).toEqual([])
    expect(multipart.attempts).toBe(1)
    expect(multipart.putCount).toBe(0)
    multipart.release()
  })

  test("never writes early a file that does not match its declared digest", async () => {
    const user = await testUtils.createUser("native-upload-inline-early-store-digest@example.com")
    const account = await testUtils.createSessionForUser(user.id)
    const requestContext = context(user.id, account.session.id)
    const owner = { userId: user.id, accountSessionId: account.session.id }
    const body = new Uint8Array(10_000).fill(2)
    const multipart = new GatedPuttingMultipartStore()
    const { worker, operations, repository } = pipeline({ body, multipart, finalizerFor: makeFinalizer })
    worker.start()
    const created = await operations.create({
      clientUploadId: new Uint8Array(16).fill(154),
      fileName: "early-digest.bin",
      mimeType: "application/octet-stream",
      byteCount: BigInt(body.byteLength),
      sha256: createHash("sha256").update(new Uint8Array(body.byteLength).fill(1)).digest(),
      kind: UploadKind.DOCUMENT,
      metadata: { oneofKind: undefined },
      inlineData: body,
    }, requestContext)
    expect(created.complete).toBeUndefined()
    await waitFor(async () => (await repository.get(created.uploadId, owner))?.status === "failed")
    expect(multipart.attempts).toBe(0)
    expect(multipart.objects.size).toBe(0)
  })

  test("stores a ten-part upload with one PUT even after a group wake", async () => {
    let released = 0
    class Repository extends InlineUploadRepository {
      override async releaseProcessingClaim(input: Parameters<InlineUploadRepository["releaseProcessingClaim"]>[0]) {
        const result = await super.releaseProcessingClaim(input)
        released += 1
        return result
      }
    }
    const user = await testUtils.createUser("native-upload-ten-part-put@example.com")
    const account = await testUtils.createSessionForUser(user.id)
    const requestContext = context(user.id, account.session.id)
    const owner = { userId: user.id, accountSessionId: account.session.id }
    // Ten parts, one byte short of 5 MiB: exactly one storage group.
    const body = new Uint8Array(INLINE_TRANSFER_PART_SIZE * 10 - 1)
    for (let index = 0; index < body.length; index += 997) body[index] = index % 251
    const multipart = new PuttingMultipartStore()
    const { worker, operations, repository } = pipeline({
      body, multipart, finalizerFor: makeFinalizer, repository: new Repository(),
    })
    worker.start()
    const created = await saveBody(operations, requestContext, body, 143)
    expect(created.partCount).toBe(10)
    // A group wake from any source (an older process, a resumed queue) must not open a session.
    worker.wake((await repository.get(created.uploadId, owner))!.id, 1)
    await waitFor(() => released >= 1)
    expect(multipart.createCount).toBe(0)
    const finished = await operations.finish({ uploadId: created.uploadId }, requestContext)
    // finish answers "processing" when the worker's poll claimed the upload first (likely on a slow
    // machine); it completes the same way either way.
    expect(["complete", "processing"]).toContain(finished.state.oneofKind!)
    await waitFor(async () => (await repository.get(created.uploadId, owner))?.status === "complete")
    expect(multipart.putCount).toBe(1)
    expect(multipart.createCount).toBe(0)
    expect(multipart.uploadPartCounts.size).toBe(0)
  })

  test("an inline finish whose request aborted during the claim does not hold the request", async () => {
    const request = new AbortController()
    class Repository extends InlineUploadRepository {
      override async claimProcessing(uploadDbId?: number) {
        // Only the in-request claim takes this upload; the poll never does.
        if (uploadDbId === undefined) return undefined
        const claim = await super.claimProcessing(uploadDbId)
        request.abort()
        return claim
      }
    }
    const user = await testUtils.createUser("native-upload-inline-aborted@example.com")
    const account = await testUtils.createSessionForUser(user.id)
    const requestContext = context(user.id, account.session.id)
    const owner = { userId: user.id, accountSessionId: account.session.id }
    const repository = new Repository()
    const staging = new BatchingPartStore()
    const buffer = new UploadGroupBuffer()
    const body = new Uint8Array([3, 1, 4, 1, 5])
    let release!: () => void
    const blocked = new Promise<void>((resolve) => { release = resolve })
    const base = makeFinalizer(body)
    const finalizer: MediaUploadFinalizer = {
      ...base,
      prepareBufferedPublication: async (input) => { await blocked; return base.prepareBufferedPublication(input) },
    }
    const worker = createWorker(repository, staging, new PuttingMultipartStore(), finalizer, {
      concurrency: 1, pollIntervalMs: 20, groupBuffer: buffer, inlineFinishTimeoutMs: 10_000,
    })
    const operations = new NativeUploadOperations(repository, staging, finalizer, () => {}, undefined, undefined, {
      groupBuffer: buffer,
    })
    worker.start()
    try {
      const created = await saveBody(operations, requestContext, body, 144)
      expect((await operations.finish({ uploadId: created.uploadId }, requestContext)).state.oneofKind).toBe("processing")
      const upload = (await repository.get(created.uploadId, owner))!
      const outcome = await Promise.race([
        worker.processNow({ id: upload.id, partCount: upload.partCount!, kind: upload.kind }, request.signal),
        Bun.sleep(2_000).then(() => "held" as const),
      ])
      // The claimed task continues as ordinary worker work.
      expect(outcome).toBe("running")
      release()
      await waitFor(async () => (await repository.get(created.uploadId, owner))?.status === "complete")
    } finally {
      release()
    }
  })

  test("cancel and expiry remove an unpublished single-PUT object once", async () => {
    class CountingStore extends PuttingMultipartStore {
      removes = 0
      override async remove(key: string): Promise<void> {
        this.removes += 1
        await super.remove(key)
      }
    }
    const user = await testUtils.createUser("native-upload-unpublished-object@example.com")
    const account = await testUtils.createSessionForUser(user.id)
    const requestContext = context(user.id, account.session.id)
    const owner = { userId: user.id, accountSessionId: account.session.id }
    const repository = new InlineUploadRepository()
    const staging = new MemoryPartStore()
    const multipart = new CountingStore()
    // The production wiring: publication cleanup removes through the same object store.
    const finalizer = new UploadMediaFinalizer(staging, (key) => multipart.remove(key))
    const worker = createWorker(repository, staging, multipart, finalizer, {
      concurrency: 1, pollIntervalMs: 20, expiryCleanupIntervalMs: 20,
    })
    const operations = new NativeUploadOperations(repository, staging, finalizer, () => {},
      (upload) => worker.discardStorage(upload))
    // A single-group PUT that a crash left before publication.
    const leaveObject = async (clientByte: number) => {
      const body = new Uint8Array([clientByte, 2, 7])
      const created = await saveBody(operations, requestContext, body, clientByte)
      expect((await operations.finish({ uploadId: created.uploadId }, requestContext)).state.oneofKind).toBe("processing")
      const upload = (await repository.get(created.uploadId, owner))!
      const key = `files/${inlineUploadPublicationPath(upload.resultFileUniqueId!)}`
      multipart.objects.set(key, { bytes: body, etag: "unpublished" })
      return { created, key }
    }

    const canceled = await leaveObject(145)
    expect((await operations.cancel({ uploadId: canceled.created.uploadId }, requestContext)).canceled).toBe(true)
    expect(multipart.objects.has(canceled.key)).toBe(false)
    expect(multipart.removes).toBe(1)

    const expired = await leaveObject(146)
    await db.update(inlineUploads).set({ status: "failed", expiresAt: new Date(0), hardExpiresAt: new Date(0) })
      .where(eq(inlineUploads.uploadId, Buffer.from(expired.created.uploadId)))
    worker.start()
    await waitFor(async () => await repository.get(expired.created.uploadId, owner) === undefined)
    await worker.stop()
    expect(multipart.objects.has(expired.key)).toBe(false)
    expect(multipart.removes).toBe(2)
  })

  test("keeps multipart for uploads larger than one storage group", async () => {
    const user = await testUtils.createUser("native-upload-two-groups@example.com")
    const account = await testUtils.createSessionForUser(user.id)
    const requestContext = context(user.id, account.session.id)
    const owner = { userId: user.id, accountSessionId: account.session.id }
    const body = new Uint8Array(INLINE_TRANSFER_PART_SIZE * 11).fill(9)
    const multipart = new PuttingMultipartStore()
    const { worker, operations, repository } = pipeline({ body, multipart, finalizerFor: makeFinalizer })
    worker.start()
    const created = await saveBody(operations, requestContext, body, 141)
    await operations.finish({ uploadId: created.uploadId }, requestContext)
    await waitFor(async () => (await repository.get(created.uploadId, owner))?.status === "complete")
    expect(multipart.putCount).toBe(0)
    expect(multipart.createCount).toBe(1)
  })

  test("completes a 25-part upload whose buffer was evicted from staging reads and the running digest", async () => {
    const user = await testUtils.createUser("native-upload-evicted-buffer@example.com")
    const account = await testUtils.createSessionForUser(user.id)
    const requestContext = context(user.id, account.session.id)
    const owner = { userId: user.id, accountSessionId: account.session.id }
    const body = new Uint8Array(INLINE_TRANSFER_PART_SIZE * 25)
    for (let index = 0; index < body.length; index += 4096) body[index] = index % 251
    const { staging, multipart, worker, operations, repository } = pipeline({
      body,
      // Too small for any frame: every compaction reads staging.
      buffer: new UploadGroupBuffer(1),
      finalizerFor: makeFinalizer,
    })
    worker.start()
    const created = await saveBody(operations, requestContext, body, 121)
    expect((await operations.finish({ uploadId: created.uploadId }, requestContext)).state.oneofKind).toBe("processing")
    await waitFor(async () => (await repository.get(created.uploadId, owner))?.status === "complete")
    expect(staging.reads).toBe(25)
    // Groups were hashed in order while compacting, so the object is never read back.
    expect(multipart.streams).toBe(0)
    // Range hashes are recorded from the verified manifest for downloads.
    const published = await repository.get(created.uploadId, owner)
    const [stored] = await db.select({ id: files.id }).from(files)
      .where(eq(files.fileUniqueId, published!.resultFileUniqueId!)).limit(1)
    const [hashes] = await db.select().from(filePartHashes).where(eq(filePartHashes.fileId, stored!.id))
    const expectedHashes = Buffer.concat(Array.from({ length: 25 }, (_, index) => createHash("sha256")
      .update(body.subarray(index * INLINE_TRANSFER_PART_SIZE, (index + 1) * INLINE_TRANSFER_PART_SIZE)).digest()))
    expect(Buffer.from(hashes!.hashes).equals(expectedHashes)).toBeTrue()
    console.log("UPLOAD_STORAGE_OPS evicted 25-part", JSON.stringify(storageOps(staging, multipart, created.partCount)))
  })

  test("falls back to reading the stored object when another process compacted a group", async () => {
    const user = await testUtils.createUser("native-upload-two-process-digest@example.com")
    const account = await testUtils.createSessionForUser(user.id)
    const requestContext = context(user.id, account.session.id)
    const owner = { userId: user.id, accountSessionId: account.session.id }
    const body = new Uint8Array(INLINE_TRANSFER_PART_SIZE * 25).fill(3)
    const staging = new BatchingPartStore()
    const first = pipeline({ body, staging, finalizerFor: makeFinalizer, inline: false })
    first.worker.start()
    const created = await saveBody(first.operations, requestContext, body, 122)
    await waitFor(async () => (await first.repository.getStorageWork((await first.repository.get(created.uploadId, owner))!.id))!
      .storageParts.length === 2)
    await first.worker.stop()

    // A second process (fresh buffer and digest state) finishes the upload.
    const paths: string[] = []
    const base = makeFinalizer(body)
    const finalizer: MediaUploadFinalizer = {
      ...base,
      prepareStoredPublication: async (input) => { paths.push("stored"); return base.prepareStoredPublication(input) },
      prepareBufferedPublication: async (input) => { paths.push("buffered"); return base.prepareBufferedPublication(input) },
    }
    const second = createWorker(first.repository, staging, first.multipart, finalizer, { concurrency: 2, pollIntervalMs: 20 })
    const operations = new NativeUploadOperations(first.repository, staging, finalizer,
      (uploadDbId) => second.wake(uploadDbId))
    second.start()
    await operations.finish({ uploadId: created.uploadId }, requestContext)
    await waitFor(async () => (await first.repository.get(created.uploadId, owner))?.status === "complete")
    expect(paths).toEqual(["stored"])
    expect(first.multipart.streams).toBe(1)
  })

  test("fails with integrity when the running digest does not match the declared file digest", async () => {
    const user = await testUtils.createUser("native-upload-digest-mismatch@example.com")
    const account = await testUtils.createSessionForUser(user.id)
    const requestContext = context(user.id, account.session.id)
    const owner = { userId: user.id, accountSessionId: account.session.id }
    const body = new Uint8Array(INLINE_TRANSFER_PART_SIZE + 10).fill(8)
    const { worker, operations, repository, staging } = pipeline({ body, finalizerFor: makeFinalizer })
    worker.start()
    const created = await saveBody(operations, requestContext, body, 123)
    // Each frame matches its manifest digest; only the whole-file digest is wrong.
    await db.update(inlineUploads).set({ sha256: Buffer.alloc(32, 1) })
      .where(eq(inlineUploads.uploadId, Buffer.from(created.uploadId)))
    const finished = await operations.finish({ uploadId: created.uploadId }, requestContext)
    expect(finished.state.oneofKind).toBe("processing")
    await waitFor(async () => (await repository.get(created.uploadId, owner))?.status === "failed")
    expect((await repository.get(created.uploadId, owner))?.failureCode).toBe("integrity")
    expect(staging.objects.size).toBe(0)
    expect((await operations.state({ uploadId: created.uploadId }, requestContext)).failure?.retryable).toBe(false)
  })

  test("rejects finish on a canceled upload", async () => {
    const user = await testUtils.createUser("native-upload-finish-canceled@example.com")
    const account = await testUtils.createSessionForUser(user.id)
    const requestContext = context(user.id, account.session.id)
    const body = new Uint8Array([1, 2, 3])
    const { operations, buffer } = pipeline({ body, finalizerFor: makeFinalizer })
    const created = await saveBody(operations, requestContext, body, 124)
    expect(buffer.bytes).toBe(3)
    expect((await operations.cancel({ uploadId: created.uploadId }, requestContext)).canceled).toBe(true)
    expect(buffer.bytes).toBe(0)
    await expect(operations.finish({ uploadId: created.uploadId }, requestContext)).rejects.toThrow()
  })
})

/** A finalizer for uploads that may come without a digest: it checks the bytes themselves. */
const blocksFinalizer = (expected: Uint8Array, seen?: { stored: number; buffered: number }): MediaUploadFinalizer => ({
  ...makeFinalizer(expected),
  async prepareStoredPublication({ upload, stream, assertOwnership }) {
    const bytes = new Uint8Array(await new Response(stream).arrayBuffer())
    expect(Buffer.from(bytes).equals(Buffer.from(expected))).toBe(true)
    if (seen) seen.stored += 1
    await assertOwnership()
    return blocksPublicationFor(upload)
  },
  async prepareBufferedPublication({ upload, frames, assertOwnership }) {
    if (frames) expect(Buffer.concat(frames.map((frame) => Buffer.from(frame))).equals(Buffer.from(expected))).toBe(true)
    if (seen) seen.buffered += 1
    await assertOwnership()
    return blocksPublicationFor(upload)
  },
})

/** publicationFor, matching the upload's kind. */
const blocksPublicationFor = (upload: InlineUploadRecord): InlineUploadPublication => {
  const publication = publicationFor(upload)
  switch (upload.kind) {
    case "video":
      return {
        file: { ...publication.file, record: { ...publication.file.record, fileType: "video" } },
        media: { kind: "video", width: upload.videoWidth ?? 1, height: upload.videoHeight ?? 1,
          duration: upload.duration ?? 0, isAnimated: false, hasAudio: upload.hasAudio ?? undefined },
      }
    case "photo":
      return {
        file: { ...publication.file, record: { ...publication.file.record, fileType: "photo", width: 10, height: 10 } },
        media: { kind: "photo", format: "jpeg", width: 10, height: 10, transparent: false, stripped: null, strippedIv: null, strippedTag: null },
      }
    default:
      return publication
  }
}

const patterned = (byteCount: number, seed = 0): Uint8Array => {
  const body = new Uint8Array(byteCount)
  for (let index = 0; index < byteCount; index += 1) body[index] = (index * 31 + seed) % 251
  return body
}

describe("native upload blocks_v1 storage", () => {
  setupTestLifecycle()

  /** One server machine: its own block buffer, worker and operations, over shared stores. */
  const machine = (input: {
    repository: InlineUploadRepository
    staging: MemoryPartStore
    multipart: MemoryMultipartStore
    finalizer: MediaUploadFinalizer
    blockBuffer?: UploadBlockBuffer
  }) => {
    const blockBuffer = input.blockBuffer ?? new UploadBlockBuffer()
    const worker = createWorker(input.repository, input.staging, input.multipart, input.finalizer, {
      concurrency: 4, pollIntervalMs: 20, blockBuffer,
    })
    const operations = new NativeUploadOperations(input.repository, input.staging, input.finalizer,
      (uploadDbId, groupNumber) => worker.wake(uploadDbId, groupNumber),
      (upload) => worker.discardStorage(upload),
      (uploadDbId) => worker.cancel(uploadDbId), {
        finishInline: (upload, signal, stored) => worker.processNow(upload, signal, stored),
        storageFormat: "blocks_v1",
        blockBuffer,
        flush: (uploadDbId, signal) => worker.flush(uploadDbId, signal),
      })
    return { worker, operations, blockBuffer }
  }

  const setup = async (label: string, body: Uint8Array, multipart: MemoryMultipartStore = new PuttingMultipartStore()) => {
    const user = await testUtils.createUser(`native-upload-blocks-${label}@example.com`)
    const account = await testUtils.createSessionForUser(user.id)
    const requestContext = context(user.id, account.session.id)
    const owner = { userId: user.id, accountSessionId: account.session.id }
    const repository = new InlineUploadRepository()
    const staging = new MemoryPartStore()
    const seen = { stored: 0, buffered: 0 }
    const finalizer = blocksFinalizer(body, seen)
    const primary = machine({ repository, staging, multipart, finalizer })
    primary.worker.start()
    return { requestContext, owner, repository, staging, multipart, finalizer, seen, ...primary }
  }

  const createDocument = (operations: NativeUploadOperations, requestContext: HandlerContext, body: Uint8Array,
    clientByte: number, options: { digest?: boolean } = {}) => operations.create({
    clientUploadId: new Uint8Array(16).fill(clientByte),
    fileName: `blocks-${clientByte}.bin`,
    mimeType: "application/octet-stream",
    byteCount: BigInt(body.byteLength),
    sha256: options.digest ? createHash("sha256").update(body).digest() : new Uint8Array(),
    kind: UploadKind.DOCUMENT,
    metadata: { oneofKind: undefined },
  }, requestContext)

  const sendParts = async (operations: NativeUploadOperations, requestContext: HandlerContext, uploadId: Uint8Array,
    body: Uint8Array, parts: readonly number[]) => {
    for (const partIndex of parts) {
      const offset = partIndex * INLINE_TRANSFER_PART_SIZE
      await operations.savePart({
        uploadId,
        partIndex,
        data: body.subarray(offset, Math.min(offset + INLINE_TRANSFER_PART_SIZE, body.byteLength)),
      }, requestContext)
    }
  }

  const range = (count: number, from = 0) => Array.from({ length: count }, (_, index) => from + index)

  const storageRows = async (uploadId: Uint8Array, owner: { userId: number; accountSessionId: number },
    repository: InlineUploadRepository) => {
    const upload = (await repository.get(uploadId, owner))!
    return {
      upload,
      parts: await db.select().from(inlineUploadParts).where(eq(inlineUploadParts.uploadDbId, upload.id)),
      blocks: await db.select().from(inlineUploadStorageParts).where(eq(inlineUploadStorageParts.uploadDbId, upload.id)),
    }
  }

  test("stores a one-block file with one PUT, no staging and no part rows, and publishes its part hashes", async () => {
    const body = patterned(INLINE_TRANSFER_PART_SIZE * 3 + 777)
    const { operations, requestContext, owner, repository, staging, multipart } = await setup("one-block", body)
    const created = await createDocument(operations, requestContext, body, 1)
    expect(created.sizeAtFinish).toBe(true)
    expect(created.partCount).toBe(4)
    await sendParts(operations, requestContext, created.uploadId, body, [2, 0, 3, 1])
    // The block was written as soon as all of it arrived, before the finish.
    await waitFor(() => (multipart as PuttingMultipartStore).putCount === 1)
    expect((await operations.state({ uploadId: created.uploadId }, requestContext)).acceptedParts).toEqual([0, 1, 2, 3])
    const finished = await operations.finish({ uploadId: created.uploadId }, requestContext)
    // finish answers "processing" when the worker's poll claimed the upload first (likely on a slow
    // machine); it completes the same way either way.
    expect(["complete", "processing"]).toContain(finished.state.oneofKind!)
    await waitFor(async () => (await repository.get(created.uploadId, owner))?.status === "complete")
    expect(staging.puts).toBe(0)
    expect(multipart.createCount).toBe(0)
    expect((multipart as PuttingMultipartStore).putCount).toBe(1)
    const [object] = [...multipart.objects.values()]
    expect(Buffer.from(object!.bytes).equals(Buffer.from(body))).toBe(true)
    const rows = await storageRows(created.uploadId, owner, repository)
    expect(rows.parts).toHaveLength(0)
    expect(rows.blocks.map((block) => block.storageUploadId)).toEqual(["object"])
    const [file] = await db.select().from(files).where(eq(files.fileUniqueId, rows.upload.resultFileUniqueId!))
    const [hashes] = await db.select().from(filePartHashes).where(eq(filePartHashes.fileId, file!.id))
    const expected = Buffer.concat(range(4).map((index) => createHash("sha256")
      .update(body.subarray(index * INLINE_TRANSFER_PART_SIZE, (index + 1) * INLINE_TRANSFER_PART_SIZE)).digest()))
    expect(Buffer.from(hashes!.hashes).equals(expected)).toBe(true)
  })

  test("writes each 5 MiB block of a large file once, while the file is still arriving", async () => {
    const body = patterned(INLINE_TRANSFER_PART_SIZE * 25 + 5, 3)
    const { operations, requestContext, owner, repository, staging, multipart } = await setup("multi-block", body)
    const created = await createDocument(operations, requestContext, body, 2, { digest: true })
    await sendParts(operations, requestContext, created.uploadId, body, range(20))
    await waitFor(() => multipart.uploadPartCounts.get(1) === 1 && multipart.uploadPartCounts.get(2) === 1)
    await sendParts(operations, requestContext, created.uploadId, body, range(6, 20))
    const finished = await operations.finish({ uploadId: created.uploadId }, requestContext)
    expect(["complete", "processing"]).toContain(finished.state.oneofKind!)
    await waitFor(async () => (await repository.get(created.uploadId, owner))?.status === "complete")
    expect([...multipart.uploadPartCounts.entries()].sort()).toEqual([[1, 1], [2, 1], [3, 1]])
    expect(multipart.completeCount).toBe(1)
    expect(staging.puts).toBe(0)
    const [object] = [...multipart.objects.values()]
    expect(Buffer.from(object!.bytes).equals(Buffer.from(body))).toBe(true)
    const rows = await storageRows(created.uploadId, owner, repository)
    expect(rows.parts).toHaveLength(0)
    expect(rows.blocks).toHaveLength(3)
  })

  test("streams a video of unknown size: size at finish, short last part, first part sent last", async () => {
    const body = patterned(INLINE_TRANSFER_PART_SIZE * 12 + 4321, 9)
    const { operations, requestContext, owner, repository, multipart } = await setup("streamed", body)
    const created = await operations.create({
      clientUploadId: new Uint8Array(16).fill(3),
      fileName: "streamed.mp4",
      mimeType: "video/mp4",
      byteCount: 0n,
      sha256: new Uint8Array(),
      kind: UploadKind.VIDEO,
      metadata: { oneofKind: "video", video: { width: 1280, height: 720, duration: 30, isAnimated: false, hasAudio: true } },
    }, requestContext)
    expect(created.partCount).toBe(0)
    expect(created.sizeAtFinish).toBe(true)
    // While encoding: every full part except the first, which the encoder rewrites at the end.
    await sendParts(operations, requestContext, created.uploadId, body, range(11, 1))
    // Block 2 (parts 10, 11) can't be written before the size is known; block 1 lacks part 0.
    expect(multipart.uploadPartCounts.size).toBe(0)
    // Encoding done: the short last part, then the first.
    await sendParts(operations, requestContext, created.uploadId, body, [12, 0])
    await waitFor(() => multipart.uploadPartCounts.get(1) === 1)
    const finished = await operations.finish({ uploadId: created.uploadId, byteCount: BigInt(body.byteLength) },
      requestContext)
    expect(["complete", "processing"]).toContain(finished.state.oneofKind!)
    await waitFor(async () => (await repository.get(created.uploadId, owner))?.status === "complete")
    const [object] = [...multipart.objects.values()]
    expect(Buffer.from(object!.bytes).equals(Buffer.from(body))).toBe(true)
    const stored = (await repository.get(created.uploadId, owner))!
    expect(stored.byteCount).toBe(BigInt(body.byteLength))
    expect(stored.partCount).toBe(13)
    // The create's replay still matches the upload once its size is set.
    expect((await operations.create({
      clientUploadId: new Uint8Array(16).fill(3),
      fileName: "streamed.mp4",
      mimeType: "video/mp4",
      byteCount: 0n,
      sha256: new Uint8Array(),
      kind: UploadKind.VIDEO,
      metadata: { oneofKind: "video", video: { width: 1280, height: 720, duration: 30, isAnimated: false, hasAudio: true } },
    }, requestContext)).uploadId).toEqual(created.uploadId)
  })

  test("rejects a finish whose size disagrees with the parts sent while the size was unknown", async () => {
    const body = patterned(INLINE_TRANSFER_PART_SIZE * 2 + 10, 4)
    const { operations, requestContext } = await setup("bad-size", body)
    const created = await operations.create({
      clientUploadId: new Uint8Array(16).fill(4),
      fileName: "bad.mp4",
      mimeType: "video/mp4",
      byteCount: 0n,
      sha256: new Uint8Array(),
      kind: UploadKind.VIDEO,
      metadata: { oneofKind: "video", video: { width: 640, height: 480, duration: 3, isAnimated: false, hasAudio: false } },
    }, requestContext)
    await sendParts(operations, requestContext, created.uploadId, body, [0, 1, 2])
    // No size at all.
    await expect(operations.finish({ uploadId: created.uploadId }, requestContext)).rejects.toThrow()
    // A size whose last part is not the short part that was sent.
    await expect(operations.finish({ uploadId: created.uploadId, byteCount: BigInt(body.byteLength + 1) }, requestContext))
      .rejects.toThrow()
    await expect(operations.finish({ uploadId: created.uploadId, byteCount: BigInt(INLINE_TRANSFER_PART_SIZE * 2) },
      requestContext)).rejects.toThrow()
    // A part past the short last part.
    await expect(sendParts(operations, requestContext, created.uploadId, patterned(INLINE_TRANSFER_PART_SIZE * 4), [3]))
      .rejects.toThrow()
    const finished = await operations.finish({ uploadId: created.uploadId, byteCount: BigInt(body.byteLength) },
      requestContext)
    expect(["complete", "processing"]).toContain(finished.state.oneofKind!)
  })

  test("parts held on another machine come back missing, and their resend completes the upload", async () => {
    const body = patterned(INLINE_TRANSFER_PART_SIZE * 15, 5)
    const { operations, requestContext, owner, repository, staging, multipart, finalizer } = await setup("two-machines", body)
    const other = machine({ repository, staging, multipart, finalizer })
    other.worker.start()
    const created = await createDocument(operations, requestContext, body, 5)
    // Block 1 all on this machine; block 2 split: parts 10-12 here, 13-14 after a reconnect elsewhere.
    await sendParts(operations, requestContext, created.uploadId, body, range(13))
    await waitFor(() => multipart.uploadPartCounts.get(1) === 1)
    await sendParts(other.operations, requestContext, created.uploadId, body, [13, 14])
    const missing = await other.operations.finish({ uploadId: created.uploadId }, requestContext)
    expect(missing.state.oneofKind).toBe("missing")
    if (missing.state.oneofKind !== "missing") throw new Error("expected missing parts")
    expect(missing.state.missing.partIndices).toEqual([10, 11, 12])
    await sendParts(other.operations, requestContext, created.uploadId, body, [10, 11, 12])
    const finished = await other.operations.finish({ uploadId: created.uploadId }, requestContext)
    expect(["complete", "processing"]).toContain(finished.state.oneofKind!)
    await waitFor(async () => (await repository.get(created.uploadId, owner))?.status === "complete")
    const [object] = [...multipart.objects.values()]
    expect(Buffer.from(object!.bytes).equals(Buffer.from(body))).toBe(true)
    expect(staging.puts).toBe(0)
  })

  test("a full block buffer refuses parts with a retry hint instead of dropping held bytes", async () => {
    const body = patterned(INLINE_TRANSFER_PART_SIZE * 3, 6)
    const user = await testUtils.createUser("native-upload-blocks-full@example.com")
    const account = await testUtils.createSessionForUser(user.id)
    const requestContext = context(user.id, account.session.id)
    const repository = new InlineUploadRepository()
    const { operations, blockBuffer } = machine({
      repository,
      staging: new MemoryPartStore(),
      multipart: new PuttingMultipartStore(),
      finalizer: blocksFinalizer(body),
      blockBuffer: new UploadBlockBuffer(INLINE_TRANSFER_PART_SIZE * 2),
    })
    const created = await createDocument(operations, requestContext, body, 6)
    await sendParts(operations, requestContext, created.uploadId, body, [0, 1])
    const refused = await sendParts(operations, requestContext, created.uploadId, body, [2]).catch((error) => error)
    expect(refused).toBeInstanceOf(Error)
    expect((refused as { codeNumber?: number }).codeNumber).toBe(503)
    expect(blockBuffer.heldParts((await repository.get(created.uploadId,
      { userId: user.id, accountSessionId: account.session.id }))!.id)).toEqual([0, 1])
  })

  test("cancel drops held parts and the multipart session", async () => {
    const body = patterned(INLINE_TRANSFER_PART_SIZE * 14, 7)
    const { operations, requestContext, multipart, blockBuffer } = await setup("cancel", body)
    const created = await createDocument(operations, requestContext, body, 7)
    await sendParts(operations, requestContext, created.uploadId, body, range(12))
    // Block 1 is written and let go; parts 10 and 11 wait for the rest of block 2.
    await waitFor(() => multipart.uploadPartCounts.get(1) === 1 && blockBuffer.bytes === INLINE_TRANSFER_PART_SIZE * 2)
    expect((await operations.cancel({ uploadId: created.uploadId }, requestContext)).canceled).toBe(true)
    expect(blockBuffer.bytes).toBe(0)
    expect(multipart.sessions.size).toBe(0)
    expect(multipart.objects.size).toBe(0)
  })

  const createStreamedVideo = (operations: NativeUploadOperations, requestContext: HandlerContext, clientByte: number) =>
    operations.create({
      clientUploadId: new Uint8Array(16).fill(clientByte),
      fileName: `streamed-${clientByte}.mp4`,
      mimeType: "video/mp4",
      byteCount: 0n,
      sha256: new Uint8Array(),
      kind: UploadKind.VIDEO,
      metadata: { oneofKind: "video", video: { width: 640, height: 360, duration: 5, isAnimated: false, hasAudio: true } },
    }, requestContext)

  test("a streamed video whose parts are lost after its size is named completes from their resend elsewhere", async () => {
    const body = patterned(INLINE_TRANSFER_PART_SIZE * 12 + 999, 10)
    const { operations, requestContext, owner, repository, staging, multipart, finalizer } = await setup("resend-after-size", body)
    const created = await createStreamedVideo(operations, requestContext, 10)
    await sendParts(operations, requestContext, created.uploadId, body, [...range(11, 1), 12, 0])
    // This machine dies before the finish: a reconnect reaches another one.
    const other = machine({ repository, staging, multipart, finalizer })
    other.worker.start()
    await waitFor(() => multipart.uploadPartCounts.get(1) === 1)
    const first = await other.operations.finish({ uploadId: created.uploadId, byteCount: BigInt(body.byteLength) },
      requestContext)
    expect(first.state.oneofKind).toBe("missing")
    if (first.state.oneofKind !== "missing") throw new Error("expected missing parts")
    expect(first.state.missing.partIndices).toEqual([10, 11, 12])
    // The short last part arrives again where the size is known; finish names the size again.
    await sendParts(other.operations, requestContext, created.uploadId, body, [10, 11, 12])
    const finished = await other.operations.finish({ uploadId: created.uploadId, byteCount: BigInt(body.byteLength) },
      requestContext)
    expect(["complete", "processing"]).toContain(finished.state.oneofKind!)
    await waitFor(async () => (await repository.get(created.uploadId, owner))?.status === "complete")
    const [object] = [...multipart.objects.values()]
    expect(Buffer.from(object!.bytes).equals(Buffer.from(body))).toBe(true)
  })

  test("a block another process still holds the claim for makes finish wait, not report parts missing", async () => {
    const body = patterned(INLINE_TRANSFER_PART_SIZE * 3, 11)
    const { operations, requestContext, owner, repository, multipart } = await setup("stale-claim", body)
    const created = await createDocument(operations, requestContext, body, 11)
    const upload = (await repository.get(created.uploadId, owner))!
    // A process that died mid-write left its claim.
    const stale = await repository.claimUploadingCompaction(upload.id)
    expect(stale).toBeDefined()
    await sendParts(operations, requestContext, created.uploadId, body, range(3))
    const waiting = await operations.finish({ uploadId: created.uploadId }, requestContext)
    expect(waiting.state.oneofKind).toBe("processing")
    expect((multipart as PuttingMultipartStore).putCount).toBe(0)
    // Its lease lapses; the next finish writes the block and completes.
    await repository.releaseProcessingClaim({ uploadDbId: upload.id, lockToken: stale!.lockToken })
    const finished = await operations.finish({ uploadId: created.uploadId }, requestContext)
    // finish answers "processing" when the worker's poll claimed the upload first (likely on a slow
    // machine); it completes the same way either way.
    expect(["complete", "processing"]).toContain(finished.state.oneofKind!)
    await waitFor(async () => (await repository.get(created.uploadId, owner))?.status === "complete")
  })

  test("each stored block keeps an active upload from idling out", async () => {
    const body = patterned(INLINE_TRANSFER_PART_SIZE * 12, 12)
    const { operations, requestContext, owner, repository, multipart } = await setup("expiry-bump", body)
    const created = await createDocument(operations, requestContext, body, 12)
    const soon = new Date(Date.now() + 60_000)
    await db.update(inlineUploads).set({ expiresAt: soon }).where(eq(inlineUploads.uploadId, Buffer.from(created.uploadId)))
    await sendParts(operations, requestContext, created.uploadId, body, range(10))
    await waitFor(() => multipart.uploadPartCounts.get(1) === 1)
    await waitFor(async () => (await repository.get(created.uploadId, owner))!.expiresAt.getTime() > soon.getTime() + 60_000)
  })

  test("a photo larger than one block is written as it arrives and read back to validate", async () => {
    const body = patterned(INLINE_TRANSFER_PART_SIZE * 12 + 3, 13)
    const { operations, requestContext, owner, repository, blockBuffer, multipart, seen } = await setup("big-photo", body)
    const created = await operations.create({
      clientUploadId: new Uint8Array(16).fill(13),
      fileName: "big.jpg",
      mimeType: "image/jpeg",
      byteCount: BigInt(body.byteLength),
      sha256: new Uint8Array(),
      kind: UploadKind.PHOTO,
      metadata: { oneofKind: undefined },
    }, requestContext)
    await sendParts(operations, requestContext, created.uploadId, body, range(13))
    // Both blocks are written as they complete (the size is known, so the short last one too), and
    // neither stays in memory: the photo is read back to validate.
    await waitFor(() => multipart.uploadPartCounts.get(1) === 1 && multipart.uploadPartCounts.get(2) === 1)
    await waitFor(() => blockBuffer.bytes === 0)
    const finished = await operations.finish({ uploadId: created.uploadId }, requestContext)
    expect(["complete", "processing"]).toContain(finished.state.oneofKind!)
    await waitFor(async () => (await repository.get(created.uploadId, owner))?.status === "complete")
    expect(seen.stored).toBe(1)
  })

  test("a process still in a deploy's overlap stages new uploads, but gives clients that need blocks_v1 blocks_v1", async () => {
    const body = patterned(INLINE_TRANSFER_PART_SIZE + 5, 14)
    const user = await testUtils.createUser("native-upload-blocks-gate@example.com")
    const account = await testUtils.createSessionForUser(user.id)
    const requestContext = context(user.id, account.session.id)
    const owner = { userId: user.id, accountSessionId: account.session.id }
    const repository = new InlineUploadRepository()
    const operations = new NativeUploadOperations(repository, new MemoryPartStore(), blocksFinalizer(body),
      () => {}, async () => {}, () => {}, { storageFormat: () => "identity_v1" })
    const staged = await createDocument(operations, requestContext, body, 14, { digest: true })
    expect(staged.sizeAtFinish).toBeUndefined()
    expect((await repository.get(staged.uploadId, owner))?.storageFormat).toBe("identity_v1")
    const digestless = await createDocument(operations, requestContext, body, 15)
    expect(digestless.sizeAtFinish).toBe(true)
    expect((await repository.get(digestless.uploadId, owner))?.storageFormat).toBe("blocks_v1")
    const streamed = await createStreamedVideo(operations, requestContext, 16)
    const streamedRow = (await repository.get(streamed.uploadId, owner))!
    expect(streamedRow.storageFormat).toBe("blocks_v1")
    // It reserves a video's maximum, so it idles out within the hour unless blocks keep arriving.
    expect(streamedRow.expiresAt.getTime()).toBeLessThan(Date.now() + 2 * 60 * 60 * 1_000)
  })

  test("a photo keeps its bytes for validation, so publication reads nothing back", async () => {
    const body = patterned(INLINE_TRANSFER_PART_SIZE * 2 + 50, 8)
    const { operations, requestContext, owner, repository, multipart, seen } = await setup("photo", body)
    const created = await operations.create({
      clientUploadId: new Uint8Array(16).fill(8),
      fileName: "photo.jpg",
      mimeType: "image/jpeg",
      byteCount: BigInt(body.byteLength),
      sha256: new Uint8Array(),
      kind: UploadKind.PHOTO,
      metadata: { oneofKind: undefined },
    }, requestContext)
    await sendParts(operations, requestContext, created.uploadId, body, range(3))
    // On a slow machine finish can answer while the photo is still being checked; it completes
    // from the bytes it kept either way.
    const finished = await operations.finish({ uploadId: created.uploadId }, requestContext)
    expect(["complete", "processing"]).toContain(finished.state.oneofKind!)
    await waitFor(async () => (await repository.get(created.uploadId, owner))?.status === "complete")
    expect(seen).toEqual({ stored: 0, buffered: 1 })
    expect(multipart.streams).toBe(0)
  })
})
