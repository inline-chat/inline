import { createHash, type Hash } from "node:crypto"
import { InlineError } from "@in/server/types/errors"
import {
  BLOCKS_STORAGE_FORMAT,
  INLINE_UPLOAD_PARTS_PER_BLOCK,
  INLINE_UPLOAD_PROCESSING_LEASE_MS,
  WHOLE_OBJECT_STORAGE_UPLOAD_ID,
  InlineUploadPublicationConflictError,
  inlineUploadMaximumPartCount,
  storedBlockParts,
  type InlineUploadKind,
  InlineUploadRepository,
  inlineUploadPublicationPath,
  type InlineUploadProcessingClaim,
  type InlineUploadRecord,
  type InlineUploadStorageWork,
} from "@in/server/db/models/inlineUploads"
import { FILES_PATH_PREFIX } from "@in/server/modules/files/path"
import { FileByteLengthError } from "@in/server/modules/files/readFileBytes"
import { IdleBackoff } from "@in/server/utils/idleBackoff"
import { Log } from "@in/server/utils/log"
import {
  UploadIntegrityError,
  UploadInvalidMediaError,
  bufferedPublicationNeedsBytes,
  type MediaUploadFinalizer,
} from "./finalizer"
import { UploadGroupBuffer } from "./groupBuffer"
import { UploadBlockBuffer } from "./blockBuffer"
import {
  MultipartIntegrityError,
  MultipartStorageUnavailableError,
  MultipartUploadNotFoundError,
  multipartEtag,
  type MultipartObjectStore,
  type MultipartUploadedPart,
} from "./multipartStore"
import { UploadPartStorageUnavailableError, type UploadPartStore } from "./partStore"
import { IDENTITY_STORAGE_FORMAT, storageCodecFor } from "./storageCodec"
import { transferTraces, withTransferCounters } from "@in/server/modules/transfers/trace"

export const uploadTraceKey = (uploadDbId: number): string => `upload:${uploadDbId}`

const log = new Log("modules/uploads/worker")
export const STORAGE_FRAMES_PER_PART = INLINE_UPLOAD_PARTS_PER_BLOCK
const DEFAULT_CONCURRENCY = 4
const DEFAULT_POLL_INTERVAL_MS = 2_000
const MAX_PROCESSING_ATTEMPTS = 12
const LEASE_RENEW_INTERVAL_MS = Math.min(60_000, INLINE_UPLOAD_PROCESSING_LEASE_MS / 3)
const DEFAULT_LEASE_RENEW_TIMEOUT_MS = Math.min(5_000, INLINE_UPLOAD_PROCESSING_LEASE_MS / 4)
/** An ownership check this soon after the lease was confirmed skips the database. */
const FRESH_LEASE_MS = Math.min(5_000, INLINE_UPLOAD_PROCESSING_LEASE_MS / 6)
/**
 * An early store needs this long before the upload expires: expiry cleanup removes the final key
 * and then the row, and a write landing after both would be left with no owner.
 */
const EARLY_STORE_EXPIRY_MARGIN_MS = 5 * 60_000
const DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS = 5_000
const STAGING_READ_CONCURRENCY = 4
const DEFAULT_EXPIRY_CLEANUP_INTERVAL_MS = 60_000
const CANCELED_UPLOAD_CLEANUP_TIMEOUT_MS = 60_000
const EXPIRY_CLEANUP_BATCH_SIZE = 100
const DEFAULT_INLINE_FINISH_TIMEOUT_MS = 20_000
const MAX_RUNNING_DIGESTS = 256
// A group claim skips a row locked by a concurrent part insert or another
// worker. Group wakes are one-shot, so retry a few times before leaving the
// group to the finish pass.
const GROUP_CLAIM_RETRIES = 3
const GROUP_CLAIM_RETRY_DELAY_MS = 100
// A finish's flush waits this long, in total, for a block write that holds the claim.
const FLUSH_CLAIM_ATTEMPTS = 8
const FLUSH_CLAIM_RETRY_DELAY_MS = 50
// A block write runs one provider call per block; a finish waits for one this long at most.
const TASK_SETTLE_TIMEOUT_MS = 10_000

type WorkerOptions = {
  concurrency?: number
  /** Accepted frames this process still holds; shared with the operations that fill it. */
  groupBuffer?: UploadGroupBuffer
  /** Parts of `blocks_v1` uploads held until their block is stored; shared with the operations. */
  blockBuffer?: UploadBlockBuffer
  inlineFinishTimeoutMs?: number
  expiryCleanupIntervalMs?: number
  leaseRenewTimeoutMs?: number
  /** How soon after a lease was confirmed an ownership check skips the database. */
  freshLeaseMs?: number
  maximumIdleIntervalMs?: number
  pollIntervalMs?: number
  random?: () => number
  shutdownDrainTimeoutMs?: number
}

export type StoragePartGeometry = {
  partNumber: number
  firstFrameIndex: number
  frameCount: number
}

/**
 * Whole-file SHA-256 over compacted groups, fed strictly in group order. A
 * group compacted out of order waits in `pending`; a group this process never
 * sees (another process, a restart, an evicted buffer that was re-read from an
 * already recorded session) makes the digest incomplete, and finalization
 * falls back to reading the stored object.
 */
type RunningDigest = {
  hash: Hash
  nextGroup: number
  pending: Map<number, Uint8Array>
  incomplete: boolean
}

export const storagePartGeometry = (partCount: number): StoragePartGeometry[] => {
  if (!Number.isSafeInteger(partCount) || partCount < 1) throw new RangeError("Invalid upload part count")
  return Array.from({ length: Math.ceil(partCount / STORAGE_FRAMES_PER_PART) }, (_, index) => ({
    partNumber: index + 1,
    firstFrameIndex: index * STORAGE_FRAMES_PER_PART,
    frameCount: Math.min(STORAGE_FRAMES_PER_PART, partCount - index * STORAGE_FRAMES_PER_PART),
  }))
}

const sameBytes = (left: Uint8Array, right: Uint8Array): boolean =>
  Buffer.from(left).equals(Buffer.from(right))

const throwIfAborted = (signal: AbortSignal): void => {
  if (signal.aborted) throw signal.reason ?? new DOMException("The operation was aborted", "AbortError")
}

/**
 * Both results once neither is running, so a failure never leaves the other's object write in
 * flight behind cleanup. Rethrows the first failure in argument order.
 */
const settleBoth = async <A, B>(first: Promise<A>, second: Promise<B>): Promise<[A, B]> => {
  const [left, right] = await Promise.allSettled([first, second])
  if (left.status === "rejected") throw left.reason
  if (right.status === "rejected") throw right.reason
  return [left.value, right.value]
}

const settlesWithin = async (promise: Promise<unknown>, timeoutMs: number): Promise<boolean> =>
  await new Promise<boolean>((resolve) => {
    let settled = false
    const finish = (value: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      resolve(value)
    }
    const timeout = setTimeout(() => finish(false), timeoutMs)
    void promise.then(() => finish(true), () => finish(true))
  })

const mapConcurrent = async <T>(
  values: T[],
  concurrency: number,
  run: (value: T, signal: AbortSignal) => Promise<void>,
  parentSignal: AbortSignal,
): Promise<void> => {
  throwIfAborted(parentSignal)
  let next = 0
  let firstError: unknown
  const controller = new AbortController()
  const abortFromParent = () => controller.abort(parentSignal.reason)
  parentSignal.addEventListener("abort", abortFromParent, { once: true })
  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, async () => {
      while (next < values.length && !controller.signal.aborted) {
        const value = values[next++]!
        try {
          await run(value, controller.signal)
        } catch (error) {
          firstError ??= error
          controller.abort(error)
        }
      }
    }))
  } finally {
    parentSignal.removeEventListener("abort", abortFromParent)
  }
  if (firstError !== undefined) throw firstError
  throwIfAborted(parentSignal)
}

/** Older formats always name their size at create. */
const legacyPartCount = (upload: { partCount: number | null }): number => {
  if (upload.partCount === null) throw new UploadIntegrityError()
  return upload.partCount
}

const legacyDigest = (upload: { sha256: Uint8Array | null }): Uint8Array => {
  if (!upload.sha256) throw new UploadIntegrityError()
  return upload.sha256
}

