import type { Log } from "@inline/log"
import type { Db } from "../../database"
import { DbObjectKind } from "../../database/models"
import { DbQueryPlanType } from "../../database/types"
import type { SyncBucketCursor, SyncBucketKey, SyncState } from "./sync-types"
import { syncBucketId } from "./sync-types"
import type { SyncStorage } from "./sync-storage"

export class DbSyncStorage implements SyncStorage {
  private initializeTask: Promise<void> | null = null
  private state: SyncState = { lastSyncDate: 0 }
  private readonly buckets = new Map<string, SyncBucketCursor>()

  constructor(
    private readonly db: Db,
    private readonly log?: Log,
  ) {}

  initialize() {
    if (this.initializeTask) return this.initializeTask
    const task = (async () => {
      await this.db.hydrateKinds([
        DbObjectKind.SyncGlobalState,
        DbObjectKind.SyncBucketState,
      ])
      const state = this.db.get(
        this.db.ref(DbObjectKind.SyncGlobalState, 0),
      )
      this.state = {
        lastSyncDate: state?.lastSyncDate ?? 0,
      }
      const buckets = this.db.queryCollection(
        DbQueryPlanType.Objects,
        DbObjectKind.SyncBucketState,
        () => true,
      )
      this.buckets.clear()
      for (const bucket of buckets) {
        this.buckets.set(bucket.id, {
          seq: bucket.seq,
          date: bucket.date,
        })
      }
    })()
    this.initializeTask = task
    // A failed read is not remembered: the next call reads again.
    task.catch(() => {
      if (this.initializeTask === task) this.initializeTask = null
    })
    return task
  }

  async getState(): Promise<SyncState> {
    await this.initialize()
    return { ...this.state }
  }

  async setState(state: SyncState) {
    await this.initialize()
    try {
      await this.db.commit(() => {
        this.db.replace({
          kind: DbObjectKind.SyncGlobalState,
          id: 0,
          lastSyncDate: state.lastSyncDate,
        })
      })
      this.state = { ...state }
      return true
    } catch {
      return false
    }
  }

  async getBucketState(key: SyncBucketKey): Promise<SyncBucketCursor> {
    await this.initialize()
    const id = syncBucketId(key)
    // The resident row is the truth: an access-loss purge deletes a cursor
    // inside an update commit, without going through this storage.
    const row = this.db.get(this.db.ref(DbObjectKind.SyncBucketState, id))
    if (!row) {
      this.buckets.delete(id)
      return { date: 0, seq: 0 }
    }
    return { seq: row.seq, date: row.date }
  }

  async setBucketState(key: SyncBucketKey, state: SyncBucketCursor) {
    return await this.commitBucketState(key, state, () => undefined)
  }

  async commitBucketState(
    key: SyncBucketKey,
    state: SyncBucketCursor,
    apply: () => void,
  ) {
    await this.initialize()
    const id = syncBucketId(key)
    try {
      await this.db.commit(() => {
        apply()
        this.db.replace({
          kind: DbObjectKind.SyncBucketState,
          id,
          seq: state.seq,
          date: state.date,
        })
      })
      this.buckets.set(id, { ...state })
      return true
    } catch (error) {
      this.log?.error("sync.bucket.commit_failed", { bucketKind: key.kind, seq: state.seq, error })
      return false
    }
  }

  async removeBucketState(key: SyncBucketKey) {
    await this.initialize()
    const id = syncBucketId(key)
    try {
      await this.db.commit(() => {
        this.db.delete(
          this.db.ref(DbObjectKind.SyncBucketState, id),
        )
      })
      this.buckets.delete(id)
      return true
    } catch {
      return false
    }
  }

  async clear() {
    await this.initialize()
    const buckets = this.db.queryCollection(
      DbQueryPlanType.Objects,
      DbObjectKind.SyncBucketState,
      () => true,
    )
    try {
      await this.db.commit(() => {
        for (const bucket of buckets) {
          this.db.delete(
            this.db.ref(
              DbObjectKind.SyncBucketState,
              bucket.id,
            ),
          )
        }
        this.db.delete(
          this.db.ref(DbObjectKind.SyncGlobalState, 0),
        )
      })
      this.state = { lastSyncDate: 0 }
      this.buckets.clear()
      return true
    } catch {
      return false
    }
  }
}
