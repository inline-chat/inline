import { afterEach, describe, expect, it, vi } from "vitest"
import { userId } from "@inline/ids"
import { Log } from "@inline/log"
import { Db } from "../../database"
import {
  DbObjectKind,
  type SyncBucketState as DbSyncBucketState,
} from "../../database/models"
import type { InlinePersistenceCollection } from "../../database/persistence"
import { createSqliteMemoryPersistenceStore } from "../../database/sqlite/openers"
import { DbSyncStorage } from "./db-sync-storage"
import type { SyncBucketKey } from "./sync-types"
import { createFaultableSqliteStore } from "../../testing/faultable-sqlite-store"

const userKey: SyncBucketKey = { kind: "user" }

const storage = (
  put: InlinePersistenceCollection<DbSyncBucketState>["put"],
): InlinePersistenceCollection<DbSyncBucketState> => ({
  init: async () => {},
  get: async () => undefined,
  getAll: async () => [],
  put,
  delete: async () => {},
})

describe("DbSyncStorage", () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("does not expose an advanced cursor when its write fails", async () => {
    const db = new Db({
      autoHydrate: false,
      storageByKind: {
        [DbObjectKind.SyncBucketState]: storage(async () => {
          throw new Error("disk full")
        }),
      },
    })
    const syncStorage = new DbSyncStorage(db)

    await expect(
      syncStorage.setBucketState(userKey, { seq: 42, date: 100 }),
    ).resolves.toBe(false)
    await expect(syncStorage.getBucketState(userKey)).resolves.toEqual({
      seq: 0,
      date: 0,
    })
  })

  it("rolls materialized memory back when cursor persistence fails", async () => {
    const db = new Db({
      autoHydrate: false,
      storageByKind: {
        [DbObjectKind.User]: null,
        [DbObjectKind.SyncBucketState]: storage(async () => {
          throw new Error("disk full")
        }),
      },
    })
    const syncStorage = new DbSyncStorage(db)

    await expect(
      syncStorage.commitBucketState(
        userKey,
        { seq: 42, date: 100 },
        () => {
          db.insert({
            kind: DbObjectKind.User,
            id: userId(7),
            firstName: "Transient",
          })
        },
      ),
    ).resolves.toBe(false)

    expect(
      db.get(db.ref(DbObjectKind.User, userId(7))),
    ).toBeUndefined()
    expect(
      db.get(
        db.ref(DbObjectKind.SyncBucketState, "user"),
      ),
    ).toBeUndefined()
  })

  it("commits materialized objects and the bucket cursor in one write transaction", async () => {
    const faults = createFaultableSqliteStore()
    const store = faults.store
    const db = new Db({
      autoHydrate: false,
      persistenceStore: store,
    })
    const syncStorage = new DbSyncStorage(db)
    await syncStorage.initialize()
    const transactionsBefore = faults.transactionCount

    await expect(
      syncStorage.commitBucketState(
        userKey,
        { seq: 42, date: 100 },
        () => {
          db.insert({
            kind: DbObjectKind.User,
            id: userId(7),
            firstName: "Dena",
          })
        },
      ),
    ).resolves.toBe(true)

    expect(faults.transactionCount - transactionsBefore).toBe(1)

    const reloaded = new Db({
      autoHydrate: false,
      persistenceStore: store,
    })
    await reloaded.hydrateKinds([
      DbObjectKind.User,
      DbObjectKind.SyncBucketState,
    ])
    expect(
      reloaded.get(
        reloaded.ref(DbObjectKind.User, userId(7)),
      )?.firstName,
    ).toBe("Dena")
    expect(
      reloaded.get(
        reloaded.ref(DbObjectKind.SyncBucketState, "user"),
      ),
    ).toMatchObject({ seq: 42, date: 100 })
  })

  it("reads again after a failed read, so one bad read does not end sync for the session", async () => {
    const store = createSqliteMemoryPersistenceStore()
    const collection = store.collection.bind(store)
    let failures = 1
    vi.spyOn(store, "collection").mockImplementation(((kind: DbObjectKind) => {
      const stored = collection(kind)
      if (kind !== DbObjectKind.SyncBucketState) return stored
      const getAll = stored.getAll.bind(stored)
      stored.getAll = async () => {
        if (failures-- > 0) throw new Error("disk I/O error")
        return await getAll()
      }
      return stored
    }) as typeof store.collection)
    const db = new Db({ autoHydrate: false, persistenceStore: store })
    const syncStorage = new DbSyncStorage(db)
    await expect(syncStorage.getBucketState(userKey)).rejects.toThrow("disk I/O error")
    await expect(syncStorage.getBucketState(userKey)).resolves.toEqual({ seq: 0, date: 0 })
  })

  it("logs why a page could not be stored", async () => {
    const db = new Db({ autoHydrate: false, persistenceStore: createSqliteMemoryPersistenceStore() })
    const log = new Log("test", { sink: false })
    const error = vi.spyOn(log, "error")
    const cause = new Error("an update that cannot apply")
    const stored = await new DbSyncStorage(db, log).commitBucketState(userKey, { seq: 1, date: 1 }, () => {
      throw cause
    })
    expect(stored).toBe(false)
    expect(JSON.stringify(error.mock.calls, (_key, value: unknown) => (value instanceof Error ? `${value.message} ${String(value.cause ?? "")}` : value))).toContain(cause.message)
  })

  it("logs SQLite's own code, wherever it is in the causes", async () => {
    const db = new Db({ autoHydrate: false, persistenceStore: createSqliteMemoryPersistenceStore() })
    const log = new Log("test", { sink: false })
    const error = vi.spyOn(log, "error")
    await new DbSyncStorage(db, log).commitBucketState(userKey, { seq: 1, date: 1 }, () => {
      throw new Error("write failed", { cause: Object.assign(new Error("disk I/O error"), { resultCode: 778 }) })
    })
    expect(error).toHaveBeenCalledWith("sync.bucket.commit_failed", expect.objectContaining({ bucketKind: "user", code: 778 }))
  })
})