const storageKeyFor = (upload: InlineUploadRecord): string => {
  if (!upload.resultFileUniqueId) throw new UploadIntegrityError()
  return `${FILES_PATH_PREFIX}/${inlineUploadPublicationPath(upload.resultFileUniqueId)}`
}

const ownerFor = (upload: InlineUploadRecord) => ({
  userId: upload.userId,
  accountSessionId: upload.accountSessionId,
  permanentAuthKeyId: upload.permanentAuthKeyId
    ? Uint8Array.from(upload.permanentAuthKeyId)
    : undefined,
})

export class NativeUploadWorker {
  readonly #concurrency: number
  readonly #pollIntervalMs: number
  readonly #expiryCleanupIntervalMs: number
  readonly #leaseRenewTimeoutMs: number
  readonly #freshLeaseMs: number
  readonly #shutdownDrainTimeoutMs: number
  readonly #random: () => number
  readonly #backoff: IdleBackoff
  readonly #groupBuffer: UploadGroupBuffer
  readonly #blockBuffer: UploadBlockBuffer
  readonly #inlineFinishTimeoutMs: number
  readonly #digests = new Map<number, RunningDigest>()
  /** Queued uploads; a group set means only those complete storage groups, `full` a whole pass. */
  readonly #queued = new Map<number, Set<number> | "full">()
  readonly #activeUploads = new Set<number>()
  /** The running task of each active upload, so a finish can wait for a block write to end. */
  readonly #uploadTasks = new Map<number, Promise<void>>()
  readonly #claimControllers = new Map<number, AbortController>()
  /** When each claim was requested; the database starts its lease no earlier. */
  readonly #claimRequestedAt = new WeakMap<InlineUploadProcessingClaim, number>()
  readonly #tasks = new Set<Promise<void>>()
  readonly #cleanupTasks = new Set<Promise<void>>()
  #abort = new AbortController()
  #timer: ReturnType<typeof setInterval> | undefined
  #active = 0
  #pollPromise: Promise<void> | undefined
  #cleanupPromise: Promise<void> | undefined
  #drainPromise: Promise<void> | undefined
  #stopPromise: Promise<void> | undefined
  #lastCleanupStartedAt = Number.NEGATIVE_INFINITY
  #started = false

