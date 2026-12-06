import { describe, expect, it } from "bun:test"
import { messageDeletedPayloads } from "./sendMessageDeleted"
import { buildApnNotification, buildExpoPushMessage } from "./sendToUser"

const unencryptedSession = {
  pushContentKeyPublic: null,
  pushContentKeyId: null,
  pushContentVersion: null,
  pushContentKeyAlgorithm: null,
}

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8")

describe("message deleted push payloads", () => {
  it("splits a large delete into APNs payloads under 4 KB that carry every id once", () => {
    // Widest ids and recipient the int4 columns allow, more ids than one multi-select page.
    const threadId = "chat_2147483647"
    const messageIds = Array.from({ length: 2_000 }, (_, index) => String(2_147_483_647 - index))

    const payloads = messageDeletedPayloads(threadId, messageIds)

    expect(payloads.length).toBeGreaterThan(1)
    expect(payloads.flatMap((payload) => payload.messageIds)).toEqual(messageIds)
    for (const payload of payloads) {
      expect(payload).toMatchObject({ kind: "message_deleted", threadId })
      const apns = buildApnNotification({
        session: unencryptedSession,
        recipientUserId: 2_147_483_647,
        payload,
        silent: false,
        topic: "chat.inline.InlineIOS",
        nowSeconds: 1_000,
      })
      expect(apns).toBeDefined()
      expect(apns?.payload.messageIds).toEqual(payload.messageIds)
      expect(jsonBytes(apns)).toBeLessThan(4_096)

      const expo = buildExpoPushMessage({ to: "ExponentPushToken[test]", payload, silent: false })
      expect(jsonBytes(expo)).toBeLessThan(4_096)
    }
  })

  it("keeps a small delete in one payload and drops repeated ids", () => {
    expect(messageDeletedPayloads("chat_3", ["7", "8", "7"])).toEqual([
      { kind: "message_deleted", threadId: "chat_3", messageIds: ["7", "8"] },
    ])
    expect(messageDeletedPayloads("chat_3", [])).toEqual([])
  })

  it("fills each payload up to the budget", () => {
    const messageIds = Array.from({ length: 50 }, (_, index) => String(1_000 + index))
    const budget = 120
    const payloads = messageDeletedPayloads("chat_3", messageIds, budget)

    expect(payloads.flatMap((payload) => payload.messageIds)).toEqual(messageIds)
    for (const [index, payload] of payloads.entries()) {
      expect(jsonBytes(payload)).toBeLessThanOrEqual(budget)
      const next = payloads[index + 1]
      if (next) {
        const withNextId = { ...payload, messageIds: [...payload.messageIds, next.messageIds[0]] }
        expect(jsonBytes(withNextId)).toBeGreaterThan(budget)
      }
    }
  })
})
