import { Method, type ServerProtocolMessage } from "@inline-chat/protocol/core"
import { chatId } from "@inline/ids"
import { afterEach, describe, expect, it } from "vitest"
import { DbObjectKind } from "../database/models"
import { getDialogId } from "../realtime/transactions/mappers"
import { sendMessage } from "../realtime/transactions/send-message"
import { CoreHarness } from "./core-harness"
import { chatInputPeer } from "./server-model"

/** The account is removed from a chat and added back: what a real core holds, against the server model. */

const THREAD = 10n
const OTHER = 11n

let harness: CoreHarness

afterEach(async () => {
  await harness.dispose()
})

/** Two threads with a message each, on the device and connected. */
const start = async () => {
  harness = CoreHarness.create()
  const { model } = harness
  model.addUser(2n, "Ada")
  for (const id of [THREAD, OTHER]) {
    model.addChat({ id, participants: [2n], title: `Thread ${id}` })
    model.requireDialog(id).open = true
    model.postMessage({ chatId: id, fromId: 2n, text: "before" })
  }
  await harness.boot()
  await harness.seedReplicaFromModel()
  await harness.runUntil(() => harness.connected())
  await harness.settle()
  return model
}

const held = async (id = THREAD) => {
  const replica = await harness.snapshot()
  const chat = String(id)
  return {
    chat: replica.chats.some((row) => row.id === chat),
    dialog: replica.dialogs.some((row) => row.chatId === chat),
    texts: replica.messages.filter((row) => row.chatId === chat).map((row) => row.message),
    outbox: replica.pendingTransactions.length,
  }
}

const nothing = { chat: false, dialog: false, texts: [], outbox: 0 }

const away = () => {
  const { transport } = harness.process
  transport.connectPolicy = "refuse"
  return transport.disconnect("away")
}

const send = (text: string) =>
  harness.process.client
    .execute(sendMessage({ chatId: chatId(THREAD), peerId: chatInputPeer(THREAD), text }))
    .catch(() => undefined)

/** Refused reads of the thread: the server says the account cannot reach it. */
const refusals = () => harness.model.rpcLog.filter((call) => call.method === Method.GET_UPDATES && !call.ok).length

