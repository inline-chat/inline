import { db } from "@in/server/db"
import type { Transaction } from "@in/server/db/types"
import { UpdatesModel } from "@in/server/db/models/updates"
import { updates, UpdateBucket, users } from "@in/server/db/schema"
import { asc, eq, inArray, sql } from "drizzle-orm"
import type { ServerUpdate } from "@in/server/protocol/server"
import { encodeDateStrict } from "@in/server/realtime/encoders/helpers"
import type { UpdateSeqAndDate } from "@in/server/db/models/updates"
import { acquireUpdateDiscoveryWriterFence } from "@in/server/modules/updates/updateDiscoveryBarrier"
import { publishDurableReference } from "@in/server/modules/internalMessaging/durable"
import { registerPostCommitHook, type PostCommitHook } from "@in/server/db/commitHooks"
import { RecentRealtimeBuckets } from "@in/server/db/models/recentRealtimeBuckets"
import { isDistributedRealtimeEnabled } from "@in/server/modules/internalMessaging/config"

type EnqueueUserUpdateInput = {
  userId: number
  update: ServerUpdate["update"]
}

type EnqueueUserUpdateOptions = {
  tx?: Transaction
  senderUserId?: number
  excludeSessionId?: number
}

class UserFrontierPublication implements PostCommitHook {
  constructor(
    private readonly userId: number,
    private frontier: number,
    private senderUserId?: number,
    private excludeSessionId?: number,
  ) {}

  async run() {
    publishDurableReference({
      bucket: { kind: "user", userId: this.userId },
      frontier: this.frontier,
      ...(this.senderUserId === undefined ? {} : { senderUserId: this.senderUserId }),
      ...(this.excludeSessionId === undefined ? {} : { excludeSessionId: this.excludeSessionId }),
    })
  }

  merge(next: PostCommitHook) {
    if (!(next instanceof UserFrontierPublication) || next.userId !== this.userId) {
      throw new Error("User frontier publication merged with an incompatible post-commit hook")
    }
    this.frontier = Math.max(this.frontier, next.frontier)
    // A frontier covers every earlier update in its coalesced group. Excluding
    // session B for the latest update would make B miss an earlier update from
    // session A, so preserve the skip only when every update had the same
    // exact sender/session pair.
    if (this.senderUserId !== next.senderUserId || this.excludeSessionId !== next.excludeSessionId) {
      this.senderUserId = undefined
      this.excludeSessionId = undefined
    }
  }
}

const registerUserFrontierPublication = (
  tx: Transaction,
  userId: number,
  frontier: number,
  options?: EnqueueUserUpdateOptions,
) => {
  registerPostCommitHook(
    tx,
    `user-frontier:${userId}`,
    new UserFrontierPublication(userId, frontier, options?.senderUserId, options?.excludeSessionId),
  )
}

export const UserBucketUpdates = {
  async enqueue(input: EnqueueUserUpdateInput, options?: EnqueueUserUpdateOptions): Promise<UpdateSeqAndDate> {
    if (options?.tx) {
      return await insertUserUpdate(options.tx, input, options)
    }

    return await db.transaction(async (tx) => {
      return await insertUserUpdate(tx, input, options)
    })
  },

  /**
   * Enqueue multiple user-bucket updates in a single transaction.
   * Sorts by `userId` to provide a consistent lock order and avoid deadlocks.
   */
  async enqueueMany(
    inputs: EnqueueUserUpdateInput[],
    options?: EnqueueUserUpdateOptions,
  ): Promise<UpdateSeqAndDate[]> {
    if (inputs.length === 0) return []

    if (options?.tx) {
      return await insertUserUpdates(options.tx, inputs, options)
    }

    return await db.transaction(async (tx) => {
      return await insertUserUpdates(tx, inputs, options)
    })
  },
}

const allocateNextSeq = async (tx: Transaction, userId: number): Promise<UpdateSeqAndDate> => {
  // Acquire the shared fence before allocating either the sequence or its
  // database-clock timestamp. It remains held until the outer tx commits.
  const databaseDate = await acquireUpdateDiscoveryWriterFence(tx)
  // Use the query builder so Postgres doesn't see a qualified SET target like `"users"."update_seq"`,
  // which is invalid syntax in UPDATE SET lists.
  // Reconcile against the latest persisted user-bucket seq: if `users.update_seq` drifts behind,
  // trusting it alone can re-emit a used seq and hit `updates_unique`.
  const nextSeqExpr = sql<number>`
    GREATEST(
      COALESCE(${users.updateSeq}, 0),
      COALESCE(
        (
          SELECT ${updates.seq}
          FROM ${updates}
          WHERE ${updates.bucket} = ${UpdateBucket.User}
            AND ${updates.entityId} = ${userId}
          ORDER BY ${updates.seq} DESC
          LIMIT 1
        ),
        0
      )
    ) + 1
  `
  // The fenced database sample establishes commit discovery;
  // GREATEST with the persisted row keeps dates monotonic across allocators.
  const nextDateExpr = sql<Date>`
    GREATEST(
      COALESCE(${users.lastUpdateDate}, '-infinity'::timestamp),
      ${databaseDate.toISOString()}::timestamp
    )
  `
  const [result] = await tx
    .update(users)
    .set({
      updateSeq: nextSeqExpr,
      lastUpdateDate: nextDateExpr,
    })
    .where(eq(users.id, userId))
    .returning({ seq: users.updateSeq, date: users.lastUpdateDate })

  if (result?.seq === null || result?.seq === undefined || !result.date) {
    throw new Error(`Failed to allocate user-bucket seq: ${userId}`)
  }

  return { seq: result.seq, date: result.date }
}

