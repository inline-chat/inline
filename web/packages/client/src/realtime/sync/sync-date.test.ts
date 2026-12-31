import { GetUpdatesResult_ResultType, Method, type RpcCall } from "@inline-chat/protocol/core"
import { expect, it } from "vitest"
import { Db } from "../../database"
import { SyncEngine } from "./sync-engine"
import { MemorySyncStorage } from "./sync-storage"

const DAY = 86_400
const real = 1_800_000_000

/** Answers as `updates.getUpdatesState.ts`: asked from the future, it looks nothing up and gives its own time. */
const serverAt = (now: number, asked: number[]) => ({
  async callRpc(method: Method, input: RpcCall["input"]) {
    if (method !== Method.GET_UPDATES_STATE || input.oneofKind !== "getUpdatesState") throw new Error("not asked here")
    asked.push(Number(input.getUpdatesState.date))
    return { oneofKind: "getUpdatesState" as const, getUpdatesState: { date: BigInt(now), updatesFound: false } }
  },
})

const connect = async (storage: MemorySyncStorage, asked: number[], device: number) => {
  const engine = new SyncEngine({
    db: new Db({ autoHydrate: false }),
    storage,
    client: serverAt(real, asked) as never,
    now: () => device,
    retryDelaysMs: [60_000],
  })
  await engine.connectionOpened()
  await engine.idle()
  await engine.stop()
}

it("a date made by a clock that was ahead gives way to the server's, and what changed is looked up", async () => {
  const storage = new MemorySyncStorage()
  const asked: number[] = []
  await connect(storage, asked, real + 30 * DAY)
  // From the future first, then from five days before the server's time.
  expect(asked.map((date) => (date - real) / DAY)).toEqual([25, -5])
  expect((await storage.getState()).lastSyncDate).toBeLessThanOrEqual(real)
})

it("a date that is stored from such a clock is put right on the next start", async () => {
  const storage = new MemorySyncStorage()
  await storage.setState({ lastSyncDate: real + 25 * DAY })
  const asked: number[] = []
  await connect(storage, asked, real)
  expect(asked.map((date) => (date - real) / DAY)).toEqual([25, -5])
  await connect(storage, asked, real + 60)
  expect(asked.at(-1)).toBeLessThanOrEqual(real)
})

it("a date that could not be stored stops no reading, and is stored later", async () => {
  let now = real
  let failing = 0
  class Storage extends MemorySyncStorage {
    override async setState(state: { lastSyncDate: number }) {
      if (failing > 0) {
        failing -= 1
        throw new Error("the disk is full")
      }
      return await super.setState(state)
    }
  }
  const storage = new Storage()
  const stalls: string[] = []
  let reads = 0
  const engine = new SyncEngine({
    db: new Db({ autoHydrate: false }),
    storage,
    client: {
      async callRpc(_method: Method, input: RpcCall["input"]) {
        if (input.oneofKind === "getUpdatesState") return { oneofKind: "getUpdatesState", getUpdatesState: { date: BigInt(now), updatesFound: false } }
        if (input.oneofKind !== "getUpdates") throw new Error("not asked here")
        reads += 1
        return {
          oneofKind: "getUpdates",
          getUpdates: { updates: [], seq: input.getUpdates.startSeq, date: BigInt(now), final: true, skippedSequences: [], resultType: GetUpdatesResult_ResultType.EMPTY },
        }
      },
    } as never,
    now: () => now,
    retryDelaysMs: [1, 1, 1],
    onBucketStalled: ({ bucketId }) => stalls.push(bucketId),
  })
  await engine.connectionOpened()
  await engine.idle()
  now += 100
  failing = 1
  reads = 0
  engine.readChat(10n)
  await engine.idle()
  engine.readChat(20n)
  await engine.idle()
  await new Promise((resolve) => setTimeout(resolve, 20))
  await engine.idle()
  expect(failing).toBe(0)
  expect(stalls).toEqual([])
  expect(reads).toBe(2)
  expect((await storage.getState()).lastSyncDate).toBeGreaterThan(real)
  await engine.stop()
})
