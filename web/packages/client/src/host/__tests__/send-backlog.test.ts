import { RpcError_Code } from "@inline-chat/protocol/core"
import { chatId } from "@inline/ids"
import { afterEach, describe, expect, it } from "vitest"
import { ModelHost } from "./model-host"

/** The server's `MAX_IN_FLIGHT_RPC_CALLS`. */
const SERVER_LIMIT = 64
const CHATS = 80

let mh: ModelHost | undefined
afterEach(async () => {
  await mh?.dispose()
  mh = undefined
})

describe("messages written offline", () => {
  it("all go out when there are more than the server takes at once", async () => {
    const host = (mh = new ModelHost())
    host.model.addUser(2n, "Ada")
    // One chat's messages go out one after the other (`send-order.test.ts`); many chats' go side by side.
    const chats = Array.from({ length: CHATS }, (_, index) => 100n + BigInt(index))
    for (const id of chats) host.model.addChat({ id, participants: [2n] })
    await host.seedDisk()
    await host.start({ online: false })
    chats.forEach((id, index) => host.intent(`s${id}`, { kind: "sendText", chatId: chatId(id), text: `to ${id}`, clientKey: String(5_000 + index) }))
    await host.synced()

    let unanswered = 0
    let most = 0
    host.fail = () => {
      if (unanswered >= SERVER_LIMIT) return RpcError_Code.RATE_LIMIT
      most = Math.max(most, (unanswered += 1))
      return undefined
    }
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

    expect(chats.map((id) => host.results(`s${id}`).at(-1))).toEqual(chats.map(() => "confirmed"))
    expect(chats.map((id) => [...host.model.chats.get(id)!.messages.values()].map((message) => message.text))).toEqual(
      chats.map((id) => [`to ${id}`]),
    )
    expect(most).toBeGreaterThan(20)
  })
})
