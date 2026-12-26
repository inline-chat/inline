import { Method } from "@inline-chat/protocol/core"
import { afterEach, expect, it, vi } from "vitest"
import { ScriptedTransport } from "../../testing/scripted-transport"
import { ProtocolClient } from "./protocol-client"

afterEach(() => vi.useRealTimers())

it("gives no two calls one ID when the clock steps back a second", async () => {
  vi.useFakeTimers()
  const transport = new ScriptedTransport({ connectPolicy: "accept" })
  const ids: bigint[] = []
  transport.onClientMessage((message) => void ids.push(message.id))
  const client = new ProtocolClient({ transport, getConnectionInit: () => null })
  await client.startTransport()
  await vi.advanceTimersByTimeAsync(10)
  const now = Date.UTC(2026, 11, 26, 9)
  for (const at of [now, now - 1_000, now]) {
    vi.setSystemTime(at)
    await client.sendRpc(Method.GET_ME, { oneofKind: "getMe", getMe: {} })
  }
  await client.stopTransport()
  expect(ids).toHaveLength(3)
  expect(new Set(ids).size).toBe(3)
})
