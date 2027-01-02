import { messageDeletedPayloads } from "./sendMessageDeleted"
import { describe, expect, it } from "bun:test"
import { generateKeyPairSync } from "node:crypto"
import {
  decryptSendMessagePushContentForTests,
  encryptSendMessagePushContent,
  PUSH_CONTENT_ALERT_VERSION,
  PUSH_CONTENT_ALGORITHM,
  PUSH_CONTENT_VERSION,
  type EncryptedAlertPushContent,
  type EncryptedAndroidPushContent,
  type EncryptedPushContentEnvelope,
} from "./pushContentEncryption"
import { maxNotificationNameBytes, messageNotificationBody, notificationText } from "./messagePreview"
import {
  ApnTokenRejectionGuard,
  buildApnBadgeNotification,
  buildApnNotification,
  buildExpoPushMessage,
  buildFcmMessage,
  shouldClearApplePushTokenForFailures,
  shouldPlayNotificationSound,
  uniquePushSessions,
} from "./sendToUser"

const unencryptedSession = {
  pushContentKeyPublic: null,
  pushContentKeyId: null,
  pushContentVersion: null,
  pushContentKeyAlgorithm: null,
}

describe("sendToUser notification sound", () => {
  it("plays sound by default", () => {
    expect(shouldPlayNotificationSound({ silent: false })).toBe(true)
  })

  it("omits sound when notifications are silent", () => {
    expect(shouldPlayNotificationSound({ silent: true })).toBe(false)
  })

  it("keeps urgent nudges audible", () => {
    expect(shouldPlayNotificationSound({ silent: true, isUrgentNudge: true })).toBe(true)
  })
})

describe("sendToUser invalid APN tokens", () => {
  it("clears tokens only when every APN failure proves the token is invalid", () => {
    expect(shouldClearApplePushTokenForFailures([{ status: 410 }])).toBe(true)
    expect(shouldClearApplePushTokenForFailures([{ response: { reason: "BadDeviceToken" } }])).toBe(true)
    expect(
      shouldClearApplePushTokenForFailures([
        { response: { reason: "Unregistered" } },
        { response: { reason: "DeviceTokenNotForTopic" } },
      ]),
    ).toBe(true)

    expect(shouldClearApplePushTokenForFailures([])).toBe(false)
    expect(shouldClearApplePushTokenForFailures([{ status: 500 }])).toBe(false)
    expect(
      shouldClearApplePushTokenForFailures([
        { response: { reason: "BadDeviceToken" } },
        { status: 500, response: { reason: "InternalServerError" } },
      ]),
    ).toBe(false)
  })
})

describe("APNs token rejection guard", () => {
  it("pauses token release when APNs rejects every token, as a misconfigured provider does", () => {
    let now = 0
    const guard = new ApnTokenRejectionGuard(60_000, 3, () => now)
    expect(guard.record("rejected")).toBe(true)
    expect(guard.record("rejected")).toBe(true)
    expect(guard.record("rejected")).toBe(false)
    // Any delivery in the window proves the provider works; rejections are per device again.
    expect(guard.record("delivered")).toBe(true)
    expect(guard.record("rejected")).toBe(true)
    now = 120_000
    expect(guard.record("rejected")).toBe(true)
  })

  it("never treats provider configuration errors as dead tokens", () => {
    expect(shouldClearApplePushTokenForFailures([{ status: 400, response: { reason: "TopicDisallowed" } }])).toBe(false)
    expect(shouldClearApplePushTokenForFailures([{ status: 403, response: { reason: "InvalidProviderToken" } }])).toBe(
      false,
    )
  })
})

