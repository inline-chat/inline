import { expect, spyOn, test } from "bun:test"
import { and, eq } from "drizzle-orm"
import { DialogNotificationSettings, DialogNotificationSettings_Mode } from "@inline-chat/protocol/core"
import { setupTestLifecycle, testUtils } from "@in/server/__tests__/setup"
import { db } from "@in/server/db"
import { SessionsModel } from "@in/server/db/models/sessions"
import { dialogs, messages } from "@in/server/db/schema"
import * as apn from "@in/server/libs/apn"
import { applicationBackgroundWork } from "@in/server/lifecycle/backgroundWork"
import { sendProjectedMessageNotification } from "@in/server/modules/message/delivery/notifications"

setupTestLifecycle()

test("a DM set to Mentions alerts for a reply, and not for a plain message", async () => {
  const me = await testUtils.createUser("dm-mentions-me@example.test")
  const other = await testUtils.createUser("dm-mentions-other@example.test")
  const chat = (await testUtils.createPrivateChat(me, other))!
  await db
    .insert(dialogs)
    .values([
      { userId: me.id, chatId: chat.id, peerUserId: other.id },
      { userId: other.id, chatId: chat.id, peerUserId: me.id },
    ])
    .onConflictDoNothing()
  const { session } = await testUtils.createSessionForUser(me.id, { clientType: "ios", deviceId: "dm-mentions-ios" })
  await SessionsModel.updatePushNotificationDetails(session.id, { applePushToken: "dm-mentions-apns" })

  let alerts = 0
  const provider = { send: async () => (alerts++, { sent: [], failed: [] }) }
  const apnProvider = spyOn(apn, "getApnProvider").mockReturnValue(provider as unknown as ReturnType<typeof apn.getApnProvider>)
  const alertsFor = async (message: typeof messages.$inferSelect) => {
    alerts = 0
    await sendProjectedMessageNotification({ chat, message, text: message.text ?? undefined, entities: undefined })
    await applicationBackgroundWork.waitForIdle()
    return alerts
  }
  try {
    const row = (messageId: number, fromId: number, text: string, replyToMsgId?: number) =>
      db.insert(messages).values({ chatId: chat.id, messageId, fromId, text, replyToMsgId }).returning().then((rows) => rows[0]!)
    await row(1, me.id, "can you check the invoice?")
    const plain = await row(2, other.id, "lunch at 1?")
    const reply = await row(3, other.id, "done, sent it back", 1)

    expect(await alertsFor(plain)).toBe(1)
    await db
      .update(dialogs)
      .set({
        notificationSettings: Buffer.from(DialogNotificationSettings.toBinary({ mode: DialogNotificationSettings_Mode.MENTIONS })),
      })
      .where(and(eq(dialogs.userId, me.id), eq(dialogs.chatId, chat.id)))
    expect(await alertsFor(plain)).toBe(0)
    expect(await alertsFor(reply)).toBe(1)
  } finally {
    apnProvider.mockRestore()
  }
})
