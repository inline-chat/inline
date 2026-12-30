import { Method, RpcError_Code, Update } from "@inline-chat/protocol/core"
import { rowKey, type Intent, type MessageRow } from "@inline/core-protocol"
import { chatId as makeChatId, messageId as makeMessageId, userId as makeUserId } from "@inline/ids"
import { afterEach, describe, expect, it } from "vitest"
import { deferredUpdateRecord } from "../../realtime/updates/apply-updates"
import { ModelHost } from "./model-host"

/**
 * "I've got this" on a message. It is in the chat's history, so it comes live,
 * with a page and by sync, in any order: the state with the highest revision
 * is how it stands.
 */

const running: ModelHost[] = []
afterEach(async () => {
  for (const host of running.splice(0)) await host.dispose()
})

const design = makeChatId(10)
const ME = makeUserId(1)
const ADA = makeUserId(2)

const boot = async (setup?: (mh: ModelHost) => void) => {
  const mh = new ModelHost()
  running.push(mh)
  mh.model.addUser(2n, "Ada")
  mh.model.addUser(3n, "Bo")
  mh.model.addChat({ id: 10n, title: "Design", participants: [2n, 3n] })
  mh.model.postMessage({ chatId: 10n, fromId: 2n, text: "one" })
  mh.model.postMessage({ chatId: 10n, fromId: 2n, text: "two" })
  setup?.(mh)
  await mh.seedDisk()
  return mh
}

const show = async (mh: ModelHost, sub = 2) => {
  mh.ui.subscribeTo(sub, { kind: "chatWindow", chatId: design, anchor: "latest" })
  await mh.until(() => rows(mh, sub).length >= 2, "window")
}
const rows = (mh: ModelHost, sub = 2) => mh.ui.rows(sub).filter((row): row is MessageRow => row.kind === "message")
const acksOf = (mh: ModelHost, text = "one", sub = 2) => rows(mh, sub).find((row) => row.text === text)?.acks?.userIds ?? []
const mine = (mh: ModelHost, text = "one") => rows(mh).find((row) => row.text === text)?.acks?.mine ?? false

const ack = (action: "add" | "remove" = "add", message = 1): Intent => ({
  kind: "acknowledge",
  chatId: design,
  messageId: makeMessageId(message),
  action,
})
const online = (mh: ModelHost, value: boolean) => mh.ui.post({ kind: "signal", signal: { kind: "online", online: value } })
const asked = (mh: ModelHost) => mh.model.rpcLog.filter(({ method }) => method === Method.ACKNOWLEDGE_MESSAGES).length

const started = async (setup?: (mh: ModelHost) => void) => {
  const mh = await boot(setup)
  await mh.start()
  await show(mh)
  await mh.synced()
  return mh
}

describe("acks of others", () => {
  it("come with the page, live, and go again; everybody's in one order", async () => {
    const mh = await started((host) => host.model.acknowledge(10n, 1n, 3n))
    expect(acksOf(mh)).toEqual([makeUserId(3)])
    mh.model.acknowledge(10n, 1n, 2n)
    await mh.until(() => acksOf(mh).length === 2, "live")
    expect(acksOf(mh)).toEqual([ADA, makeUserId(3)])
    expect(mine(mh)).toBe(false)
    // Their user rows come with the message's.
    expect([...mh.ui.state.rows.keys()]).toEqual(expect.arrayContaining([rowKey("user", ADA), rowKey("user", makeUserId(3))]))
    mh.model.acknowledge(10n, 1n, 2n, true)
    mh.model.acknowledge(10n, 1n, 3n, true)
    await mh.until(() => acksOf(mh).length === 0, "taken back")
    expect(rows(mh)[0]!.acks).toBeUndefined()
    // Its message was not rewritten for older apps' marker, only this one.
    expect(acksOf(mh, "two")).toEqual([])
  })

  it("come with who made them, also somebody this device knows nothing else of", async () => {
    const mh = await started()
    await mh.transport.disconnect("away")
    mh.model.addUser(4n, "Cleo")
    mh.model.acknowledge(10n, 1n, 4n)
    mh.model.pruneJournal("chat:10", mh.model.bucketSeq("chat:10"))
    await mh.until(() => mh.ui.core(1)?.connection === "connected", "back")
    await mh.synced()
    const cleo = makeUserId(4)
    expect(acksOf(mh)).toEqual([cleo])
    expect(mh.ui.state.rows.get(rowKey("user", cleo))).toMatchObject({ firstName: "Cleo" })
  })

  it("missed while away are there after it, in an open chat and in one opened later", async () => {
    const mh = await started()
    await mh.transport.disconnect("away")
    mh.model.acknowledge(10n, 1n, 2n)
    mh.model.acknowledge(10n, 2n, 3n)
    mh.model.acknowledge(10n, 2n, 3n, true)
    await mh.until(() => mh.ui.core(1)?.connection === "connected", "back")
    await mh.synced()
    expect(acksOf(mh)).toEqual([ADA])
    expect(acksOf(mh, "two")).toEqual([])
  })

  it("of a message that is not loaded wait for it, also over a restart without a connection", async () => {
    const mh = await boot()
    await mh.start()
    await mh.synced()
    mh.model.acknowledge(10n, 1n, 2n)
    mh.model.acknowledge(10n, 1n, 3n)
    mh.model.acknowledge(10n, 1n, 3n, true)
    await mh.synced()
    await mh.stop()
    await mh.start({ online: false })
    await show(mh)
    await mh.until(() => acksOf(mh).length > 0, "there")
    expect(acksOf(mh)).toEqual([ADA])
  })

  it("missed for longer than the server keeps the history come with the chat's repair", async () => {
    const mh = await boot()
    await mh.start()
    await mh.synced()
    await mh.transport.disconnect("away")
    mh.model.acknowledge(10n, 1n, 2n)
    mh.model.pruneJournal("chat:10", mh.model.bucketSeq("chat:10"))
    await mh.until(() => mh.ui.core(1)?.connection === "connected", "back")
    await mh.synced()
    await mh.stop()
    await mh.start({ online: false })
    await show(mh)
    expect(acksOf(mh)).toEqual([ADA])
  })

  it("a page read before an ack does not take it away, nor bring one back", async () => {
    const mh = await started((host) => host.model.acknowledge(10n, 2n, 3n))
    const page = mh.late("getMessages")
    await mh.transport.disconnect("blip")
    await mh.until(() => page.held(), "the page is on its way")
    mh.model.acknowledge(10n, 1n, 2n)
    mh.model.acknowledge(10n, 2n, 3n, true)
    await mh.until(() => acksOf(mh).length === 1 && acksOf(mh, "two").length === 0, "live")
    page.arrive()
    await mh.synced()
    expect(acksOf(mh)).toEqual([ADA])
    expect(acksOf(mh, "two")).toEqual([])
  })

  it("stored before this app showed them settle at the next start, or wait for their message", async () => {
    const raw = (messageId: bigint, seq: number) => ({
      ...deferredUpdateRecord(
        Update.create({
          seq,
          date: 5n,
          update: {
            oneofKind: "acknowledgement",
            acknowledgement: { chatId: 10n, userId: 2n, maxId: messageId, revision: BigInt(seq), cleared: false },
          },
        }),
      ),
      targetKey: undefined,
    })
    const mh = await boot((host) => host.model.acknowledge(10n, 1n, 2n))
    const revision = mh.model.bucketSeq("chat:10")
    await mh.seedDisk([raw(1n, revision), raw(9n, revision + 1)])
    await mh.start()
    await mh.synced()
    await mh.stop()
    // Without a connection there is no page to say it.
    await mh.start({ online: false })
    await show(mh)
    expect(acksOf(mh)).toEqual([ADA])
    // The other one's message is not on this device: it goes on waiting, by name.
    expect(await mh.disk.count("deferred_update")).toBe(1)
  })
})

