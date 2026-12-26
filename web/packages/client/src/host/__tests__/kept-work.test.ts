import { RpcError_Code } from "@inline-chat/protocol/core"
import type { Intent, MessageRow } from "@inline/core-protocol"
import { chatId as makeChatId, messageId as makeMessageId } from "@inline/ids"
import { afterEach, describe, expect, it } from "vitest"
import { ModelHost } from "./model-host"

/**
 * What the server cannot take twice, done without a connection: it is still
 * there, shown and to be sent, after the app was closed; and what may have
 * reached the server is never sent again.
 */

const running: ModelHost[] = []
afterEach(async () => {
  for (const host of running.splice(0)) await host.dispose()
})

const chat = makeChatId(10)
const id = (value: number) => makeMessageId(value)

const boot = async () => {
  const mh = new ModelHost()
  running.push(mh)
  mh.model.addUser(2n, "Ada")
  mh.model.addChat({ id: 10n, title: "Design", participants: [2n] })
  mh.model.postMessage({ chatId: 10n, fromId: 2n, text: "one" })
  mh.model.postMessage({ chatId: 10n, fromId: 2n, text: "two" })
  mh.model.postMessage({ chatId: 10n, fromId: 1n, text: "mine" })
  await mh.seedDisk()
  return mh
}

const show = async (mh: ModelHost) => {
  mh.ui.subscribeTo(2, { kind: "chatWindow", chatId: chat, anchor: "latest" })
  await mh.until(() => rows(mh).length > 0, "window")
}
const rows = (mh: ModelHost) => mh.ui.rows(2).filter((row): row is MessageRow => row.kind === "message")
const texts = (mh: ModelHost) => rows(mh).map((row) => row.text)
const online = (mh: ModelHost) => mh.ui.post({ kind: "signal", signal: { kind: "online", online: true } })
const sent = (mh: ModelHost) => mh.extraRpcs.map(({ input }) => input.oneofKind)

const edit = (text: string): Intent => ({ kind: "editText", chatId: chat, messageId: id(3), text })
const react: Intent = { kind: "react", chatId: chat, messageId: id(2), emoji: "👍", action: "add" }
const remove: Intent = { kind: "deleteMessages", chatId: chat, messageIds: [id(1)] }

/** Do these without a connection, then close the app. */
const doneOffline = async (mh: ModelHost, intents: Record<string, Intent>) => {
  await mh.start({ online: false })
  for (const [tx, intent] of Object.entries(intents)) mh.intent(tx, intent)
  await mh.until(() => Object.keys(intents).every((tx) => mh.ui.result(tx)?.status === "accepted"), "accepted")
  await mh.synced()
  await mh.stop()
}

describe("work done without a connection, after a restart", () => {
  it("shows at once, and goes out once and in order", async () => {
    const mh = await boot()
    await doneOffline(mh, { e1: edit("first"), e2: edit("second"), r1: react, d1: remove })
    await mh.start({ online: false })
    await show(mh)
    expect(texts(mh)).toEqual(["two", "second"])
    expect(rows(mh)[0]!.reactions?.[0]?.mine).toBe(true)
    expect(rows(mh)[1]!.editWaiting).toBe(true)
    expect(sent(mh)).toEqual([])

    online(mh)
    await mh.until(() => sent(mh).length === 4, "sent")
    await mh.synced()
    expect(sent(mh)).toEqual(["editMessage", "editMessage", "addReaction", "deleteMessages"])
    expect(mh.model.chatState(10n).messages.map(({ text }) => text)).toEqual(["two", "second"])
    expect(texts(mh)).toEqual(["two", "second"])
    expect(rows(mh)[1]!.editWaiting).toBeUndefined()
    expect(await mh.disk.count("pending_transaction")).toBe(0)
  })

  it("survives a second restart before the connection is back", async () => {
    const mh = await boot()
    await doneOffline(mh, { e1: edit("kept") })
    await mh.start({ online: false })
    await mh.synced()
    await mh.stop()
    await mh.start()
    await mh.until(() => sent(mh).length === 1, "sent")
    await mh.synced()
    expect(mh.model.chatState(10n).messages.at(-1)!.text).toBe("kept")
    expect(await mh.disk.count("pending_transaction")).toBe(0)
  })

  it("is not sent again once the server may have it", async () => {
    const mh = await boot()
    await doneOffline(mh, { e1: edit("on the wire") })
    await mh.start({ online: false })
    mh.late("editMessage")
    online(mh)
    await mh.until(() => sent(mh).length === 1, "went out")
    await mh.time.settle()
    expect(await mh.disk.count("pending_transaction")).toBe(0)
    await mh.stop()
    await mh.start()
    await mh.synced()
    expect(sent(mh)).toEqual(["editMessage"])
  })

  it("a pin and a forward go in the order they were made, also with an unpin between", async () => {
    const mh = await boot()
    const asked: string[] = []
    mh.respond = (_method, input) => {
      if (input.oneofKind === "pinMessage") {
        asked.push(`${input.pinMessage.unpin ? "unpin" : "pin"} ${input.pinMessage.messageId}`)
        return { result: { oneofKind: "pinMessage", pinMessage: { updates: [] } } }
      }
      if (input.oneofKind !== "forwardMessages") return undefined
      asked.push("forward")
      return { result: { oneofKind: "forwardMessages", forwardMessages: { updates: [] } } }
    }
    await doneOffline(mh, {
      p1: { kind: "pinMessage", chatId: chat, messageId: id(1) },
      p2: { kind: "pinMessage", chatId: chat, messageId: id(1), unpin: true },
      p3: { kind: "pinMessage", chatId: chat, messageId: id(2) },
      f1: { kind: "forwardMessages", chatId: chat, messageIds: [id(1)], toChatId: chat },
    })
    await mh.start()
    await mh.until(() => asked.length === 4, "sent")
    expect(asked.filter((what) => what !== "forward")).toEqual(["pin 1", "unpin 1", "pin 2"])
    expect(await mh.disk.count("pending_transaction")).toBe(0)
  })

  it("the page that asked follows it into the next core", async () => {
    const mh = await boot()
    await doneOffline(mh, { e1: edit("handed over") })
    // Closing said nothing about it: it goes on.
    expect(mh.results("e1")).toEqual(["accepted"])
    await mh.start({ online: false })
    await mh.until(() => mh.ui.result("e1") != null, "known to the next core")
    mh.intent("e1", edit("handed over"))
    online(mh)
    expect((await mh.final("e1")).status).toBe("confirmed")
    await mh.synced()
    expect(sent(mh)).toEqual(["editMessage"])
  })

  it("a refusal puts back what was there, and is not tried again", async () => {
    const mh = await boot()
    mh.fail = (input) => (input.oneofKind === "editMessage" ? RpcError_Code.BAD_REQUEST : undefined)
    await doneOffline(mh, { e1: edit("refused") })
    await mh.start({ online: false })
    await show(mh)
    expect(texts(mh).at(-1)).toBe("refused")
    online(mh)
    expect(await mh.final("e1")).toMatchObject({ status: "rejected", reason: "server" })
    await mh.until(() => texts(mh).at(-1) === "mine", "back")
    expect(await mh.disk.count("pending_transaction")).toBe(0)
  })
})

it("with a connection nothing extra is written", async () => {
  const mh = await boot()
  await mh.start()
  mh.late("editMessage")
  mh.intent("e1", edit("now"))
  await mh.until(() => sent(mh).length === 1, "sent")
  expect(await mh.disk.count("pending_transaction")).toBe(0)
})