describe("sendToUser Expo payloads", () => {
  it("keeps Android content generic while preserving urgent delivery and navigation", () => {
    const message = buildExpoPushMessage({
      to: "ExponentPushToken[test]",
      silent: true,
      payload: {
        kind: "send_message",
        senderUserId: 42,
        senderDisplayName: "Inline Bot",
        senderProfilePhotoUrl: "https://cdn.inline.chat/avatar.png",
        threadId: "100",
        title: "Inline Bot",
        body: "Heads up",
        subtitle: "General",
        isThread: true,
        isReplyThread: true,
        messageId: "900",
        isUrgentNudge: true,
      },
    })

    expect(message).toMatchObject({
      to: "ExponentPushToken[test]",
      title: "New message",
      body: "Open Inline to read it.",
      sound: "default",
      priority: "high",
      channelId: "urgent",
      data: {
        kind: "send_message",
        senderUserId: 42,
        threadId: "100",
        isThread: true,
        isReplyThread: true,
        messageId: "900",
        isUrgentNudge: true,
      },
    })
  })

  it("routes silent alerts to the silent Android channel", () => {
    const message = buildExpoPushMessage({
      to: "ExponentPushToken[test]",
      silent: true,
      payload: {
        kind: "alert",
        senderUserId: 42,
        threadId: "100",
        title: "Inline",
        body: "Something changed",
      },
    })

    expect(message).toMatchObject({
      sound: undefined,
      priority: "default",
      channelId: "messages_silent",
    })
  })

  it("omits content and identity details from experimental Expo notifications", () => {
    const message = buildExpoPushMessage({
      to: "ExponentPushToken[test]",
      silent: false,
      payload: {
        kind: "send_message",
        senderUserId: 42,
        senderDisplayName: "\uFEFF Inline\nBot ",
        threadId: "100",
        title: "\uFEFF Inline\nBot ",
        body: " First\r\n Second\n\n\n\tThird ",
        subtitle: " Product\nUpdates ",
        messageId: "900",
      },
    })

    expect(message).toMatchObject({
      title: "New message",
      body: "Open Inline to read it.",
    })
  })

  it("falls back from empty titles and omits empty optional identity fields", () => {
    const message = buildExpoPushMessage({
      to: "ExponentPushToken[test]",
      silent: false,
      payload: {
        kind: "send_message",
        senderUserId: 42,
        senderDisplayName: " \n ",
        threadId: "100",
        title: " \n ",
        body: "Hello",
        subtitle: " \n ",
        threadEmoji: " \n ",
        messageId: "900",
      },
    })

    expect(message?.title).toBe("New message")
    expect(message?.subtitle).toBeUndefined()
    expect(message?.data?.["senderDisplayName"]).toBeUndefined()
    expect(message?.data?.["threadEmoji"]).toBeUndefined()
  })
})

describe("notification provider privacy", () => {
  for (const kind of ["send_message", "alert"] as const) {
    it(`omits all authored content from generic ${kind} payloads`, () => {
      const secret = "synthetic-private-content"
      const payload = { kind, senderUserId: 42, threadId: "100", messageId: "900",
        title: secret, body: secret, subtitle: secret, threadEmoji: secret,
        senderDisplayName: secret, senderProfilePhotoUrl: `https://example.com/${secret}` }
      const outputs = [
        buildExpoPushMessage({ to: "ExponentPushToken[test]", payload, silent: false }),
        buildApnNotification({ session: unencryptedSession, payload, recipientUserId: 12,
          silent: false, topic: "chat.inline.Inline", nowSeconds: 100 }),
      ]
      for (const output of outputs) {
        expect(output).toBeDefined()
        expect(JSON.stringify(output)).not.toContain(secret)
        expect(JSON.stringify(output)).toContain("100")
      }
    })
  }
})

describe("sendToUser alert payloads", () => {
  const alert = {
    kind: "alert" as const, senderUserId: 12, chatId: 34, threadId: "chat_34",
    title: "Mo created a Linear issue", subtitle: "Fix pushes", body: "the burst test", isThread: true,
  }

  it("encrypts real alert text for clients that render alerts and routes it through the extension", () => {
    const recipient = generateKeyPairSync("x25519")
    const notification = buildApnNotification({
      recipientUserId: 99,
      session: {
        pushContentKeyPublic: recipient.publicKey.export({ format: "der", type: "spki" }).subarray(-32),
        pushContentKeyId: "ios-x25519-v1", pushContentVersion: PUSH_CONTENT_ALERT_VERSION,
        pushContentKeyAlgorithm: PUSH_CONTENT_ALGORITHM,
      },
      payload: alert, silent: false, topic: "chat.inline.Inline", nowSeconds: 500,
    })!
    const compiled = JSON.parse(JSON.stringify(notification)) as Record<string, unknown> & { aps: Record<string, unknown> }
    expect(compiled.aps["mutable-content"]).toBe(1)
    expect(compiled["recipientUserId"]).toBe("99")
    expect(JSON.stringify(compiled)).not.toContain("Linear issue")
    expect(notification.expiry).toBe(500 + 24 * 60 * 60)
    const decrypted = decryptSendMessagePushContentForTests<EncryptedAlertPushContent>({
      privateKey: recipient.privateKey, envelope: notification.payload.encryptedContent,
    })
    expect(decrypted).toMatchObject({ kind: "alert", title: alert.title, body: alert.body, subtitle: alert.subtitle,
      threadId: "chat_34", isThread: true })
  })

  it("keeps the generic alert for clients that cannot render encrypted alerts, still through the extension", () => {
    const recipient = generateKeyPairSync("x25519")
    const notification = buildApnNotification({
      recipientUserId: 99,
      session: {
        pushContentKeyPublic: recipient.publicKey.export({ format: "der", type: "spki" }).subarray(-32),
        pushContentKeyId: "ios-x25519-v1", pushContentVersion: PUSH_CONTENT_VERSION,
        pushContentKeyAlgorithm: PUSH_CONTENT_ALGORITHM,
      },
      payload: alert, silent: false, topic: "chat.inline.Inline", nowSeconds: 500,
    })!
    const compiled = JSON.parse(JSON.stringify(notification)) as Record<string, unknown> & { aps: Record<string, unknown> }
    expect(compiled["encryptedContent"]).toBeUndefined()
    expect(compiled.aps["mutable-content"]).toBe(1)
    expect(compiled["recipientUserId"]).toBe("99")
  })

  it("collapses repeated pushes of one message and expires visible pushes after a day", () => {
    const notification = buildApnNotification({
      recipientUserId: 99, session: unencryptedSession,
      payload: { kind: "send_message", senderUserId: 1, threadId: "chat_7", messageId: "19", title: "A", body: "b" },
      silent: false, topic: "chat.inline.Inline", nowSeconds: 1_000,
    })!
    expect(notification.collapseId).toBe("chat_7:19")
    expect(notification.expiry).toBe(1_000 + 24 * 60 * 60)
  })
})

