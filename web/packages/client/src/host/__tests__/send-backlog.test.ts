import { RpcError_Code } from "@inline-chat/protocol/core"
import type { MessageRow } from "@inline/core-protocol"
import { chatId } from "@inline/ids"
import { afterEach, describe, expect, it } from "vitest"
import { ModelHost } from "./model-host"

/** The server's `MAX_IN_FLIGHT_RPC_CALLS`. */
const SERVER_LIMIT = 64
const SENDS = 80

let mh: ModelHost | undefined
afterEach(async () => {
  await mh?.dispose()
  mh = undefined
})

describe("messages written offline", () => {
  it("all go out in order when there are more than the server takes at once", async () => {
    const host = (mh = new ModelHost())
    host.model.addUser(2n, "Ada")
    host.model.addChat({ id: 10n, participants: [2n] })
    await host.seedDisk()
    await host.start({ online: false })
    host.ui.subscribeTo(3, { kind: "chatWindow", chatId: chatId(10), anchor: "latest" })
    const texts = Array.from({ length: SENDS }, (_, index) => `message ${index}`)
    texts.forEach((text, index) => host.intent(`s${index}`, { kind: "sendText", chatId: chatId(10), text, clientKey: String(5_000 + index) }))
    await host.synced()

    let unanswered = 0
    host.fail = () => (unanswered >= SERVER_LIMIT ? RpcError_Code.RATE_LIMIT : ((unanswered += 1), undefined))
    host.transport.hold()
    host.ui.post({ kind: "signal", signal: { kind: "online", online: true } })
    await host.until(() => host.transport.state === "connected", "the socket")
    for (let round = 0; round < 12; round += 1) {
      await host.time.advance(300)
      unanswered = 0
      await host.transport.release()
      host.transport.hold()
    }
    await host.transport.release()
    await host.synced()

    expect(host.ui.rows(3).filter((row) => (row as MessageRow).state !== "sent")).toEqual([])
    expect([...host.model.chats.get(10n)!.messages.values()].map((message) => message.text)).toEqual(texts)
  })
})
