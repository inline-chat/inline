import type { Log } from "@inline/log"
import type { Db } from "../../database"
import { DbObjectKind } from "../../database/models"
import { sqliteCode } from "../../database/sqlite/errors"
import { DbQueryPlanType } from "../../database/types"
import { changeRevision, wasPurgedSince } from "../updates/account-context"
import type { SyncBucketCursor, SyncBucketKey, SyncState } from "./sync-types"
import { SyncBucketAccessLost, syncBucketId } from "./sync-types"
import type { SyncStorage } from "./sync-storage"

export class DbSyncStorage implements SyncStorage {
  private initializeTask: Promise<void> | null = null
  private state: SyncState = { lastSyncDate: 0 }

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
    // Read each time: an access-loss purge deletes a cursor inside an update
    // commit, without going through this storage.
    const row = this.db.get(this.db.ref(DbObjectKind.SyncBucketState, syncBucketId(key)))
    return row ? { seq: row.seq, date: row.date } : { date: 0, seq: 0 }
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
        const before = changeRevision(this.db)
        apply()
        // The account's own removal was in it: the purge took the cursor along.
        if (wasPurgedSince(this.db, id, before)) return
        this.db.replace({
          kind: DbObjectKind.SyncBucketState,
          id,
          seq: state.seq,
          date: state.date,
        })
      })
      return true
    } catch (error) {
      if (!(error instanceof SyncBucketAccessLost)) {
        const code = sqliteCode(error)
        this.log?.error("sync.bucket.commit_failed", {
          bucketKind: key.kind,
          seq: state.seq,
          ...(code === undefined ? {} : { code }),
          error,
        })
      }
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
      return true
    } catch {
      return false
    }
  }
}