describe("sendToUser payloads for Google's push service", () => {
  const recipient = generateKeyPairSync("x25519")
  const session = {
    pushContentKeyPublic: recipient.publicKey.export({ format: "der", type: "spki" }).subarray(-32),
    pushContentKeyId: "x25519:0011223344556677",
    pushContentVersion: PUSH_CONTENT_ALERT_VERSION,
    pushContentKeyAlgorithm: PUSH_CONTENT_ALGORITHM,
  }
  const secret = "synthetic-private-content"
  const message = {
    kind: "send_message" as const, senderUserId: 42, senderDisplayName: `Alex ${secret}`, threadId: "chat_7", messageId: "19",
    title: secret, body: `${secret} body`, isThread: true, photoUrl: `https://media.inline.chat/${secret}`,
  }
  const build = (input: Partial<Parameters<typeof buildFcmMessage>[0]> = {}) =>
    buildFcmMessage({ session, fid: "device", recipientUserId: 12, payload: message, silent: false, ...input })
  const open = (built: ReturnType<typeof build>) =>
    decryptSendMessagePushContentForTests<EncryptedAndroidPushContent>({
      privateKey: recipient.privateKey,
      envelope: JSON.parse(built!.data["encryptedContent"]!) as EncryptedPushContentEnvelope,
    })
  const size = (data: Record<string, string>) =>
    Object.entries(data).reduce((sum, [key, value]) => sum + Buffer.byteLength(key) + Buffer.byteLength(value), 0)

  it("sends nothing for the number on the iPhone's icon, and a read as just that", () => {
    expect(build({ payload: { kind: "badge", threadId: "chat_5" } })).toBeUndefined()
    const read = { kind: "messages_read" as const, threadId: "chat_5", readUpToMessageId: "3" }
    expect(open(build({ payload: { ...read, badgeFollows: true } }))).toEqual(read)
  })

  it("shows Google only who it is for, and wakes the phone", () => {
    const built = build({ syncOps: { read: [{ threadId: "chat_5", upTo: "3" }], deleted: [] } })!
    expect(Object.keys(built)).toEqual(["fid", "data", "android"])
    expect(Object.keys(built.data).toSorted()).toEqual(["encryptedContent", "recipientUserId"])
    expect(built.data["recipientUserId"]).toBe("12")
    expect(built.android).toEqual({ priority: "HIGH", ttl: "86400s" })
    expect(JSON.stringify(built)).not.toContain(secret)
    expect(JSON.stringify(built)).not.toContain("chat_7")
    expect(open(built)).toMatchObject({
      kind: "send_message", threadId: "chat_7", messageId: "19", title: secret, body: `${secret} body`, isThread: true,
      photoUrl: message.photoUrl, sync: { read: [{ threadId: "chat_5", upTo: "3" }] },
    })
  })

  it("says what should be heard", () => {
    expect(open(build())).not.toHaveProperty("silent")
    expect(open(build({ silent: true }))).toMatchObject({ silent: true })
    const nudge = open(build({ silent: true, payload: { ...message, isUrgentNudge: true } }))
    expect(nudge).toMatchObject({ urgent: true })
    expect(nudge).not.toHaveProperty("silent")
  })

  it("tells of reads and deletions without waking a sleeping phone", () => {
    const read = build({ payload: { kind: "messages_read", threadId: "chat_7", readUpToMessageId: "19" } })!
    expect(read.android.priority).toBe("NORMAL")
    expect(open(read)).toEqual({ kind: "messages_read", threadId: "chat_7", readUpToMessageId: "19" })
    const deleted = build({ payload: { kind: "message_deleted", threadId: "chat_7", messageIds: ["18", "19"] } })!
    expect(open(deleted)).toEqual({ kind: "message_deleted", threadId: "chat_7", messageIds: ["18", "19"] })
    expect(build({ payload: { kind: "message_deleted", threadId: "chat_7", messageIds: [] } })).toBeUndefined()
  })

  it("takes as many deletions as go to a phone at once", () => {
    const ids = Array.from({ length: 2_000 }, (_, index) => String(2_147_483_647 - index))
    const all = messageDeletedPayloads("chat_2147483647", ids).map((payload) => build({ recipientUserId: 2_147_483_647, payload })!)
    for (const one of all) expect(size(one.data)).toBeLessThanOrEqual(4_096)
    expect(all.flatMap((one) => (open(one) as { messageIds?: string[] }).messageIds ?? [])).toEqual(ids)
  })

  it("leaves out what matters least when it is too much for one push", () => {
    const deleted = [{ threadId: "chat_5", ids: Array.from({ length: 400 }, (_, id) => String(100_000 + id)) }]
    const withoutSync = build({ syncOps: { read: [], deleted } })!
    expect(size(withoutSync.data)).toBeLessThanOrEqual(4_096)
    expect(open(withoutSync)).not.toHaveProperty("sync")
    expect(open(withoutSync)).toMatchObject({ photoUrl: message.photoUrl })

    const withoutPhoto = build({ payload: { ...message, photoUrl: "https://example.com/" + "a".repeat(4_000) } })!
    expect(open(withoutPhoto)).toMatchObject({ body: `${secret} body` })
    expect(open(withoutPhoto)).not.toHaveProperty("photoUrl")

    const name = "😀".repeat(256)
    const longest = build({
      payload: { ...message, title: name, senderDisplayName: name, body: "😀".repeat(1_000), subtitle: name,
        senderProfilePhotoUrl: "https://example.com/" + "a".repeat(600), photoUrl: "https://example.com/" + "a".repeat(900) },
    })!
    expect(size(longest.data)).toBeLessThanOrEqual(4_096)
    expect(open(longest)).toMatchObject({ kind: "send_message", messageId: "19" })
  })

  it("sends nothing that can't be encrypted", () => {
    expect(build({ session: unencryptedSession })).toBeUndefined()
  })
})