describe("access to a chat", () => {
  it("goes with everything the device had of it, and nothing keeps asking for it", async () => {
    const model = await start()
    model.removeSelf(THREAD)
    await harness.settle()
    expect(await held()).toEqual(nothing)
    expect((await held(OTHER)).chat).toBe(true)

    await harness.clock.advance(5 * 60_000)
    await harness.settle()
    expect(refusals()).toBeLessThanOrEqual(1)
    expect(harness.process.sync.stalledBuckets()).toEqual([])
    expect(harness.process.sync.catchingUp).toBe(false)
  })

  it("comes back, with what was said meanwhile, while the app stays open", async () => {
    const model = await start()
    model.removeSelf(THREAD)
    await harness.settle()
    model.postMessage({ chatId: THREAD, fromId: 2n, text: "without you" })
    model.addSelf(THREAD)
    await harness.settle()
    model.postMessage({ chatId: THREAD, fromId: 2n, text: "welcome back" })
    await harness.settle()
    expect(await held()).toEqual({ chat: true, dialog: true, texts: ["before", "without you", "welcome back"], outbox: 0 })
  })

  it("comes back when only the account's own record of it arrives", async () => {
    const model = await start()
    model.removeSelf(THREAD)
    await harness.settle()
    // The hint is best effort: the server can fail to send it.
    harness.intercept((frame) => (frame.kind === "hint" ? "drop" : "deliver"))
    model.addSelf(THREAD)
    await harness.settle()
    expect(await held()).toEqual({ chat: true, dialog: true, texts: ["before"], outbox: 0 })
  })

  it("lost and regained while away changes nothing, however much happened between", async () => {
    const model = await start()
    await away()
    model.removeSelf(THREAD)
    // More than a page of each history lies between the two.
    for (let index = 0; index < 120; index += 1) {
      model.postMessage({ chatId: THREAD, fromId: 2n, text: `without you ${index}` })
      model.addRawRecord()
    }
    model.addSelf(THREAD)
    await harness.heal()
    const { chat, dialog, texts } = await held()
    expect({ chat, dialog, count: texts.length }).toEqual({ chat: true, dialog: true, count: 121 })
  })

  it("lost while away, and long enough ago that the server dropped the record of it", async () => {
    const model = await start()
    await away()
    model.removeSelf(THREAD)
    model.addRawRecord()
    model.pruneJournal("user", model.bucketSeq("user"))
    await harness.heal()
    expect(await held()).toEqual(nothing)
    expect((await held(OTHER)).chat).toBe(true)
  })

  it("takes a message that was on its way along", async () => {
    const model = await start()
    // Removed, but not told yet: the message goes out and is refused.
    const late: ServerProtocolMessage[] = []
    harness.intercept((frame) => {
      if (frame.kind !== "push") return "deliver"
      late.push(frame.message)
      return "drop"
    })
    model.removeSelf(THREAD)
    await harness.settleUntil(send("too late"))
    await harness.settle()
    expect(await held()).toMatchObject({ texts: expect.arrayContaining(["before", "too late"]), outbox: 1 })
    for (const message of late) await harness.process.transport.deliver(message)
    await harness.settle()
    expect(await held()).toEqual(nothing)
  })

  it("a message refused after the chat is gone leaves nothing behind", async () => {
    const model = await start()
    // Removed while the server has the message in hand: the news goes out before the refusal.
    harness.process.endpoint.beforeRpc = ({ method }) => {
      if (method === Method.SEND_MESSAGE && model.hasAccess(THREAD)) model.removeSelf(THREAD)
    }
    await harness.settleUntil(send("too late"))
    await harness.settle()
    expect(model.refusedSends.size).toBe(1)
    expect(await held()).toEqual(nothing)
  })

  // The server pushes side by side, so the news of the removal can pass a message sent just before it.
  it.each([
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
  ])("takes the first message of a new thread along, in whatever order the news comes (%i, %i, %i)", async (...order) => {
    const model = await start()
    const fresh = 12n
    model.addChat({ id: fresh, participants: [2n], title: "Fresh" })
    model.requireDialog(fresh).open = true
    await harness.seedReplicaFromModel()
    await harness.settle()
    const late: ServerProtocolMessage[] = []
    harness.intercept((frame) => {
      if (frame.kind !== "push") return "deliver"
      late.push(frame.message)
      return "drop"
    })
    model.postMessage({ chatId: fresh, fromId: 2n, text: "first" })
    model.removeSelf(fresh)
    await harness.settle()
    expect(late).toHaveLength(3)
    for (const index of order) {
      await harness.process.transport.deliver(late[index]!)
      await harness.settle()
    }
    expect(await held(fresh)).toEqual(nothing)
    // Added back, it is there again.
    harness.intercept(() => "deliver")
    model.addSelf(fresh)
    await harness.settle()
    model.postMessage({ chatId: fresh, fromId: 2n, text: "welcome back" })
    await harness.settle()
    expect(await held(fresh)).toEqual({ chat: true, dialog: true, texts: ["first", "welcome back"], outbox: 0 })
  })

  it("a thread the server has yet to make is not taken for a lost one", async () => {
    const model = await start()
    await away()
    const { db } = harness.process
    const made = chatId(77)
    db.batch(() => {
      db.replace({ kind: DbObjectKind.Chat, id: made, title: "Made offline", createState: "pending" })
      db.replace({ kind: DbObjectKind.Dialog, id: getDialogId({ peerThreadId: made }), chatId: made, peerThreadId: made })
    })
    model.addRawRecord()
    model.pruneJournal("user", model.bucketSeq("user"))
    await harness.heal()
    expect((await held(77n)).chat).toBe(true)
  })
})