describe("an ack from here", () => {
  it("shows at once, reaches the server, and is not asked for again", async () => {
    const mh = await started()
    const answer = mh.late("acknowledgeMessages")
    mh.intent("a1", ack())
    await mh.until(() => mine(mh), "at once")
    expect(mh.results("a1")).toEqual(["accepted"])
    await mh.until(() => answer.held(), "sent")
    answer.arrive()
    expect((await mh.final("a1")).status).toBe("confirmed")
    await mh.synced()
    expect(mh.model.chatState(10n).messages[0]!.acks).toEqual([1n])
    expect(acksOf(mh)).toEqual([ME])
  })

  it("and back at once: the second names the state the first made", async () => {
    const mh = await started()
    mh.intent("a1", ack())
    mh.intent("a2", ack("remove"))
    mh.intent("a3", ack())
    mh.intent("a4", ack("remove"))
    await mh.until(() => mh.ui.result("a4")?.status === "confirmed", "answered")
    await mh.synced()
    expect(mh.model.chatState(10n).messages[0]!.acks).toEqual([])
    expect(acksOf(mh)).toEqual([])
    expect(asked(mh)).toBe(4)
  })

  it("goes again when the answer is lost, and stays as another device left it since", async () => {
    const mh = await started()
    mh.endpoint.interceptor = ({ message }) =>
      message.body.oneofKind === "rpcResult" && message.body.rpcResult.result.oneofKind === "acknowledgeMessages" ? "drop-and-disconnect" : "deliver"
    mh.intent("a1", ack())
    await mh.until(() => asked(mh) === 1, "reached the server")
    mh.endpoint.interceptor = () => "deliver"
    mh.model.acknowledge(10n, 1n, 1n, true)
    expect((await mh.final("a1")).status).toBe("confirmed")
    await mh.synced()
    expect(asked(mh)).toBe(2)
    expect(mh.model.chatState(10n).messages[0]!.acks).toEqual([])
    expect(acksOf(mh)).toEqual([])
  })

  it("made without a connection goes out when there is one, also after the app was closed", async () => {
    const mh = await boot()
    await mh.start({ online: false })
    await show(mh)
    mh.intent("a1", ack())
    await mh.until(() => mine(mh), "shown")
    await mh.synced()
    await mh.stop()
    await mh.start({ online: false })
    await show(mh)
    await mh.until(() => mine(mh), "still shown")
    expect(asked(mh)).toBe(0)
    online(mh, true)
    await mh.until(() => asked(mh) === 1, "sent")
    await mh.synced()
    expect(mh.model.chatState(10n).messages[0]!.acks).toEqual([1n])
    expect(acksOf(mh)).toEqual([ME])
    expect(await mh.disk.count("pending_transaction")).toBe(0)
  })

  it("is gone again when the server refuses it", async () => {
    const mh = await started()
    mh.respond = (_method, input) =>
      input.oneofKind === "acknowledgeMessages" ? { error: { code: RpcError_Code.BAD_REQUEST, message: "no" } } : undefined
    mh.intent("a1", ack())
    expect((await mh.final("a1")).status).toBe("rejected")
    await mh.synced()
    expect(acksOf(mh)).toEqual([])
  })

  it("never writes what is not answered to the disk", async () => {
    const mh = await started()
    mh.late("acknowledgeMessages")
    mh.intent("a1", ack())
    await mh.until(() => mine(mh), "shown")
    await mh.synced()
    await mh.stop()
    await mh.start({ online: false })
    await show(mh)
    expect(acksOf(mh)).toEqual([])
  })
})