describe("sendToUser APN payloads", () => {
  it("carries photo capabilities only inside encrypted Apple content", () => {
    const recipient = generateKeyPairSync("x25519")
    const payload = {
      kind: "send_message" as const, senderUserId: 42, threadId: "chat_7", messageId: "19",
      title: "Alex", body: "🖼️ Front\nentrance", photoUrl: "https://media.inline.chat/private-photo?sig=secret",
    }
    const session = {
      pushContentKeyPublic: recipient.publicKey.export({ format: "der", type: "spki" }).subarray(-32),
      pushContentKeyId: "ios-x25519-v1", pushContentVersion: PUSH_CONTENT_VERSION,
      pushContentKeyAlgorithm: PUSH_CONTENT_ALGORITHM,
    }
    const encrypted = buildApnNotification({ session, payload, recipientUserId: 12, silent: false,
      topic: "chat.inline.Inline", nowSeconds: 100 })!
    expect(JSON.stringify(encrypted)).not.toContain("private-photo")
    const decrypted = decryptSendMessagePushContentForTests({ privateKey: recipient.privateKey,
      envelope: encrypted.payload.encryptedContent })
    expect(decrypted.photoUrl).toBe(payload.photoUrl)
    expect(decrypted.body).toBe(payload.body)
    const plaintext = buildApnNotification({ session: unencryptedSession, payload, recipientUserId: 12,
      silent: false, topic: "chat.inline.Inline", nowSeconds: 100 })!
    expect(JSON.stringify(plaintext)).not.toContain("private-photo")
    expect(JSON.stringify(buildExpoPushMessage({ to: "ExponentPushToken[test]", payload, silent: false }))).not.toContain("private-photo")
    const failed = buildApnNotification({ session, payload, recipientUserId: 12, silent: false,
      topic: "chat.inline.Inline", nowSeconds: 100, encrypt: () => { throw new Error("no key") } })!
    expect(JSON.stringify(failed)).not.toContain("private-photo")
  })

  it("drops an optional photo before losing an encrypted caption to the APNs size fallback", () => {
    const recipient = generateKeyPairSync("x25519")
    let encryptions = 0
    const notification = buildApnNotification({
      session: { pushContentKeyPublic: recipient.publicKey.export({ format: "der", type: "spki" }).subarray(-32),
        pushContentKeyId: "ios-x25519-v1", pushContentVersion: PUSH_CONTENT_VERSION,
        pushContentKeyAlgorithm: PUSH_CONTENT_ALGORITHM },
      recipientUserId: 12, silent: true, topic: "chat.inline.Inline", nowSeconds: 100,
      payload: { kind: "send_message", senderUserId: 42, threadId: "chat_7", messageId: "19",
        title: "Alex", body: "🖼️ Caption\nSecond line", photoUrl: "https://example.com/" + "a".repeat(4000) },
      encrypt: (input) => { encryptions++; return encryptSendMessagePushContent(input) },
    })!
    expect(encryptions).toBe(2)
    expect(Buffer.byteLength(JSON.stringify(notification))).toBeLessThanOrEqual(4096)
    const decrypted = decryptSendMessagePushContentForTests({ privateKey: recipient.privateKey,
      envelope: notification.payload.encryptedContent })
    expect(decrypted.photoUrl).toBeUndefined()
    expect(decrypted.body).toBe("🖼️ Caption\nSecond line")
    expect(decrypted.messageId).toBe("19")
    expect(notification.sound).toBeUndefined()
    expect(notification.payload.recipientUserId).toBe("12")
  })

  it("fits valid long Unicode identities and media captions into the actual encrypted APNs payload", () => {
    const recipient = generateKeyPairSync("x25519")
    const publicKey = recipient.publicKey.export({ format: "der", type: "spki" }).subarray(-32)
    const senderName = notificationText("😀".repeat(256), maxNotificationNameBytes)
    const payload = {
      kind: "send_message" as const,
      senderUserId: 12,
      senderDisplayName: senderName,
      senderHasProfilePhoto: true,
      senderProfilePhotoUrl: "https://api.inline.chat/files/photo/" + "a".repeat(24) + "?expires=1999999999&signature=" + "b".repeat(43),
      title: "😀".repeat(150),
      body: senderName + ": " + messageNotificationBody({ mediaType: "photo", messageText: "Caption\nSecond " + "😀".repeat(240) }),
      threadId: "chat_34",
      messageId: "90",
      threadEmoji: "😀".repeat(20),
      isThread: true,
    }
    for (const encrypted of [false, true]) {
      const notification = buildApnNotification({
        recipientUserId: 99,
        session: encrypted ? {
          pushContentKeyPublic: publicKey, pushContentKeyId: "ios-x25519-v1",
          pushContentVersion: PUSH_CONTENT_VERSION, pushContentKeyAlgorithm: PUSH_CONTENT_ALGORITHM,
        } : unencryptedSession,
        payload, silent: false, topic: "chat.inline.Inline", nowSeconds: 500,
      })!
      expect(Buffer.byteLength(JSON.stringify(notification), "utf8")).toBeLessThanOrEqual(4_096)
      expect(notification.payload.recipientUserId).toBe("99")
      if (encrypted) {
        expect(notification.payload.encryptedContent).toBeDefined()
        const content = decryptSendMessagePushContentForTests({
          privateKey: recipient.privateKey, envelope: notification.payload.encryptedContent,
        })
        expect(content.body).toContain("🖼️ Caption\nSecond")
        expect(content.sender.displayName).toBe(senderName)
        expect(content.sender.hasProfilePhoto).toBe(true)
        expect(content.threadId).toBe("chat_34")
        expect(content.messageId).toBe("90")
        expect(JSON.stringify(notification)).not.toContain("Caption")
      }
    }
  })

  it("keeps unsupported alert content generic", () => {
    const notification = buildApnNotification({
      recipientUserId: 99,
      session: unencryptedSession,
      payload: {
        kind: "alert",
        senderUserId: 12,
        threadId: "chat_34",
        title: " Inline\nBot ",
        subtitle: " Product\nUpdates ",
        body: " First\r\n Second\n\n\n\tThird ",
      },
      silent: false,
      topic: "chat.inline.Inline",
      nowSeconds: 500,
    })!

    const compiled = JSON.parse(JSON.stringify(notification)) as { aps: { alert: unknown } }
    expect(compiled.aps.alert).toEqual({
      title: "Inline",
      body: "Open Inline to see the update.",
      "loc-key": "Open Inline to see the update.",
    })
    expect(Buffer.byteLength(JSON.stringify(notification), "utf8")).toBeLessThanOrEqual(4_096)
  })

  it("uses a small private fallback when optional metadata exceeds the final serialized budget", () => {
    let reportedBytes = 0
    const notification = buildApnNotification({
      recipientUserId: 99,
      session: {
        pushContentKeyPublic: Buffer.alloc(32), pushContentKeyId: "key",
        pushContentVersion: PUSH_CONTENT_VERSION, pushContentKeyAlgorithm: PUSH_CONTENT_ALGORITHM,
      },
      payload: {
        kind: "send_message", senderUserId: 12, threadId: "chat_34", messageId: "90",
        title: "Secret sender", body: "Secret message", isUrgentNudge: true,
      },
      silent: true, topic: "chat.inline.Inline", nowSeconds: 500,
      encrypt: () => ({
        version: 1, algorithm: PUSH_CONTENT_ALGORITHM, ephemeralPublicKey: "key",
        salt: "salt", iv: "iv", tag: "tag", ciphertext: "a".repeat(8_000),
      }),
      onPayloadTooLarge: (bytes) => { reportedBytes = bytes },
    })!
    expect(reportedBytes).toBeGreaterThan(4_096)
    expect(Buffer.byteLength(JSON.stringify(notification), "utf8")).toBeLessThanOrEqual(4_096)
    expect(notification.payload).toEqual({
      kind: "send_message_encrypted", recipientUserId: "99", threadId: "chat_34", messageId: "90",
      placeholderReason: "too_large",
    })
    expect(JSON.stringify(notification)).not.toContain("Secret")
    expect(notification.aps.sound).toBe("default")
    expect((notification.aps as Record<string, unknown>)["interruption-level"]).toBe("time-sensitive")
  })

  it("builds deterministic background notification metadata", () => {
    const deleted = buildApnNotification({
      recipientUserId: 99,
      session: unencryptedSession,
      payload: {
        kind: "message_deleted",
        threadId: "chat_34",
        messageIds: ["90"],
      },
      silent: false,
      topic: "chat.inline.Inline",
      nowSeconds: 500,
    })
    const read = buildApnNotification({
      recipientUserId: 99,
      session: unencryptedSession,
      payload: {
        kind: "messages_read",
        threadId: "chat_34",
        readUpToMessageId: "99",
      },
      silent: false,
      topic: "chat.inline.Inline",
      nowSeconds: 500,
    })

    expect(deleted?.expiry).toBe(4_100)
    expect(deleted?.payload).toEqual({
      recipientUserId: "99",
      kind: "message_deleted",
      threadId: "chat_34",
      messageIds: ["90"],
    })
    expect(read?.expiry).toBe(1_100)
    expect(read?.collapseId).toBe("messages_read:chat_34")
  })

  it("carries sync ops inside encrypted content and drops them before a photo", () => {
    const recipient = generateKeyPairSync("x25519")
    const session = {
      pushContentKeyPublic: recipient.publicKey.export({ format: "der", type: "spki" }).subarray(-32),
      pushContentKeyId: "ios-x25519-v1",
      pushContentVersion: PUSH_CONTENT_VERSION,
      pushContentKeyAlgorithm: PUSH_CONTENT_ALGORITHM,
    }
    const payload = { kind: "send_message" as const, senderUserId: 42, threadId: "chat_7", messageId: "19", title: "Alex", body: "Hi" }
    const syncOps = { read: [{ threadId: "chat_3", upTo: "88" }], deleted: [{ threadId: "chat_4", ids: ["5"] }] }

    const withOps = buildApnNotification({ session, payload, syncOps, recipientUserId: 12, silent: false,
      topic: "chat.inline.Inline", nowSeconds: 100 })!
    expect(JSON.stringify(withOps)).not.toContain("chat_3")
    expect(decryptSendMessagePushContentForTests({ privateKey: recipient.privateKey,
      envelope: withOps.payload.encryptedContent }).sync).toEqual(syncOps)

    const plaintext = buildApnNotification({ session: unencryptedSession, payload, syncOps, recipientUserId: 12,
      silent: false, topic: "chat.inline.Inline", nowSeconds: 100 })!
    expect(JSON.stringify(plaintext)).not.toContain("chat_3")

    const hugeOps = { read: Array.from({ length: 60 }, (_, i) => ({ threadId: `chat_${1_000_000 + i}`, upTo: "9".repeat(18) })), deleted: [] }
    const photoUrl = "https://example.com/" + "a".repeat(200)
    const trimmed = buildApnNotification({ session, payload: { ...payload, photoUrl }, syncOps: hugeOps,
      recipientUserId: 12, silent: false, topic: "chat.inline.Inline", nowSeconds: 100 })!
    const decrypted = decryptSendMessagePushContentForTests({ privateKey: recipient.privateKey,
      envelope: trimmed.payload.encryptedContent })
    expect(decrypted.sync).toBeUndefined()
    expect(decrypted.photoUrl).toBe(photoUrl)
  })

  it("always sends read/delete sync as background pushes", () => {
    const build = (payload: Parameters<typeof buildApnNotification>[0]["payload"]) =>
      buildApnNotification({
        recipientUserId: 99,
        session: unencryptedSession,
        payload,
        silent: false,
        topic: "chat.inline.Inline",
        nowSeconds: 500,
      })!

    const read = build({ kind: "messages_read", threadId: "chat_34", readUpToMessageId: "99" })
    expect(read.pushType).toBe("background")
    expect(read.priority).toBe(5)
    expect(read.aps["content-available"]).toBe(1)
    expect(read.aps["mutable-content"]).toBeUndefined()
    expect(read.aps.alert).toBeUndefined()
    expect(read.expiry).toBe(1_100)
    expect(read.collapseId).toBe("messages_read:chat_34")
    expect(read.payload).toEqual({
      recipientUserId: "99",
      kind: "messages_read",
      threadId: "chat_34",
      readUpToMessageId: "99",
    })

    const deleted = build({ kind: "message_deleted", threadId: "chat_34", messageIds: ["90"] })
    expect(deleted.pushType).toBe("background")
    expect(deleted.aps.alert).toBeUndefined()
    expect(deleted.expiry).toBe(4_100)
    expect(deleted.collapseId).toBeUndefined()
  })

  it("tags generic message alerts with the server path that produced them", () => {
    const payload = {
      kind: "send_message" as const, senderUserId: 12, threadId: "chat_3", title: "Ada", body: "Hi",
      messageId: "77",
    }
    const noKey = buildApnNotification({ session: unencryptedSession, payload, recipientUserId: 9,
      silent: false, topic: "chat.inline.Inline", nowSeconds: 100 })!
    expect(noKey.payload.placeholderReason).toBe("no_device_key")

    const recipient = generateKeyPairSync("x25519")
    const publicKey = Buffer.from(recipient.publicKey.export({ format: "der", type: "spki" }).subarray(-32))
    const session = { pushContentKeyPublic: publicKey, pushContentKeyId: "k", pushContentVersion: PUSH_CONTENT_VERSION,
      pushContentKeyAlgorithm: PUSH_CONTENT_ALGORITHM }
    const failed = buildApnNotification({ session, payload, recipientUserId: 9, silent: false,
      topic: "chat.inline.Inline", nowSeconds: 100, encrypt: () => { throw new Error("boom") } })!
    expect(failed.payload.placeholderReason).toBe("encryption_failed")
    expect(failed.payload.encryptedContent).toBeUndefined()

    const encrypted = buildApnNotification({ session, payload, recipientUserId: 9, silent: false,
      topic: "chat.inline.Inline", nowSeconds: 100 })!
    expect(encrypted.payload.encryptedContent).toBeDefined()
    expect(encrypted.payload.placeholderReason).toBeUndefined()
  })

  it("delivers once per device token, preferring the newest session with a device key", () => {
    const key = { pushContentKeyPublic: Buffer.alloc(32, 1), pushContentKeyId: "k",
      pushContentVersion: PUSH_CONTENT_VERSION, pushContentKeyAlgorithm: PUSH_CONTENT_ALGORITHM }
    const sessions = [
      { id: 1, applePushToken: "a", ...key },
      { id: 3, applePushToken: "a", ...unencryptedSession },
      { id: 2, applePushToken: "a", ...key },
      { id: 4, applePushToken: "b", ...unencryptedSession },
    ]
    expect(uniquePushSessions(sessions).map((session) => session.id)).toEqual([2, 4])
  })

  it("does not relabel an oversized invite alert as a chat message", () => {
    const notification = buildApnNotification({
      recipientUserId: 99, session: unencryptedSession,
      payload: {
        kind: "alert", senderUserId: 12, threadId: "invite_" + "a".repeat(5_000),
        title: "Invitation", body: "Join a space",
      },
      silent: false, topic: "chat.inline.Inline", nowSeconds: 500,
    })
    expect(notification).toBeUndefined()
  })

  it("skips empty background payloads", () => {
    const notification = buildApnNotification({
      recipientUserId: 99,
      session: unencryptedSession,
      payload: {
        kind: "message_deleted",
        threadId: "chat_34",
        messageIds: [],
      },
      silent: false,
      topic: "chat.inline.Inline",
      nowSeconds: 500,
    })

    expect(notification).toBeUndefined()
  })

  it("preserves urgent delivery with generic legacy message alerts", () => {
    const notification = buildApnNotification({
      recipientUserId: 99,
      session: unencryptedSession,
      payload: {
        kind: "send_message",
        senderUserId: 12,
        threadId: "chat_34",
        messageId: "90",
        title: "Title",
        body: "Body",
        isUrgentNudge: true,
      },
      silent: true,
      topic: "chat.inline.Inline",
      nowSeconds: 500,
    })

    expect(notification).toBeDefined()
    if (!notification) throw new Error("expected APN notification")
    expect(notification.topic).toBe("chat.inline.Inline")
    expect((notification.aps as Record<string, unknown>)["thread-id"]).toBe("chat_34")
    expect(notification.payload).toMatchObject({
      userId: 12,
      threadId: "chat_34",
      messageId: "90",
    })
    expect(notification.aps.sound).toBe("default")
    expect((notification.aps as unknown as Record<string, unknown>)["interruption-level"]).toBe("time-sensitive")
    expect(notification.priority).toBe(10)
  })

  it("preserves urgent delivery metadata for encrypted messages", () => {
    const notification = buildApnNotification({
      recipientUserId: 99,
      session: {
        pushContentKeyPublic: Buffer.alloc(32),
        pushContentKeyId: "key-1",
        pushContentVersion: PUSH_CONTENT_VERSION,
        pushContentKeyAlgorithm: PUSH_CONTENT_ALGORITHM,
      },
      payload: {
        kind: "send_message",
        senderUserId: 12,
        threadId: "chat_34",
        messageId: "90",
        title: "Title",
        body: "Body",
        isUrgentNudge: true,
      },
      silent: true,
      topic: "chat.inline.Inline",
      nowSeconds: 500,
      encrypt: () => ({
        version: PUSH_CONTENT_VERSION,
        algorithm: PUSH_CONTENT_ALGORITHM,
        keyId: "key-1",
        ephemeralPublicKey: "public",
        salt: "salt",
        iv: "iv",
        ciphertext: "ciphertext",
        tag: "tag",
      }),
    })

    expect(notification).toBeDefined()
    if (!notification) throw new Error("expected APN notification")
    expect(notification.payload).toMatchObject({ kind: "send_message_encrypted" })
    expect(notification.aps.sound).toBe("default")
    expect((notification.aps as unknown as Record<string, unknown>)["interruption-level"]).toBe("time-sensitive")
    expect(notification.priority).toBe(10)
  })

  it("reports encryption failure without exposing plaintext", () => {
    const encryptionError = new Error("encryption failed")
    let reportedError: unknown
    const notification = buildApnNotification({
      recipientUserId: 99,
      session: {
        pushContentKeyPublic: Buffer.alloc(32),
        pushContentKeyId: "key-1",
        pushContentVersion: PUSH_CONTENT_VERSION,
        pushContentKeyAlgorithm: PUSH_CONTENT_ALGORITHM,
      },
      payload: {
        kind: "send_message",
        senderUserId: 12,
        threadId: "chat_34",
        messageId: "90",
        title: "Title",
        body: "Body",
      },
      silent: false,
      topic: "chat.inline.Inline",
      nowSeconds: 500,
      encrypt: () => {
        throw encryptionError
      },
      onEncryptionError: (error) => {
        reportedError = error
      },
    })

    expect(reportedError).toBe(encryptionError)
    expect(notification?.payload).toMatchObject({
      kind: "send_message_encrypted",
      recipientUserId: "99",
      threadId: "chat_34",
      messageId: "90",
    })
    expect(notification?.payload).not.toHaveProperty("userId")
    expect(notification?.aps.alert).toEqual({
      title: "New message",
      body: "Open Inline to read it.",
      "title-loc-key": "New message",
      "loc-key": "Open Inline to read it.",
    })
  })
})

