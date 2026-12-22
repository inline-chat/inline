import { describe, expect, it } from "vitest"
import { ServerProtocolMessage } from "@inline-chat/protocol/core"
import { userId } from "@inline/ids"
import { AuthStore } from "../../auth"
import { Db } from "../../database"
import { RealtimeClient } from "../realtime"
import { getMe } from "../transactions"
import { MockTransport } from "../transport/mock-transport"

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

describe("the realtime event loop", () => {
  it("keeps handling events after one fails to apply", async () => {
    const transport = new MockTransport()
    let throwOnce = true
    const sync = {
      connectionOpened: async () => {},
      connectionInterrupted() {},
      stop: async () => {},
      processPush: async () => {
        if (!throwOnce) return
        throwOnce = false
        // A failed commit (storage full) while applying a live update.
        throw new Error("commit failed")
      },
      processAnswer: async () => {},
    }
    const client = new RealtimeClient({
      auth: new AuthStore(),
      db: new Db({ autoHydrate: false }),
      transport,
      url: "ws://x",
      sync: sync as unknown as ConstructorParameters<typeof RealtimeClient>[0]["sync"],
    })
    await client.startSession({ token: "t", userId: userId(1) })
    await transport.connect()
    await transport.emitMessage(ServerProtocolMessage.create({ id: 1n, body: { oneofKind: "connectionOpen", connectionOpen: {} } }))
    await tick()
    await transport.emitMessage(
      ServerProtocolMessage.create({
        id: 2n,
        body: { oneofKind: "message", message: { payload: { oneofKind: "update", update: { updates: [] } } } },
      } as Parameters<typeof ServerProtocolMessage.create>[0]),
    )
    await tick()
    const result = client.execute(getMe()).then(
      () => "resolved",
      (error: unknown) => `rejected ${String(error)}`,
    )
    await tick()
    const sent = transport.sent.at(-1)!
    await transport.emitMessage(
      ServerProtocolMessage.create({
        id: 3n,
        body: {
          oneofKind: "rpcResult",
          rpcResult: { reqMsgId: sent.id, result: { oneofKind: "getMe", getMe: { user: { id: 1n, firstName: "a" } } } },
        },
      } as Parameters<typeof ServerProtocolMessage.create>[0]),
    )
    expect(await Promise.race([result, tick(500).then(() => "pending")])).toBe("resolved")
  })
})
