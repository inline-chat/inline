import { randomUUID } from "node:crypto"
import { db } from "@in/server/db"
import { FileModel } from "@in/server/db/models/files"
import { areStickersEnabled } from "@in/server/env"
import { stickerPacks, stickers, type DbSticker } from "@in/server/db/schema"
import { getR2 } from "@in/server/libs/r2"
import { FILES_PATH_PREFIX } from "@in/server/modules/files/path"
import { FileTypes } from "@in/server/modules/files/types"
import { uploadFile } from "@in/server/modules/files/uploadAFile"
import { uploadPhoto } from "@in/server/modules/files/uploadPhoto"
import { toArrayBufferBackedBytes } from "@in/server/utils/arrayBuffer"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import { IdleBackoff } from "@in/server/utils/idleBackoff"
import { Log } from "@in/server/utils/log"
import { and, asc, eq, lte, sql } from "drizzle-orm"
import { MAX_STICKER_SOURCE_BYTES } from "./media/limits"
import type { PreparedSticker, StickerFileFormat } from "./media/prepare"
import { prepareStickerInProcess } from "./media/prepareInProcess"
import { StickerFileError } from "./media/webm"
import { notifyPackChanged } from "./stickersModel"
import { TelegramBotStickerSource, type TelegramStickerSource } from "./telegram"

// Prepares the stickers of new packs. Each is a row that a worker holds for longer than preparing one can take, so
// a server that stops halfway loses nothing: the row comes due again.

const log = new Log("stickers.worker")
const POLL_INTERVAL_MS = 1_000
/** How many stickers are prepared at a time. */
const LANES = 3
const HOLD_MS = 3 * 60_000
/** With the waits between them, a sticker is tried for about 20 minutes. */
const MAX_ATTEMPTS = 8
const MAX_WAIT_MS = 10 * 60_000
/** How long a stopping server waits for a sticker to be put back. */
const STOP_MS = 5_000
/** While a pack fills, clients are told at most this often. */
const NOTIFY_EVERY_MS = 1_500

const FILE_KINDS: Record<StickerFileFormat, { extension: string; mimeType: string }> = {
  still: { extension: "webp", mimeType: "image/webp" },
  animated_webp: { extension: "webp", mimeType: "image/webp" },
  lottie: { extension: "tgs", mimeType: "application/x-tgsticker" },
  webm: { extension: "webm", mimeType: "video/webm" },
}

export type StickerWorkerDeps = {
  telegram: TelegramStickerSource | undefined
  readDocument: (documentId: number) => Promise<Uint8Array | undefined>
  prepare: (source: Uint8Array, signal?: AbortSignal) => Promise<PreparedSticker>
  store: (prepared: PreparedSticker, userId: number) => Promise<{ fileId: number; photoId: number }>
  /** Aborted when the server stops. */
  signal?: AbortSignal
}

const liveDeps = (signal?: AbortSignal): StickerWorkerDeps => ({
  telegram: TelegramBotStickerSource.fromEnvironment(),
  readDocument,
  prepare: prepareStickerInProcess,
  store,
  signal,
})

async function readDocument(documentId: number): Promise<Uint8Array | undefined> {
  const file = (await FileModel.getDocumentById(BigInt(documentId)))?.file
  const r2 = getR2()
  if (!r2) throw new Error("object storage is not configured")
  return file?.path ? new Uint8Array(await r2.file(`${FILES_PATH_PREFIX}/${file.path}`).arrayBuffer()) : undefined
}

async function store(prepared: PreparedSticker, userId: number): Promise<{ fileId: number; photoId: number }> {
  const kind = FILE_KINDS[prepared.format]
  const name = `sticker.${kind.extension}`
  const [stored, still] = await Promise.all([
    uploadFile(
      new File([toArrayBufferBackedBytes(prepared.file)], name, { type: kind.mimeType }),
      FileTypes.DOCUMENT,
      { ...kind, fileName: name, width: prepared.width, height: prepared.height },
      { userId },
    ),
    uploadPhoto(new File([toArrayBufferBackedBytes(prepared.still)], "sticker.png", { type: "image/png" }), { userId }),
  ])
  if (!stored.dbFile.id || !still.photoId) throw new Error("sticker files were not stored")
  return { fileId: stored.dbFile.id, photoId: still.photoId }
}

async function claim(limit: number): Promise<DbSticker[]> {
  return db.transaction(async (tx) => {
    const now = new Date()
    const rows = await tx.select().from(stickers)
      .where(and(eq(stickers.state, "pending"), lte(stickers.dueAt, now)))
      // First stickers first, so a long pack doesn't hold up the ones made after it.
      .orderBy(asc(stickers.position), asc(stickers.dueAt))
      .limit(limit)
      .for("update", { skipLocked: true })
    const claimed: DbSticker[] = []
    for (const row of rows) {
      const [held] = await tx.update(stickers)
        .set({ leaseToken: randomUUID(), attempts: row.attempts + 1, dueAt: new Date(now.getTime() + HOLD_MS) })
        .where(eq(stickers.id, row.id)).returning()
      if (held) claimed.push(held)
    }
    return claimed
  })
}

/** Prepares up to `limit` stickers and returns the packs they are in. */
export async function runStickerWorkerOnce(limit: number, deps: StickerWorkerDeps): Promise<bigint[]> {
  const claimed = await claim(limit)
  await Promise.all(claimed.map((sticker) => prepareOne(sticker, deps)))
  return [...new Set(claimed.map((sticker) => sticker.packId))]
}