describe("app icon badge", () => {
  const sendMessage = {
    kind: "send_message" as const,
    senderUserId: 1,
    threadId: "chat_7",
    title: "Alice",
    body: "hi",
    messageId: "42",
  }
  const compile = (notification: unknown) =>
    JSON.parse(JSON.stringify(notification)) as Record<string, unknown> & { aps: Record<string, unknown> }

  it("rides on visible message pushes", () => {
    const notification = buildApnNotification({
      session: unencryptedSession, payload: sendMessage, recipientUserId: 12, silent: false,
      topic: "chat.inline.Inline", nowSeconds: 100, badge: 3,
    })
    expect(compile(notification).aps["badge"]).toBe(3)
  })

  it("never rides on background read pushes", () => {
    const notification = buildApnNotification({
      session: unencryptedSession, recipientUserId: 12, silent: false, topic: "chat.inline.Inline",
      nowSeconds: 100, badge: 3,
      payload: { kind: "messages_read", threadId: "chat_7", readUpToMessageId: "42" },
    })
    expect(compile(notification).aps["badge"]).toBeUndefined()
  })

  it("a change of only the number has no push of its own kind, and none on Android", () => {
    const payload = { kind: "badge", threadId: "chat_7" } as const
    expect(buildApnNotification({
      session: unencryptedSession, recipientUserId: 12, silent: false, topic: "chat.inline.Inline",
      nowSeconds: 100, badge: 3, payload,
    })).toBeUndefined()
    expect(buildExpoPushMessage({ to: "ExponentPushToken[x]", payload, silent: false })).toBeUndefined()
  })

  it("badge-only push shows nothing and wakes nothing", () => {
    const notification = buildApnBadgeNotification({
      badge: 0, recipientUserId: 12, topic: "chat.inline.Inline", nowSeconds: 100,
    })
    const compiled = compile(notification)
    expect(compiled.aps).toEqual({ badge: 0 })
    expect(notification.pushType).toBe("alert")
    expect(notification.priority).toBe(5)
    expect(notification.collapseId).toBe("badge")
  })
})