const insertUserUpdate = async (
  tx: Transaction,
  input: EnqueueUserUpdateInput,
  options?: EnqueueUserUpdateOptions,
): Promise<UpdateSeqAndDate> => {
  const { seq: nextSeq, date } = await allocateNextSeq(tx, input.userId)

  const serverUpdate: ServerUpdate = {
    seq: nextSeq,
    date: encodeDateStrict(date),
    update: input.update,
  }

  const updateRecord = UpdatesModel.build(serverUpdate)

  await tx.insert(updates).values({
    bucket: UpdateBucket.User,
    entityId: input.userId,
    seq: nextSeq,
    payload: updateRecord.encrypted,
    date,
  })
  if (isDistributedRealtimeEnabled()) {
    await RecentRealtimeBuckets.record(tx, { bucket: UpdateBucket.User, entityId: input.userId, seq: nextSeq })
  }
  registerUserFrontierPublication(tx, input.userId, nextSeq, options)

  return { seq: nextSeq, date }
}

// Rows per journal INSERT; 5 parameters each keeps a chunk far below the
// 65,535 bind-parameter limit.
const JOURNAL_INSERT_CHUNK = 1_000

const insertUserUpdates = async (
  tx: Transaction,
  inputs: EnqueueUserUpdateInput[],
  options?: EnqueueUserUpdateOptions,
): Promise<UpdateSeqAndDate[]> => {
  if (inputs.length === 1) {
    return [await insertUserUpdate(tx, inputs[0]!, options)]
  }

  const indexed = inputs.map((input, index) => ({ input, index }))
  // Deterministic ordering:
  // - Sort by userId to avoid deadlocks when multiple users are updated in one tx
  // - Tie-break by original index so updates for the same user keep their caller order
  indexed.sort((a, b) => a.input.userId - b.input.userId || a.index - b.index)

  const counts = new Map<number, number>()
  for (const { input } of indexed) counts.set(input.userId, (counts.get(input.userId) ?? 0) + 1)
  const userIds = [...counts.keys()]

  // Same fence-then-clock order as a single enqueue. One shared hold covers
  // every allocation in this transaction, and GREATEST below keeps each
  // owner's dates monotonic exactly as the per-update allocation does.
  const databaseDate = await acquireUpdateDiscoveryWriterFence(tx)
  // Lock owners in ascending id order before touching them, the order the
  // per-update loop used; a multi-row UPDATE alone does not fix its order.
  // Only counters change, so rows that name an owner may still be stored
  // meanwhile: FOR UPDATE deadlocks when two transactions have stored such rows.
  const locked = await tx
    .select({ id: users.id })
    .from(users)
    .where(inArray(users.id, userIds))
    .orderBy(asc(users.id))
    .for("no key update")
  if (locked.length !== userIds.length) {
    throw new Error(`Failed to allocate user-bucket seq: ${userIds.filter((id) => !locked.some((row) => row.id === id)).join(",")}`)
  }

  // Reserve each owner's whole range in one statement: the new update_seq is
  // the last seq of the range, reconciled with the persisted journal exactly
  // as allocateNextSeq does for one update.
  const allocated = await tx
    .update(users)
    .set({
      updateSeq: sql<number>`
        GREATEST(
          COALESCE(${users.updateSeq}, 0),
          COALESCE(
            (
              SELECT ${updates.seq}
              FROM ${updates}
              WHERE ${updates.bucket} = ${UpdateBucket.User}
                AND ${updates.entityId} = ${users.id}
              ORDER BY ${updates.seq} DESC
              LIMIT 1
            ),
            0
          )
        ) + batch.n
      `,
      lastUpdateDate: sql<Date>`
        GREATEST(
          COALESCE(${users.lastUpdateDate}, '-infinity'::timestamp),
          ${databaseDate.toISOString()}::timestamp
        )
      `,
    })
    .from(sql`unnest(${`{${userIds.join(",")}}`}::int[], ${`{${userIds.map((id) => counts.get(id)!).join(",")}}`}::int[]) as batch(id, n)`)
    .where(sql`${users.id} = batch.id`)
    .returning({ id: users.id, seq: users.updateSeq, date: users.lastUpdateDate })

  const ranges = new Map<number, { next: number; date: Date }>()
  for (const row of allocated) {
    if (row.seq === null || row.seq === undefined || !row.date) {
      throw new Error(`Failed to allocate user-bucket seq: ${row.id}`)
    }
    ranges.set(row.id, { next: row.seq - counts.get(row.id)! + 1, date: row.date })
  }

  const results: UpdateSeqAndDate[] = new Array(inputs.length)
  const rows: (typeof updates.$inferInsert)[] = []
  const frontiers = new Map<number, number>()
  for (const { input, index } of indexed) {
    const range = ranges.get(input.userId)
    if (!range) throw new Error(`Failed to allocate user-bucket seq: ${input.userId}`)
    const seq = range.next++
    const serverUpdate: ServerUpdate = { seq, date: encodeDateStrict(range.date), update: input.update }
    rows.push({
      bucket: UpdateBucket.User,
      entityId: input.userId,
      seq,
      payload: UpdatesModel.build(serverUpdate).encrypted,
      date: range.date,
    })
    frontiers.set(input.userId, seq)
    results[index] = { seq, date: range.date }
  }

  for (let start = 0; start < rows.length; start += JOURNAL_INSERT_CHUNK) {
    await tx.insert(updates).values(rows.slice(start, start + JOURNAL_INSERT_CHUNK))
  }
  if (isDistributedRealtimeEnabled()) {
    await RecentRealtimeBuckets.recordMany(
      tx,
      [...frontiers].map(([entityId, seq]) => ({ bucket: UpdateBucket.User, entityId, seq })),
    )
  }
  for (const { input, index } of indexed) {
    registerUserFrontierPublication(tx, input.userId, results[index]!.seq, options)
  }

  return results
}
