import { MessageType } from "@protobuf-ts/runtime"
import { describe, expect, test } from "bun:test"
import * as P from "../src/core.js"

// Captured with the cursor-only bindings before adding per-message ACKs.
const legacyClear = Uint8Array.of(8, 137, 1, 210, 8, 12, 10, 4, 26, 2, 8, 100, 16, 40, 24, 1, 32, 8)
const legacyResult = Uint8Array.of(
  8, 123, 210, 8, 21, 10, 19, 8, 9, 138, 3, 14, 8, 100, 16, 1, 24, 40, 42, 4, 18, 2, 8, 100, 48, 8,
)

describe("ACK wire compatibility", () => {
  test("old clears retain their revision and an exact write has no legacy target", () => {
    const request = P.RpcCall.fromBinary(legacyClear)
    expect(request.method).toBe(P.Method.ACKNOWLEDGE_MESSAGES)
    if (request.input.oneofKind !== "acknowledgeMessages") throw new Error("Missing ACK request")
    const input = request.input.acknowledgeMessages
    expect(input).toEqual({
      peerId: { type: { oneofKind: "chat", chat: { chatId: 100n } } },
      maxId: 40n, clear: true, expectedRevision: 8n,
    })
    const old = new MessageType<Omit<P.AcknowledgeMessagesInput, "messageId">>(
      "LegacyRequest", P.AcknowledgeMessagesInput.fields.filter(field => field.no <= 4),
    )
    const modern = P.AcknowledgeMessagesInput.toBinary({ ...input, maxId: 0n, messageId: 35n })
    expect(old.fromBinary(modern, { readUnknownField: false })).toEqual({ ...input, maxId: 0n })
    expect(P.AcknowledgeMessagesInput.fromBinary(modern).messageId).toBe(35n)
  })

  test("undo on 35 shares one update with the unchanged legacy marker on 40", () => {
    const result = P.RpcResult.fromBinary(legacyResult)
    if (result.result.oneofKind !== "acknowledgeMessages") throw new Error("Missing ACK result")
    const [update] = result.result.acknowledgeMessages.updates
    if (update?.update.oneofKind !== "acknowledgement") throw new Error("Missing ACK update")
    const marker = update.update.acknowledgement
    expect(update.seq).toBe(9)
    expect(marker).toEqual({
      chatId: 100n, userId: 1n, maxId: 40n, revision: 8n, cleared: false,
      peerId: { type: { oneofKind: "chat", chat: { chatId: 100n } } },
    })
    const old = new MessageType<Omit<P.ChatAcknowledgement, "messageAck">>(
      "LegacyMarker", P.ChatAcknowledgement.fields.filter(field => field.no <= 7),
    )
    const undo = { messageId: 35n, userId: 1n, revision: 9n, cleared: true }
    const modern = P.ChatAcknowledgement.toBinary({ ...marker, messageAck: undo })
    expect(old.fromBinary(modern, { readUnknownField: false })).toEqual(marker)
    expect(P.ChatAcknowledgement.fromBinary(modern).messageAck).toEqual(undo)
  })
})