async function prepareOne(sticker: DbSticker, deps: StickerWorkerDeps): Promise<void> {
  try {
    // Every try was cut off, so this one may be what brings the server down.
    if (sticker.attempts > MAX_ATTEMPTS) throw new StickerFileError("The file can't be read")
    const [pack] = await db.select({ creatorId: stickerPacks.creatorId, takenDownAt: stickerPacks.takenDownAt })
      .from(stickerPacks).where(eq(stickerPacks.id, sticker.packId))
    if (!pack || pack.takenDownAt) throw new StickerFileError("The pack is gone")
    const source = await readSource(sticker, deps)
    if (!source) throw new StickerFileError("The file is gone")
    const prepared = await deps.prepare(source, deps.signal)
    const { fileId, photoId } = await deps.store(prepared, pack.creatorId)
    await finish(sticker, {
      state: "ready", format: prepared.format, width: prepared.width, height: prepared.height, fileId, photoId,
    })
  } catch (error) {
    // Neither a stopping server nor Telegram asking for patience counts as a try.
    if (deps.signal?.aborted) return putBack(sticker, { attempts: sticker.attempts - 1, waitMs: 0 })
    if (error instanceof RealtimeRpcError && error.retryAfterSeconds !== undefined) {
      return putBack(sticker, { attempts: sticker.attempts - 1, waitMs: error.retryAfterSeconds * 1_000 })
    }
    const isFileAtFault = error instanceof StickerFileError
    if (!isFileAtFault) log.warn("sticker preparation failed", { attempt: sticker.attempts, error })
    if (isFileAtFault || sticker.attempts >= MAX_ATTEMPTS) await finish(sticker, { state: "failed" })
    else await putBack(sticker, { attempts: sticker.attempts, waitMs: Math.min(5_000 * 2 ** sticker.attempts, MAX_WAIT_MS) })
  }
}

async function putBack(sticker: DbSticker, { attempts, waitMs }: { attempts: number; waitMs: number }): Promise<void> {
  await db.update(stickers).set({ attempts, dueAt: new Date(Date.now() + waitMs), leaseToken: null })
    .where(and(eq(stickers.id, sticker.id), eq(stickers.leaseToken, sticker.leaseToken!)))
}

async function readSource(sticker: DbSticker, deps: StickerWorkerDeps): Promise<Uint8Array | undefined> {
  if (sticker.sourceDocumentId !== null) return deps.readDocument(sticker.sourceDocumentId)
  if (!sticker.telegramFileId) return undefined
  if (!deps.telegram) throw new Error("no Telegram bot is configured")
  return deps.telegram.getFile(sticker.telegramFileId, MAX_STICKER_SOURCE_BYTES)
}

async function finish(sticker: DbSticker, result: Partial<typeof stickers.$inferInsert>): Promise<void> {
  await db.transaction(async (tx) => {
    // The pack is locked before its stickers, as when it is saved.
    await tx.select({ id: stickerPacks.id }).from(stickerPacks).where(eq(stickerPacks.id, sticker.packId)).for("update")
    const [finished] = await tx.update(stickers).set({ ...result, leaseToken: null })
      .where(and(eq(stickers.id, sticker.id), eq(stickers.leaseToken, sticker.leaseToken!)))
      .returning({ id: stickers.id })
    // Another worker took over after this one was held up; its result counts.
    if (!finished) return
    await tx.update(stickerPacks).set({ version: sql`${stickerPacks.version} + 1` }).where(eq(stickerPacks.id, sticker.packId))
  })
}

class StickerWorker {
  readonly #backoff = IdleBackoff.forInterval(POLL_INTERVAL_MS)
  readonly #lanes = new Set<Promise<void>>()
  readonly #changed = new Set<bigint>()
  #announcedAt = 0
  #timer: ReturnType<typeof setInterval> | undefined
  #stop = new AbortController()

  start(): void {
    if (this.#timer) return
    this.#stop = new AbortController()
    this.#timer = setInterval(() => { if (this.#backoff.due()) this.#openLane() }, POLL_INTERVAL_MS)
  }

  wake(): void {
    this.#backoff.reset()
    this.#openLane()
  }

  async stop(): Promise<void> {
    clearInterval(this.#timer)
    this.#timer = undefined
    this.#stop.abort()
    await Promise.race([Promise.all(this.#lanes), Bun.sleep(STOP_MS)])
  }

  /** Each lane works through what is due, one sticker at a time, so a slow file holds up only its own. */
  #openLane(): void {
    if (!this.#timer || this.#lanes.size >= LANES) return
    const lane: Promise<void> = this.#work(this.#stop.signal)
      .catch((error) => log.error("sticker worker failed", { error }))
      .finally(() => { this.#lanes.delete(lane) })
    this.#lanes.add(lane)
  }

  async #work(signal: AbortSignal): Promise<void> {
    const deps = liveDeps(signal)
    try {
      while (!signal.aborted) {
        const [sticker] = await claim(1)
        this.#backoff.observe(sticker !== undefined)
        if (!sticker) return
        // Where there is one there may be more.
        this.#openLane()
        await prepareOne(sticker, deps)
        this.#changed.add(sticker.packId)
        if (Date.now() - this.#announcedAt >= NOTIFY_EVERY_MS) await this.#announce()
      }
    } finally {
      await this.#announce()
    }
  }

  async #announce(): Promise<void> {
    const packs = [...this.#changed]
    this.#changed.clear()
    this.#announcedAt = Date.now()
    for (const packId of packs) await notifyPackChanged(packId)
  }
}

const worker = new StickerWorker()

/** Called once stickers to prepare are committed. */
export const wakeStickerWorker = (): void => worker.wake()
export const startStickerWorker = (): void => {
  if (areStickersEnabled()) worker.start()
}
export const stopStickerWorker = (): Promise<void> => worker.stop()
