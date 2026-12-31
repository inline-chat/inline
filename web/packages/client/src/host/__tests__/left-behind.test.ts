import { DbObjectKind } from "../../database/models"
import { RpcError_Code } from "@inline-chat/protocol/core"
import { afterEach, expect, it } from "vitest"
import type { Db } from "../../database"
import { syncBucketId } from "../../realtime/sync/sync-types"
import { bucketKeyFor } from "../../testing/core-harness"
import { ModelHost } from "./model-host"

let mh: ModelHost | undefined
afterEach(async () => {
  await mh?.dispose()
  mh = undefined
})

const BEHIND = 11n
const BUSY = 12n
const bucket = `chat:${BEHIND}` as const

const db = (host: ModelHost) => (host.host as unknown as { account: { db: Db } }).account.db
const cursor = (host: ModelHost) => db(host).get(db(host).ref(DbObjectKind.SyncBucketState, syncBucketId(bucketKeyFor(bucket))))?.seq
const pass = async (host: ModelHost, ms: number) => {
  const end = host.time.now() + ms
  await host.time.runUntil(() => host.time.now() >= end, { stepMs: 500, maxMs: ms + 5_000, description: "time to pass" })
}

it("a chat that could not be read is read after a reload, whatever other chats did meanwhile", async () => {
  const host = (mh = new ModelHost())
  host.model.addUser(2n, "Ada")
  for (const id of [BEHIND, BUSY]) {
    host.model.addChat({ id, title: `Chat ${id}`, participants: [2n] })
    host.model.postMessage({ chatId: id, fromId: 2n, text: "old" })
  }
  await host.seedDisk([])
  await host.start()
  await pass(host, 60_000)
  await host.reconnect()
  await pass(host, 5_000)

  // One message does not arrive. The next one shows it, and the server fails to answer for the chat.
  let lost = false
  host.endpoint.interceptor = (frame) => (frame.kind === "push" && !lost && (lost = true) ? "drop" : "deliver")
  let failed = 0
  host.fail = (input) => {
    if (input.oneofKind !== "getUpdates" || input.getUpdates.bucket?.type.oneofKind !== "chat") return undefined
    failed += 1
    return RpcError_Code.INTERNAL_ERROR
  }
  host.model.postMessage({ chatId: BEHIND, fromId: 2n, text: "missed 1" })
  host.model.postMessage({ chatId: BEHIND, fromId: 2n, text: "missed 2" })
  await pass(host, 2_000)
  expect(failed).toBeGreaterThan(0)
  for (let turn = 0; turn < 4; turn += 1) {
    await pass(host, 10_000)
    host.model.postMessage({ chatId: BUSY, fromId: 2n, text: `other ${turn}` })
  }
  await pass(host, 1_000)
  expect(cursor(host)).toBeLessThan(host.model.bucketSeq(bucket))

  await host.stop()
  host.fail = undefined
  await host.start()
  await pass(host, 10_000)
  expect(cursor(host)).toBe(host.model.bucketSeq(bucket))
})