  constructor(
    private readonly repository: InlineUploadRepository,
    private readonly partStore: UploadPartStore,
    private readonly multipartStore: MultipartObjectStore,
    private readonly finalizer: MediaUploadFinalizer,
    options: WorkerOptions = {},
  ) {
    this.#concurrency = options.concurrency ?? DEFAULT_CONCURRENCY
    this.#pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
    this.#expiryCleanupIntervalMs = options.expiryCleanupIntervalMs ?? DEFAULT_EXPIRY_CLEANUP_INTERVAL_MS
    this.#leaseRenewTimeoutMs = options.leaseRenewTimeoutMs ?? DEFAULT_LEASE_RENEW_TIMEOUT_MS
    this.#freshLeaseMs = Math.min(options.freshLeaseMs ?? FRESH_LEASE_MS, FRESH_LEASE_MS)
    this.#shutdownDrainTimeoutMs = options.shutdownDrainTimeoutMs ?? DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS
    this.#random = options.random ?? Math.random
    this.#groupBuffer = options.groupBuffer ?? new UploadGroupBuffer()
    this.#blockBuffer = options.blockBuffer ?? new UploadBlockBuffer()
    this.#inlineFinishTimeoutMs = options.inlineFinishTimeoutMs ?? DEFAULT_INLINE_FINISH_TIMEOUT_MS
    if (!Number.isSafeInteger(this.#concurrency) || this.#concurrency < 1) throw new RangeError("Invalid worker concurrency")
    if (!Number.isSafeInteger(this.#pollIntervalMs) || this.#pollIntervalMs < 10 ||
        !Number.isSafeInteger(this.#expiryCleanupIntervalMs) || this.#expiryCleanupIntervalMs < 10 ||
        !Number.isSafeInteger(this.#leaseRenewTimeoutMs) || this.#leaseRenewTimeoutMs < 1 ||
        this.#leaseRenewTimeoutMs >= INLINE_UPLOAD_PROCESSING_LEASE_MS ||
        !Number.isSafeInteger(this.#shutdownDrainTimeoutMs) || this.#shutdownDrainTimeoutMs < 1) {
      throw new RangeError("Invalid upload worker interval")
    }
    this.#backoff = IdleBackoff.forInterval(this.#pollIntervalMs, options.maximumIdleIntervalMs)
  }

  /** Base intervals between claim polls; exposed for diagnostics and tests. */
  get idleMultiplier(): number {
    return this.#backoff.multiplier
  }

  start(): void {
    if (this.#started) return
    if (this.#stopPromise || this.#drainPromise) {
      throw new Error("Native upload worker is still draining")
    }
    this.#started = true
    this.#abort = new AbortController()
    // The timer keeps its base cadence; idle backoff only skips the claim
    // query on ticks that come before the next due poll. Expiry cleanup has
    // its own, longer interval.
    this.#timer = setInterval(() => {
      if (!this.#pollPromise && this.#backoff.due()) this.#requestPoll()
      this.#requestCleanup()
      // Held parts of abandoned uploads go once idle, even when no new part arrives to sweep them.
      this.#blockBuffer.sweep()
    }, this.#pollIntervalMs)
    this.#requestPoll()
    this.#requestCleanup()
  }

  async stop(): Promise<void> {
    if (this.#stopPromise) return this.#stopPromise
    if (!this.#started) return
    this.#started = false
    if (this.#timer) clearInterval(this.#timer)
    this.#timer = undefined
    this.#abort.abort(new DOMException("Native upload worker stopped", "AbortError"))
    const drain = (async () => {
      await this.#pollPromise?.catch(() => {})
      await this.#cleanupPromise?.catch(() => {})
      await Promise.allSettled(this.#tasks)
      await Promise.allSettled(this.#cleanupTasks)
    })()
    const trackedDrain = drain.finally(() => {
      if (this.#drainPromise === trackedDrain) this.#drainPromise = undefined
    })
    this.#drainPromise = trackedDrain
    const stopping = settlesWithin(trackedDrain, this.#shutdownDrainTimeoutMs).then((drained) => {
      if (!drained) {
        log.warn("Native upload worker shutdown drain timed out", {
          timeoutMs: this.#shutdownDrainTimeoutMs,
        })
      }
    })
    const trackedStop = stopping.finally(() => {
      if (this.#stopPromise === trackedStop) this.#stopPromise = undefined
    })
    this.#stopPromise = trackedStop
    return trackedStop
  }

  /**
   * Queues work for an upload. With `groupNumber` (a 1-based storage part
   * number), only that complete ten-frame group is compacted; without it the
   * upload gets a full pass (finish, cross-process resume).
   */
  wake(uploadDbId: number, groupNumber?: number): void {
    if (!Number.isSafeInteger(uploadDbId) || uploadDbId < 1) return
    const queued = this.#queued.get(uploadDbId)
    if (groupNumber === undefined || !Number.isSafeInteger(groupNumber) || groupNumber < 1) {
      this.#queued.set(uploadDbId, "full")
    } else if (queued === undefined) {
      this.#queued.set(uploadDbId, new Set([groupNumber]))
    } else if (queued !== "full") {
      queued.add(groupNumber)
    }
    this.#backoff.reset()
    if (this.#started) this.#pump()
  }

  cancel(uploadDbId: number): void {
    this.#queued.delete(uploadDbId)
    this.#forgetUpload(uploadDbId)
    this.#claimControllers.get(uploadDbId)?.abort(new UploadOwnershipLostError())
  }

  /**
   * Aborts the upload's multipart session. The object at the same key (a completed session, or a
   * single-group PUT a crash left before publication) is removed by the finalizer's
   * discardPublication, which both callers, cancel and expiry cleanup, run next.
   */
  async discardStorage(upload: InlineUploadRecord, signal?: AbortSignal): Promise<void> {
    if (!upload.storageUploadId || !upload.resultFileUniqueId) return
    await this.multipartStore.abort(storageKeyFor(upload), upload.storageUploadId, signal)
  }

  #pump(): void {
    while (this.#started && this.#active < this.#concurrency) {
      const uploadDbId = Array.from(this.#queued.keys()).find((id) => !this.#activeUploads.has(id))
      if (uploadDbId === undefined) break
      const queued = this.#queued.get(uploadDbId)!
      this.#queued.delete(uploadDbId)
      this.#track(uploadDbId, queued === "full"
        ? () => this.#runUpload(uploadDbId)
        : () => this.#runGroups(uploadDbId, [...queued]))
    }
  }

  /**
   * Finalizes a small upload inside its FINISH_UPLOAD request when this process
   * still holds every group in memory. Returns `complete` when published within
   * the timeout, `running` when this process claimed the work and it continues as
   * an ordinary worker task (no wake is needed), and `processing` when nothing
   * was claimed here. `stored` is a `storeEarly` write of this upload's bytes; when
   * it resolves true the final object is not written again.
   */
  async processNow(
    upload: { id: number; partCount: number; kind: InlineUploadRecord["kind"]; storageFormat?: string | null },
    signal?: AbortSignal,
    stored?: Promise<boolean>,
  ): Promise<"complete" | "running" | "processing"> {
    // A `blocks_v1` block write the last part started may still hold the upload; it ends shortly.
    if (upload.storageFormat === BLOCKS_STORAGE_FORMAT) await this.#settleTask(upload.id, signal)
    if (!this.#started || this.#activeUploads.has(upload.id) || !this.#holdsInMemory(upload)) return "processing"
    const claim = await this.#claim(() => this.repository.claimProcessing(upload.id))
    if (!claim) return "processing"
    if (this.#activeUploads.has(upload.id)) {
      await this.repository.releaseProcessingClaim({ uploadDbId: claim.upload.id, lockToken: claim.lockToken })
        .catch(() => false)
      return "processing"
    }
    this.#queued.delete(upload.id)
    let published = false
    const task = this.#track(upload.id, async () => { published = await this.#processClaim(claim, stored) })
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    await Promise.race([
      task,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, this.#inlineFinishTimeoutMs)
        onAbort = resolve
        signal?.addEventListener("abort", onAbort, { once: true })
        // The request may have gone while the claim was in flight; an aborted signal never fires.
        if (signal?.aborted) resolve()
      }),
    ])
    if (timer !== undefined) clearTimeout(timer)
    if (onAbort) signal?.removeEventListener("abort", onAbort)
    return published ? "complete" : "running"
  }

  /**
   * Writes a whole single-group upload to its final key before it is finished, so the write
   * overlaps staging; pass the result to `processNow`. Resolves false, never rejects, when the
   * upload does not qualify or the write failed, and the worker writes it as usual. The write is
   * not fenced: a claim given it waits for it before any cleanup, and a key that lands after
   * another process's cleanup (a cancel sent after a retried create, a claim by its poll) is
   * removed with the row at expiry, which is why an upload near expiry does not qualify.
   */
  async storeEarly(upload: InlineUploadRecord, bytes: Uint8Array, signal?: AbortSignal): Promise<boolean> {
    const latestStart = Math.min(upload.expiresAt.getTime(), upload.hardExpiresAt.getTime()) -
      EARLY_STORE_EXPIRY_MARGIN_MS
    // Only `processNow` here can use the write, and it needs a running worker.
    if (!this.#started || Date.now() >= latestStart || !this.multipartStore.put || upload.status !== "uploading" ||
        upload.storageFormat !== IDENTITY_STORAGE_FORMAT || upload.storageUploadId ||
        upload.partCount === null || upload.partCount > STORAGE_FRAMES_PER_PART ||
        BigInt(bytes.byteLength) !== upload.byteCount || !upload.sha256 ||
        !sameBytes(createHash("sha256").update(bytes).digest(), upload.sha256)) return false
    try {
      await this.multipartStore.put({
        key: storageKeyFor(upload),
        bytes,
        contentType: upload.mimeType,
        signal,
      })
      this.finalizer.warmPhotoSizes?.(upload, bytes)
      return true
    } catch (error) {
      if (!signal?.aborted) log.warn("Native upload early store failed", { error, uploadDbId: upload.id })
      return false
    }
  }

  /** Claims through `take`, noting when the claim was requested. */
  async #claim(
    take: () => Promise<InlineUploadProcessingClaim | undefined>,
  ): Promise<InlineUploadProcessingClaim | undefined> {
    const requestedAt = performance.now()
    const claim = await take()
    if (claim) this.#claimRequestedAt.set(claim, requestedAt)
    return claim
  }

  /** Every group is either already in the running digest or fully buffered; photos need every frame. */
  #holdsInMemory(upload: {
    id: number
    partCount: number
    kind: InlineUploadRecord["kind"]
    storageFormat?: string | null
  }): boolean {
    // A `blocks_v1` upload is processing only once all its bytes are stored.
    if (upload.storageFormat === BLOCKS_STORAGE_FORMAT) return true
    if (bufferedPublicationNeedsBytes(upload.kind)) {
      return this.#groupBuffer.hasAll(upload.id, 0, upload.partCount)
    }
    const digest = this.#digests.get(upload.id)
    if (digest?.incomplete) return false
    return storagePartGeometry(upload.partCount).every((group) =>
      (digest !== undefined && group.partNumber < digest.nextGroup) ||
      this.#groupBuffer.hasAll(upload.id, group.firstFrameIndex, group.frameCount))
  }

  #forgetUpload(uploadDbId: number): void {
    this.#groupBuffer.drop(uploadDbId)
    this.#blockBuffer.drop(uploadDbId)
    this.#digests.delete(uploadDbId)
  }

  #digestFor(upload: InlineUploadRecord): RunningDigest | undefined {
    if (upload.storageFormat !== IDENTITY_STORAGE_FORMAT) return undefined
    let digest = this.#digests.get(upload.id)
    if (!digest) {
      digest = { hash: createHash("sha256"), nextGroup: 1, pending: new Map(), incomplete: false }
      this.#digests.set(upload.id, digest)
      while (this.#digests.size > MAX_RUNNING_DIGESTS) {
        const oldest = this.#digests.keys().next().value
        if (oldest === undefined) break
        this.#digests.delete(oldest)
      }
    }
    return digest
  }

  #feedDigest(upload: InlineUploadRecord, partNumber: number, bytes: Uint8Array): void {
    const digest = this.#digestFor(upload)
    if (!digest || digest.incomplete || partNumber < digest.nextGroup) return
    if (partNumber > digest.nextGroup) {
      digest.pending.set(partNumber, bytes)
      if (digest.pending.size > this.#concurrency) {
        digest.incomplete = true
        digest.pending.clear()
      }
      return
    }
    digest.hash.update(bytes)
    digest.nextGroup += 1
    for (let next = digest.pending.get(digest.nextGroup); next; next = digest.pending.get(digest.nextGroup)) {
      digest.pending.delete(digest.nextGroup)
      digest.hash.update(next)
      digest.nextGroup += 1
    }
  }

  #track(uploadDbId: number, run: () => Promise<void>): Promise<void> {
    this.#active += 1
    this.#activeUploads.add(uploadDbId)
    // Worker statements and storage operations count toward this process's
    // open trace for the upload, when it received the parts.
    const trace = transferTraces.get(uploadTraceKey(uploadDbId))
    const task = trace ? withTransferCounters(trace.counters, run) : run()
    const observed: Promise<void> = task.catch((error) => {
      if (!this.#abort.signal.aborted) log.error("Native upload worker task failed", { error })
    }).finally(() => {
      this.#active -= 1
      this.#activeUploads.delete(uploadDbId)
      if (this.#uploadTasks.get(uploadDbId) === observed) this.#uploadTasks.delete(uploadDbId)
      this.#tasks.delete(observed)
      this.#pump()
    })
    this.#uploadTasks.set(uploadDbId, observed)
    this.#tasks.add(observed)
    return observed
  }

  #trackCleanup(uploadDbId: number, task: Promise<void>): void {
    const observed = task.catch((error) => {
      if (!this.#abort.signal.aborted) {
        log.warn("Native upload staging cleanup incomplete", { error, uploadDbId })
      }
    }).finally(() => {
      this.#cleanupTasks.delete(observed)
    })
    this.#cleanupTasks.add(observed)
  }

  #requestPoll(): void {
    if (!this.#started || this.#pollPromise) return
    this.#pollPromise = this.#poll().finally(() => { this.#pollPromise = undefined })
  }

  #requestCleanup(): void {
    const now = Date.now()
    if (!this.#started || this.#cleanupPromise ||
        now - this.#lastCleanupStartedAt < this.#expiryCleanupIntervalMs) return
    this.#lastCleanupStartedAt = now
    this.#cleanupPromise = this.#cleanupExpired(this.#abort.signal)
      .catch((error) => {
        if (!this.#abort.signal.aborted) log.warn("Expired native upload cleanup failed", { error })
      })
      .finally(() => { this.#cleanupPromise = undefined })
  }

  async #cleanupExpired(signal: AbortSignal): Promise<void> {
    const expired = await this.repository.listExpired(EXPIRY_CLEANUP_BATCH_SIZE)
    let cleaned = 0
    for (const candidate of expired) {
      throwIfAborted(signal)
      const claim = await this.repository.claimExpiredCleanup(candidate.id)
      if (!claim) continue
      try {
        throwIfAborted(signal)
        this.#forgetUpload(claim.upload.id)
        const parts = await this.repository.parts(claim.upload.id)
        throwIfAborted(signal)
        await this.#removeStaging({ upload: claim.upload, parts, storageParts: [] }, signal)
        await this.discardStorage(claim.upload, signal)
        if (claim.upload.status !== "complete") {
          await this.finalizer.discardPublication(claim.upload)
        }
      } catch (error) {
        await this.repository.releaseCleanupClaim(claim.upload.id, claim.cleanupToken).catch(() => false)
        if (signal.aborted) throw error
        if (!signal.aborted) {
          log.warn("Expired native upload storage cleanup incomplete", {
            error,
            uploadDbId: claim.upload.id,
          })
        }
        continue
      }
      if (await this.repository.removeCleanupClaim(claim.upload.id, claim.cleanupToken)) cleaned += 1
    }
    if (expired.length > 0) {
      log.info("Expired native upload cleanup", { candidates: expired.length, cleaned })
    }
  }

  async #poll(): Promise<void> {
    let claimed = false
    try {
      this.#pump()
      while (this.#started && this.#active < this.#concurrency) {
        const claim = await this.#claim(() => this.repository.claimProcessing())
        if (!claim) break
        claimed = true
        if (this.#activeUploads.has(claim.upload.id)) {
          await this.repository.releaseProcessingClaim({
            uploadDbId: claim.upload.id,
            lockToken: claim.lockToken,
          })
          this.#queued.set(claim.upload.id, "full")
          break
        }
        if (!this.#started) {
          await this.repository.releaseProcessingClaim({
            uploadDbId: claim.upload.id,
            lockToken: claim.lockToken,
          })
          break
        }
        this.#track(claim.upload.id, async () => { await this.#processClaim(claim) })
      }
    } catch (error) {
      if (!this.#abort.signal.aborted) log.warn("Native upload worker poll failed", { error })
    } finally {
      this.#backoff.observe(claimed)
    }
  }

  async #runUpload(uploadDbId: number): Promise<void> {
    throwIfAborted(this.#abort.signal)
    const work = await this.repository.getStorageWork(uploadDbId)
    if (!this.#started || this.#abort.signal.aborted) return
    if (!work) return
    if (work.upload.status === "processing") {
      const claim = await this.#claim(() => this.repository.claimProcessing(uploadDbId))
      if (!claim) return
      if (!this.#started || this.#abort.signal.aborted) {
        await this.repository.releaseProcessingClaim({
          uploadDbId: claim.upload.id,
          lockToken: claim.lockToken,
        }).catch(() => false)
        return
      }
      await this.#processClaim(claim)
      return
    }
    if (work.upload.storageFormat) {
      const claim = await this.#claim(() => this.repository.claimUploadingCompaction(uploadDbId))
      if (!claim) return
      await this.#processUploadingClaim(claim)
    }
  }

  /**
   * Compacts complete groups announced by part acceptance. Claims directly,
   * skipping the storage-work read; a finished or concurrently claimed upload
   * is left to the finish path, which compacts whatever remains.
   */
  async #runGroups(uploadDbId: number, groupNumbers: number[], attempt = 0): Promise<void> {
    throwIfAborted(this.#abort.signal)
    const claim = await this.#claim(() => this.repository.claimUploadingCompaction(uploadDbId))
    if (!claim) {
      if (attempt < GROUP_CLAIM_RETRIES && this.#started) {
        const retry = setTimeout(() => {
          if (!this.#started || this.#queued.get(uploadDbId) === "full") return
          if (this.#activeUploads.has(uploadDbId)) {
            for (const groupNumber of groupNumbers) this.wake(uploadDbId, groupNumber)
            return
          }
          this.#track(uploadDbId, () => this.#runGroups(uploadDbId, groupNumbers, attempt + 1))
        }, GROUP_CLAIM_RETRY_DELAY_MS * (attempt + 1))
        retry.unref?.()
      }
      return
    }
    if (!this.#started || this.#abort.signal.aborted) {
      await this.repository.releaseProcessingClaim({
        uploadDbId: claim.upload.id,
        lockToken: claim.lockToken,
      }).catch(() => false)
      return
    }
    await this.#processUploadingClaim(claim, groupNumbers)
  }

  #claimLease(claim: InlineUploadProcessingClaim) {
    const controller = new AbortController()
    this.#claimControllers.set(claim.upload.id, controller)
    const abortFromRoot = () => controller.abort(this.#abort.signal.reason)
    this.#abort.signal.addEventListener("abort", abortFromRoot, { once: true })
    if (this.#abort.signal.aborted) abortFromRoot()
    let heartbeatRenewal: Promise<void> | undefined
    let leaseLost = false
    let confirmedAt = this.#claimRequestedAt.get(claim)
    const confirm = async (renewNow: boolean): Promise<void> => {
      throwIfAborted(controller.signal)
      // The database starts or extends the lease no earlier than our request, so one confirmed
      // moments ago is still ours unless the upload was canceled, which the conditional publish
      // and the next heartbeat both catch. The heartbeat always renews; it keeps the lease alive.
      if (!renewNow && !leaseLost && confirmedAt !== undefined &&
          performance.now() - confirmedAt < this.#freshLeaseMs) return
      const requestedAt = performance.now()
      let renewed = false
      if (!leaseLost) {
        renewed = await this.repository.renew({
          uploadDbId: claim.upload.id,
          lockToken: claim.lockToken,
        }, AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(this.#leaseRenewTimeoutMs),
        ])).catch(() => false)
      }
      if (!renewed) {
        leaseLost = true
        controller.abort(new UploadOwnershipLostError())
        throw new UploadOwnershipLostError()
      }
      confirmedAt = Math.max(confirmedAt ?? requestedAt, requestedAt)
    }
    const assertOwnership = (): Promise<void> => confirm(false)
    const heartbeat = setInterval(() => {
      if (heartbeatRenewal || controller.signal.aborted) return
      heartbeatRenewal = confirm(true).catch((error) => {
        leaseLost = true
        controller.abort(error)
      }).finally(() => { heartbeatRenewal = undefined })
    }, LEASE_RENEW_INTERVAL_MS)
    return {
      assertOwnership,
      controller,
      dispose: async () => {
        clearInterval(heartbeat)
        await heartbeatRenewal?.catch(() => {})
        this.#abort.signal.removeEventListener("abort", abortFromRoot)
        if (this.#claimControllers.get(claim.upload.id) === controller) this.#claimControllers.delete(claim.upload.id)
      },
    }
  }

  async #processUploadingClaim(claim: InlineUploadProcessingClaim, onlyGroups?: readonly number[]): Promise<void> {
    const lease = this.#claimLease(claim)
    try {
      await lease.assertOwnership()
      await this.#compact(claim, false, lease.controller.signal, claim.lockToken, onlyGroups)
    } catch (error) {
      await this.#discardCanceledWork(claim.upload.id)
      if (!(error instanceof MultipartUploadNotFoundError) &&
          !(error instanceof UploadOwnershipLostError) &&
          !this.#abort.signal.aborted && !lease.controller.signal.aborted) {
        log.warn("Native upload opportunistic compaction failed", {
          error,
          uploadDbId: claim.upload.id,
        })
      }
    } finally {
      await lease.dispose()
      await this.repository.releaseProcessingClaim({
        uploadDbId: claim.upload.id,
        lockToken: claim.lockToken,
      }).catch(() => false)
    }
  }

  /** Returns true when this call published the upload. */
  async #processClaim(claim: InlineUploadProcessingClaim, stored?: Promise<boolean>): Promise<boolean> {
    if (!this.#started || this.#abort.signal.aborted) {
      await this.repository.releaseProcessingClaim({
        uploadDbId: claim.upload.id,
        lockToken: claim.lockToken,
      }).catch(() => false)
      return false
    }
    const startedAt = Date.now()
    const lease = this.#claimLease(claim)
    const { assertOwnership, controller } = lease
    let terminalWorkPromise: Promise<InlineUploadStorageWork> | undefined
    const terminalWork = (): Promise<InlineUploadStorageWork> =>
      terminalWorkPromise ??= this.repository.getStorageWork(claim.upload.id)
        .then((work) => work ?? claim)
        .catch(() => claim)

    try {
      const thumbnailPhotoId = claim.upload.thumbnailFileUniqueId
        ? await this.repository.completedPhotoId(claim.upload.thumbnailFileUniqueId, ownerFor(claim.upload))
        : undefined
      if (claim.upload.thumbnailFileUniqueId && !thumbnailPhotoId) throw new UploadInvalidMediaError()

      let publication
      const blocks = claim.upload.storageFormat === BLOCKS_STORAGE_FORMAT
      const singleGroupFrames = claim.upload.storageFormat && !blocks
        ? await this.#singleGroupFrames(claim, controller.signal)
        : undefined
      if (blocks) {
        publication = await this.#prepareBlocks(claim, thumbnailPhotoId, assertOwnership, controller.signal)
      } else if (!claim.upload.storageFormat) {
        publication = await this.finalizer.preparePublication({
          upload: claim.upload,
          parts: claim.parts,
          thumbnailPhotoId,
          assertOwnership,
          signal: controller.signal,
        })
      } else if (singleGroupFrames) {
        // Verified above; the digest and frames are already proven. The object write and the media
        // work need only those bytes, so they run together; both finish before anything else.
        this.#digests.delete(claim.upload.id)
        ;[, publication] = await settleBoth(
          this.#storeSingleGroup(claim, singleGroupFrames, controller.signal, assertOwnership, stored),
          this.finalizer.prepareBufferedPublication({
            upload: claim.upload,
            frames: bufferedPublicationNeedsBytes(claim.upload.kind) ? singleGroupFrames.frames : undefined,
            thumbnailPhotoId,
            assertOwnership,
            signal: controller.signal,
          }),
        )
      } else {
        let work: InlineUploadStorageWork = claim
        let resetCount = 0
        while (true) {
          try {
            work = await this.#compact(work, true, controller.signal, claim.lockToken)
            await this.#completeStorage(work, controller.signal, assertOwnership)
            break
          } catch (error) {
            if (!(error instanceof MultipartUploadNotFoundError) ||
                !work.upload.storageUploadId || resetCount++ >= 1) throw error
            const staleStorageUploadId = work.upload.storageUploadId
            if (!await this.repository.resetStorageSession({
              uploadDbId: work.upload.id,
              storageUploadId: staleStorageUploadId,
              lockToken: claim.lockToken,
            })) throw new UploadOwnershipLostError()
            await this.multipartStore.abort(
              storageKeyFor(work.upload),
              staleStorageUploadId,
              controller.signal,
            ).catch((abortError) => {
              if (!controller.signal.aborted) {
                log.warn("Native upload stale multipart session cleanup incomplete", {
                  error: abortError,
                  uploadDbId: work.upload.id,
                })
              }
            })
            work = { ...work, upload: { ...work.upload, storageUploadId: null }, storageParts: [] }
          }
        }
        publication = await this.#prepareStoredWork(work, thumbnailPhotoId, assertOwnership, controller.signal)
      }

      await assertOwnership()
      const completed = await this.repository.publishComplete({
        uploadDbId: claim.upload.id,
        lockToken: claim.lockToken,
        publication,
      })
      if (!completed) throw new UploadOwnershipLostError()
      this.#forgetUpload(claim.upload.id)
      transferTraces.finish(uploadTraceKey(claim.upload.id), "complete")
      log.info("UPLOAD_TRACE phase=worker_complete", {
        uploadDbId: claim.upload.id,
        kind: claim.upload.kind,
        logicalPartCount: claim.parts.length,
        storagePartCount: Math.ceil((claim.upload.partCount ?? 0) / STORAGE_FRAMES_PER_PART),
        attempt: claim.upload.attempts + 1,
        elapsedMs: Date.now() - startedAt,
      })
      this.#trackCleanup(
        claim.upload.id,
        this.#removeStaging(claim, this.#abort.signal),
      )
      return true
    } catch (error) {
      // An early write still running would land after the cleanup below. Shutdown only releases
      // the claim, so it does not wait (the request stops the write when it ends).
      if (!this.#abort.signal.aborted) await stored
      // Cancellation may have happened on another process or just before
      // shutdown. Clean a late object write before taking the shutdown path.
      if (await this.#discardCanceledWork(claim.upload.id)) return false
      if (controller.signal.aborted && this.#abort.signal.aborted) {
        await this.repository.releaseProcessingClaim({
          uploadDbId: claim.upload.id,
          lockToken: claim.lockToken,
        }).catch(() => false)
        return false
      }
      if (error instanceof UploadOwnershipLostError) return false
      if (error instanceof UploadIntegrityError || error instanceof MultipartIntegrityError) {
        const cleanupWork = await terminalWork()
        const failed = await this.repository.fail({
          uploadDbId: claim.upload.id,
          lockToken: claim.lockToken,
          code: "integrity",
          retryable: false,
        })
        if (failed) {
          this.#forgetUpload(claim.upload.id)
          transferTraces.finish(uploadTraceKey(claim.upload.id), "failed")
          await this.#discardTerminalStorage(cleanupWork, controller.signal)
        }
        return false
      }
      if (error instanceof UploadInvalidMediaError ||
          (error instanceof InlineError && error.code === 400)) {
        const cleanupWork = await terminalWork()
        const failed = await this.repository.fail({
          uploadDbId: claim.upload.id,
          lockToken: claim.lockToken,
          code: "invalid_media",
          retryable: false,
        })
        if (failed) {
          this.#forgetUpload(claim.upload.id)
          transferTraces.finish(uploadTraceKey(claim.upload.id), "failed")
          await this.#discardTerminalStorage(cleanupWork, controller.signal)
        }
        return false
      }
      if (error instanceof InlineUploadPublicationConflictError) {
        const cleanupWork = await terminalWork()
        const failed = await this.repository.fail({
          uploadDbId: claim.upload.id,
          lockToken: claim.lockToken,
          code: "publication_conflict",
          retryable: false,
        })
        if (failed) {
          this.#forgetUpload(claim.upload.id)
          transferTraces.finish(uploadTraceKey(claim.upload.id), "failed")
          await this.#discardTerminalStorage(cleanupWork, controller.signal)
        }
        return false
      }
      if (claim.upload.attempts + 1 >= MAX_PROCESSING_ATTEMPTS) {
        const cleanupWork = await terminalWork()
        const failed = await this.repository.fail({
          uploadDbId: claim.upload.id,
          lockToken: claim.lockToken,
          code: error instanceof MultipartStorageUnavailableError ||
            error instanceof UploadPartStorageUnavailableError ? "storage" : "processing",
          retryable: true,
        })
        if (failed) {
          this.#forgetUpload(claim.upload.id)
          transferTraces.finish(uploadTraceKey(claim.upload.id), "failed")
          await this.#discardTerminalStorage(cleanupWork, controller.signal)
        }
        return false
      }
      const exponentialMs = Math.min(30_000, 500 * 2 ** claim.upload.attempts)
      const retryMs = Math.round(exponentialMs * (0.75 + this.#random() * 0.5))
      const scheduled = await this.repository.scheduleProcessingRetry({
        uploadDbId: claim.upload.id,
        lockToken: claim.lockToken,
        retryDelayMs: retryMs,
      })
      if (!scheduled) return false
      log.warn("Native upload finalization scheduled for retry", {
        error,
        uploadDbId: claim.upload.id,
        attempt: claim.upload.attempts + 1,
        retryMs,
      })
    } finally {
      await lease.dispose()
    }
    return false
  }

  async #compact(
    initialWork: InlineUploadStorageWork,
    includeTail: boolean,
    signal: AbortSignal,
    lockToken?: Uint8Array,
    onlyGroups?: readonly number[],
  ): Promise<InlineUploadStorageWork> {
    throwIfAborted(signal)
    if (initialWork.upload.storageFormat === BLOCKS_STORAGE_FORMAT) {
      return await this.#storeBlocks(initialWork, signal, lockToken, onlyGroups)
    }
    const partCount = legacyPartCount(initialWork.upload)
    // A single-group upload is stored by finish with one PUT; a session opened early would force multipart.
    if (!includeTail && partCount <= STORAGE_FRAMES_PER_PART) return initialWork
    const codec = storageCodecFor(initialWork.upload.storageFormat)
    if (!codec) throw new UploadIntegrityError()
    const sourceByIndex = new Map(initialWork.parts.map((part) => [part.partIndex, part]))
    const readyGroups: number[] = []
    const selectedGroups = onlyGroups ? new Set(onlyGroups) : undefined
    for (const geometry of storagePartGeometry(partCount)) {
      if (!includeTail && geometry.frameCount < STORAGE_FRAMES_PER_PART) continue
      if (selectedGroups && !selectedGroups.has(geometry.partNumber)) continue
      if (Array.from({ length: geometry.frameCount }, (_, offset) =>
        sourceByIndex.has(geometry.firstFrameIndex + offset)).every(Boolean)) {
        readyGroups.push(geometry.partNumber)
      }
    }
    if (readyGroups.length === 0) return initialWork

    const key = storageKeyFor(initialWork.upload)
    const storageUploadId = await this.#storageSession(initialWork, signal, lockToken)

    const existing = new Map(initialWork.storageParts
      .filter((part) => part.storageUploadId === storageUploadId)
      .map((part) => [part.partNumber, part]))
    const digest = this.#digestFor(initialWork.upload)
    if (digest && !digest.incomplete) {
      // Groups recorded without this process hashing them can never join the digest.
      for (const partNumber of existing.keys()) {
        if (partNumber >= digest.nextGroup && !digest.pending.has(partNumber)) {
          digest.incomplete = true
          digest.pending.clear()
          break
        }
      }
    }
    // Photos keep their frames buffered for content validation at publication.
    const retainFrames = bufferedPublicationNeedsBytes(initialWork.upload.kind)
    const missing = readyGroups.filter((partNumber) => !existing.has(partNumber))
    await mapConcurrent(missing, this.#concurrency, async (partNumber, groupSignal) => {
      throwIfAborted(groupSignal)
      const start = (partNumber - 1) * STORAGE_FRAMES_PER_PART
      const end = Math.min(start + STORAGE_FRAMES_PER_PART, partCount)
      const frames = Array.from({ length: end - start }, (_, offset) => sourceByIndex.get(start + offset)!)
      const buffered = retainFrames
        ? this.#groupBuffer.peekGroup(initialWork.upload.id, start, frames.length)
        : this.#groupBuffer.takeGroup(initialWork.upload.id, start, frames.length)
      const chunks: Uint8Array[] = buffered ?? Array.from({ length: frames.length })
      if (buffered) {
        frames.forEach((part, index) => {
          const bytes = buffered[index]!
          if (bytes.byteLength !== part.storedByteCount ||
              !sameBytes(createHash("sha256").update(bytes).digest(), part.storedSha256)) {
            throw new UploadIntegrityError()
          }
        })
      } else await mapConcurrent(frames.map((part, index) => ({ part, index })), STAGING_READ_CONCURRENCY, async ({ part, index }, readSignal) => {
        const bytes = await this.partStore.read(part.objectKey, part.storedByteCount, readSignal)
          .catch((error) => {
            if (error instanceof FileByteLengthError) throw new UploadIntegrityError()
            throw error
          })
        if (bytes.byteLength !== part.storedByteCount ||
            !sameBytes(createHash("sha256").update(bytes).digest(), part.storedSha256)) {
          throw new UploadIntegrityError()
        }
        chunks[index] = bytes
      }, groupSignal)
      const bytes = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)))
      const storedSha256 = createHash("sha256").update(bytes).digest()
      const uploaded = await this.multipartStore.uploadPart({
        key,
        uploadId: storageUploadId,
        partNumber,
        bytes,
        signal: groupSignal,
      })
      const recorded = await this.repository.recordStoragePart({
        uploadDbId: initialWork.upload.id,
        storageUploadId,
        partNumber,
        storedByteCount: bytes.byteLength,
        storedSha256,
        etag: uploaded.etag,
        lockToken,
      })
      if (recorded === "stale") throw new UploadOwnershipLostError()
      this.#feedDigest(initialWork.upload, partNumber, bytes)
    }, signal)

    // A group pass only needed its own groups recorded; recordStoragePart fenced ownership.
    if (onlyGroups) return initialWork
    const refreshed = await this.repository.getStorageWork(initialWork.upload.id)
    if (!refreshed || refreshed.upload.storageUploadId !== storageUploadId) throw new UploadOwnershipLostError()
    return refreshed
  }

  /** The upload's multipart session, created and installed when it has none. */
  async #storageSession(
    work: InlineUploadStorageWork,
    signal: AbortSignal,
    lockToken: Uint8Array | undefined,
  ): Promise<string> {
    const initialWork = work
    let storageUploadId: string | undefined = initialWork.upload.storageUploadId ?? undefined
    const key = storageKeyFor(initialWork.upload)
    if (!storageUploadId) {
      const created = await this.multipartStore.create(key, initialWork.upload.mimeType, signal)
      let installed: { installed: boolean; storageUploadId?: string }
      try {
        installed = await this.repository.installStorageSession({
          uploadDbId: initialWork.upload.id,
          expectedStorageUploadId: null,
          storageUploadId: created,
          lockToken,
        })
      } catch (cause) {
        // The provider create precedes the DB manifest write. If the commit
        // response is lost, reconcile before deciding whether this session is
        // owned or safe to abort. DB unavailability leaves it for the bucket's
        // incomplete-multipart lifecycle rather than risking a committed owner.
        let reconciled: InlineUploadStorageWork | undefined
        try {
          reconciled = await this.repository.getStorageWork(initialWork.upload.id)
        } catch {
          throw cause
        }
        if (reconciled?.upload.storageUploadId === created) {
          installed = { installed: true, storageUploadId: created }
        } else {
          await this.multipartStore.abort(key, created, signal).catch(() => {})
          throw cause
        }
      }
      if (!installed.installed) await this.multipartStore.abort(key, created, signal).catch(() => {})
      storageUploadId = installed.storageUploadId
      if (!storageUploadId) throw new UploadOwnershipLostError()
    }
    return storageUploadId
  }

  /**
   * Writes the `blocks_v1` blocks this process holds in full, each once, straight into the final
   * object. A file of one block, size known, is one PutObject at its final key; any other block is
   * a part of the object's multipart session. A block whose parts are not all held here (another
   * machine got some, or they were dropped) waits: the finish reports those parts missing and the
   * client resends them. Until the size is known, only whole blocks are written.
   */
  async #storeBlocks(
    work: InlineUploadStorageWork,
    signal: AbortSignal,
    lockToken: Uint8Array | undefined,
    onlyGroups?: readonly number[],
  ): Promise<InlineUploadStorageWork> {
    const upload = work.upload
    const known = upload.partCount !== null && upload.byteCount !== null
    const partLimit = upload.partCount ?? inlineUploadMaximumPartCount(upload.kind as InlineUploadKind)
    const stored = new Set(upload.acceptedParts)
    const selected = onlyGroups ? new Set(onlyGroups) : undefined
    const ready: { partNumber: number; first: number; count: number }[] = []
    for (const group of storagePartGeometry(partLimit)) {
      if (selected && !selected.has(group.partNumber)) continue
      // Unknown size: a short group may be the file's last; it waits for the size.
      if (!known && group.frameCount < STORAGE_FRAMES_PER_PART) continue
      if (stored.has(group.firstFrameIndex)) continue
      const held = this.#blockBuffer.peek(upload.id, group.firstFrameIndex, group.frameCount)
      if (!held) continue
      // Unknown size: a whole group may still end with the short last part, which the size proves.
      if (!known && held.some((part) => part.bytes.byteLength !== upload.partSize)) continue
      ready.push({ partNumber: group.partNumber, first: group.firstFrameIndex, count: group.frameCount })
    }
    if (ready.length === 0) return work
    // A one-block photo keeps its bytes for content validation at publication; a larger one is
    // read back then, so its blocks don't count against the upload's hold in the buffer.
    const retain = bufferedPublicationNeedsBytes(upload.kind) && known && upload.partCount! <= STORAGE_FRAMES_PER_PART
    const key = storageKeyFor(upload)
    const wholeObject = known && upload.partCount! <= STORAGE_FRAMES_PER_PART && !upload.storageUploadId &&
      work.storageParts.length === 0 && this.multipartStore.put !== undefined
    if (wholeObject) {
      const block = ready[0]!
      const held = this.#blockBuffer.peek(upload.id, block.first, block.count)!
      const bytes = Buffer.concat(held.map((part) => Buffer.from(part.bytes)))
      if (BigInt(bytes.byteLength) !== upload.byteCount) throw new UploadIntegrityError()
      const put = await this.multipartStore.put!({ key, bytes, contentType: upload.mimeType, signal })
      const recorded = await this.repository.recordStoragePart({
        uploadDbId: upload.id,
        storageUploadId: WHOLE_OBJECT_STORAGE_UPLOAD_ID,
        partNumber: 1,
        storedByteCount: bytes.byteLength,
        storedSha256: createHash("sha256").update(bytes).digest(),
        partHashes: Buffer.concat(held.map((part) => Buffer.from(part.sha256))),
        etag: put.etag,
        lockToken,
      })
      if (recorded === "stale") throw new UploadOwnershipLostError()
      if (!retain) this.#blockBuffer.release(upload.id, block.first, block.count)
      // Every byte of the photo is here before its finish: its smaller sizes start now.
      if (known) this.finalizer.warmPhotoSizes?.(upload, bytes)
      return work
    }
    const storageUploadId = await this.#storageSession(work, signal, lockToken)
    await mapConcurrent(ready, this.#concurrency, async (block, blockSignal) => {
      throwIfAborted(blockSignal)
      const held = this.#blockBuffer.peek(upload.id, block.first, block.count)
      if (!held) return
      const bytes = Buffer.concat(held.map((part) => Buffer.from(part.bytes)))
      const uploaded = await this.multipartStore.uploadPart({
        key,
        uploadId: storageUploadId,
        partNumber: block.partNumber,
        bytes,
        signal: blockSignal,
      })
      const recorded = await this.repository.recordStoragePart({
        uploadDbId: upload.id,
        storageUploadId,
        partNumber: block.partNumber,
        storedByteCount: bytes.byteLength,
        storedSha256: createHash("sha256").update(bytes).digest(),
        partHashes: Buffer.concat(held.map((part) => Buffer.from(part.sha256))),
        etag: uploaded.etag,
        lockToken,
      })
      if (recorded === "stale") throw new UploadOwnershipLostError()
      if (!retain) this.#blockBuffer.release(upload.id, block.first, block.count)
    }, signal)
    return work
  }

  /**
   * Writes every block of a `blocks_v1` upload this process holds in full, for a finish that is
   * about to check whether all bytes are stored. Takes the upload's compaction claim, waiting
   * briefly for a block write already running here or on another machine.
   */
  async flush(uploadDbId: number, signal?: AbortSignal): Promise<void> {
    for (let attempt = 0; attempt < FLUSH_CLAIM_ATTEMPTS; attempt++) {
      if (signal?.aborted || !this.#started) return
      await this.#settleTask(uploadDbId, signal)
      const claim = await this.#claim(() => this.repository.claimUploadingCompaction(uploadDbId))
      if (claim) {
        if (claim.upload.storageFormat !== BLOCKS_STORAGE_FORMAT) {
          await this.repository.releaseProcessingClaim({ uploadDbId, lockToken: claim.lockToken }).catch(() => false)
          return
        }
        await this.#processUploadingClaim(claim)
        return
      }
      await new Promise((resolve) => setTimeout(resolve, FLUSH_CLAIM_RETRY_DELAY_MS * (attempt + 1)))
    }
  }

  /** Waits, bounded, for this process's running task of the upload. */
  async #settleTask(uploadDbId: number, signal?: AbortSignal): Promise<void> {
    const task = this.#uploadTasks.get(uploadDbId)
    if (!task) return
    await Promise.race([
      task,
      Bun.sleep(TASK_SETTLE_TIMEOUT_MS),
      ...(signal ? [new Promise<void>((resolve) => {
        if (signal.aborted) resolve()
        signal.addEventListener("abort", () => resolve(), { once: true })
      })] : []),
    ])
  }

  /**
   * Proves a `blocks_v1` upload's object is complete (its blocks cover every part and the stored
   * object is exactly those blocks), then prepares its publication. The bytes were hashed per part
   * at receipt and the transport checked each message, so the object is read back only for photos
   * whose bytes this process no longer holds.
   */
  async #prepareBlocks(
    work: InlineUploadStorageWork,
    thumbnailPhotoId: number | undefined,
    assertOwnership: () => Promise<void>,
    signal: AbortSignal,
  ) {
    const upload = work.upload
    if (upload.partCount === null || upload.byteCount === null) throw new UploadIntegrityError()
    const covered = storedBlockParts(upload, work.storageParts)
    if (covered.length !== upload.partCount || covered.some((part, index) => part !== index)) {
      throw new UploadIntegrityError()
    }
    const whole = work.storageParts.find((part) => part.storageUploadId === WHOLE_OBJECT_STORAGE_UPLOAD_ID)
    if (whole) {
      await assertOwnership()
      const head = await this.multipartStore.head(storageKeyFor(upload), signal)
      if (!head || BigInt(head.byteCount) !== upload.byteCount || head.etag !== whole.etag) {
        throw new MultipartIntegrityError()
      }
    } else {
      const session = work.storageParts.filter((part) => part.storageUploadId === upload.storageUploadId)
      if (BigInt(session.reduce((total, part) => total + part.storedByteCount, 0)) !== upload.byteCount) {
        throw new UploadIntegrityError()
      }
      await this.#completeStorage({ ...work, storageParts: session }, signal, assertOwnership)
    }
    const needsBytes = bufferedPublicationNeedsBytes(upload.kind)
    const held = needsBytes ? this.#blockBuffer.peek(upload.id, 0, upload.partCount) : undefined
    if (!needsBytes || held) {
      return await this.finalizer.prepareBufferedPublication({
        upload,
        frames: held?.map((part) => part.bytes),
        thumbnailPhotoId,
        assertOwnership,
        signal,
      })
    }
    await assertOwnership()
    return await this.finalizer.prepareStoredPublication({
      upload,
      stream: await this.multipartStore.stream(storageKeyFor(upload), signal),
      thumbnailPhotoId,
      assertOwnership,
      signal,
    })
  }

  /**
   * An upload that fits in one storage group is written with a single PutObject. A multipart
   * session (create, upload part, complete and two HEAD checks, plus their manifest statements)
   * proves the same thing with five object-store calls, which dominated small-photo finish time.
   * Every frame is checked against its manifest digest, the whole body against the declared
   * file digest, and the PUT's MD5 ETag proves what was stored. Returns the verified frames and
   * body, or undefined to use multipart.
   */
  async #singleGroupFrames(
    work: InlineUploadStorageWork,
    signal: AbortSignal,
  ): Promise<{ frames: Uint8Array[]; bytes: Uint8Array } | undefined> {
    const upload = work.upload
    if (!this.multipartStore.put || upload.storageFormat !== IDENTITY_STORAGE_FORMAT ||
        legacyPartCount(upload) > STORAGE_FRAMES_PER_PART || upload.storageUploadId ||
        work.storageParts.length > 0) return undefined
    const frames = await this.#readFrames(work, signal)
    if (!frames) return undefined
    const bytes = Buffer.concat(frames)
    if (bytes.byteLength !== Number(upload.byteCount) ||
        !sameBytes(createHash("sha256").update(bytes).digest(), legacyDigest(upload))) {
      throw new UploadIntegrityError()
    }
    return { frames, bytes }
  }

  /** Writes a verified single-group body, unless `stored` reports that `storeEarly` wrote it. */
  async #storeSingleGroup(
    work: InlineUploadStorageWork,
    verified: { bytes: Uint8Array },
    signal: AbortSignal,
    assertOwnership: () => Promise<void>,
    stored: Promise<boolean> | undefined,
  ): Promise<void> {
    // `storeEarly` wrote these bytes: it checked them against the same declared digest.
    if (stored && await stored) return
    if (!this.multipartStore.put) throw new UploadIntegrityError()
    await assertOwnership()
    await this.multipartStore.put({
      key: storageKeyFor(work.upload),
      bytes: verified.bytes,
      contentType: work.upload.mimeType,
      signal,
    })
  }

  /**
   * Every frame of an upload in index order, from the group buffer or staging, each verified
   * against its manifest. Undefined when the manifest does not list every frame exactly once.
   */
  async #readFrames(work: InlineUploadStorageWork, signal: AbortSignal): Promise<Uint8Array[] | undefined> {
    const upload = work.upload
    const parts = [...work.parts].sort((left, right) => left.partIndex - right.partIndex)
    if (parts.length !== legacyPartCount(upload) ||
        parts.some((part, index) => part.partIndex !== index)) return undefined
    const buffered = this.#groupBuffer.peekGroup(upload.id, 0, parts.length)
    const frames: Uint8Array[] = buffered ?? Array.from({ length: parts.length })
    if (!buffered) {
      await mapConcurrent(parts.map((part, index) => ({ part, index })), STAGING_READ_CONCURRENCY,
        async ({ part, index }, readSignal) => {
          frames[index] = await this.partStore.read(part.objectKey, part.storedByteCount, readSignal)
            .catch((error) => {
              if (error instanceof FileByteLengthError) throw new UploadIntegrityError()
              throw error
            })
        }, signal)
    }
    parts.forEach((part, index) => {
      const frame = frames[index]!
      if (frame.byteLength !== part.storedByteCount ||
          !sameBytes(createHash("sha256").update(frame).digest(), part.storedSha256)) {
        throw new UploadIntegrityError()
      }
    })
    return frames
  }

  /** Completes the multipart object and proves it equals the recorded groups. */
  async #completeStorage(
    work: InlineUploadStorageWork,
    signal: AbortSignal,
    assertOwnership: () => Promise<void>,
  ): Promise<void> {
    const key = storageKeyFor(work.upload)
    const storageUploadId = work.upload.storageUploadId
    if (!storageUploadId) throw new UploadIntegrityError()
    const expectedCount = Math.ceil(legacyPartCount(work.upload) / STORAGE_FRAMES_PER_PART)
    if (work.storageParts.length !== expectedCount ||
        work.storageParts.some((part, index) => part.partNumber !== index + 1 ||
          part.storageUploadId !== storageUploadId)) throw new UploadIntegrityError()
    const parts: MultipartUploadedPart[] = work.storageParts.map((part) => ({
      etag: part.etag,
      partNumber: part.partNumber,
    }))
    const expectedByteCount = work.storageParts.reduce((total, part) => total + part.storedByteCount, 0)
    const expectedEtag = multipartEtag(parts)
    await assertOwnership()
    let head = await this.multipartStore.head(key, signal)
    if (!head) {
      await assertOwnership()
      const completed = await this.multipartStore.complete({ key, uploadId: storageUploadId, parts, signal })
      if (completed.etag !== expectedEtag) throw new MultipartIntegrityError()
      head = await this.multipartStore.head(key, signal)
    }
    if (!head || head.byteCount !== expectedByteCount || head.etag !== expectedEtag) {
      throw new MultipartIntegrityError()
    }
  }

  /**
   * The multipart ETag proves the stored object is the concatenation of the
   * recorded group bodies; each frame was checked against its manifest digest
   * at receipt and again before its group was uploaded. A running digest over
   * those same bodies in order is therefore the stored object's digest, and the
   * object need not be read back. Otherwise, read and verify it as before.
   */
  async #prepareStoredWork(
    work: InlineUploadStorageWork,
    thumbnailPhotoId: number | undefined,
    assertOwnership: () => Promise<void>,
    signal: AbortSignal,
  ) {
    const upload = work.upload
    const digest = this.#digests.get(upload.id)
    const partCount = legacyPartCount(upload)
    const groupCount = Math.ceil(partCount / STORAGE_FRAMES_PER_PART)
    if (digest && !digest.incomplete && digest.nextGroup === groupCount + 1) {
      this.#digests.delete(upload.id)
      if (!sameBytes(digest.hash.digest(), legacyDigest(upload))) throw new UploadIntegrityError()
      const needsBytes = bufferedPublicationNeedsBytes(upload.kind)
      const frames = needsBytes ? this.#groupBuffer.peekGroup(upload.id, 0, partCount) : undefined
      if (!needsBytes || frames) {
        return await this.finalizer.prepareBufferedPublication({
          upload,
          frames,
          thumbnailPhotoId,
          assertOwnership,
          signal,
        })
      }
    }
    const codec = storageCodecFor(upload.storageFormat)
    if (!codec) throw new UploadIntegrityError()
    await assertOwnership()
    const storedStream = await this.multipartStore.stream(storageKeyFor(upload), signal)
    return await this.finalizer.prepareStoredPublication({
      upload,
      stream: codec.decodeObject(storedStream, {
        uploadId: Uint8Array.from(upload.uploadId),
        logicalByteCount: upload.byteCount ?? 0n,
        logicalSha256: Uint8Array.from(legacyDigest(upload)),
        frames: work.parts.map((part) => ({
          uploadId: Uint8Array.from(upload.uploadId),
          partIndex: part.partIndex,
          logicalByteCount: part.byteCount,
          logicalSha256: part.sha256,
          storedByteCount: part.storedByteCount,
          storedSha256: part.storedSha256,
        })),
      }),
      thumbnailPhotoId,
      assertOwnership,
      signal,
    })
  }

  async #discardTerminalStorage(work: InlineUploadStorageWork, signal: AbortSignal): Promise<void> {
    const upload = work.upload
    if (upload.resultFileUniqueId) {
      const key = storageKeyFor(upload)
      if (upload.storageUploadId) {
        await this.multipartStore.abort(key, upload.storageUploadId, signal).catch(() => {})
      }
      await this.multipartStore.remove(key, signal).catch(() => {})
    }
    await this.#removeStaging(work, signal).catch(() => {})
  }

  async #discardCanceledWork(uploadDbId: number): Promise<boolean> {
    const work = await this.repository.getCanceledStorageWork(uploadDbId).catch(() => undefined)
    if (work?.upload.status !== "canceled" || work.upload.resultMediaId !== null) return false
    this.#forgetUpload(uploadDbId)
    // Do not reuse the revoked claim's signal for cleanup. Permanent media
    // from a committed publication is excluded by the durable state check.
    await this.#discardTerminalStorage(work, AbortSignal.timeout(CANCELED_UPLOAD_CLEANUP_TIMEOUT_MS))
    return true
  }

  async #removeStaging(work: InlineUploadStorageWork, signal: AbortSignal): Promise<void> {
    if (this.partStore.removeMany) {
      await this.partStore.removeMany(work.parts.map((part) => part.objectKey), signal)
      return
    }
    await mapConcurrent(
      work.parts,
      16,
      async (part, cleanupSignal) => this.partStore.remove(part.objectKey, cleanupSignal),
      signal,
    )
  }
}

class UploadOwnershipLostError extends Error {
  constructor() {
    super("Native upload worker ownership was lost")
    this.name = "UploadOwnershipLostError"
  }
}
