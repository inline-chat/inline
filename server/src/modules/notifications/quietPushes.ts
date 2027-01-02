import { inArray } from "drizzle-orm"
import { db } from "@in/server/db"
import { SessionsModel } from "@in/server/db/models/sessions"
import { dialogs } from "@in/server/db/schema"
import { applicationBackgroundWork } from "@in/server/lifecycle/backgroundWork"
import { preparePushNotificationToUser, type PushToUserPayload } from "@in/server/modules/notifications/sendToUser"
import { Log } from "@in/server/utils/log"

const log = new Log("notifications.quietPushes")

/** Each push counts the person's chats, so a chat with many people must not take all database connections. */
const PEOPLE_AT_ONCE = 4

export type UnreadUpTo = { userId: number; chatId: number; upToMessageId: number }

/**
 * Who hasn't read these chats up to the given message. The others have no notification of it any more: their
 * read took it away.
 */
export async function getUnreadUpTo(
  upTo: ReadonlyMap<number, number>,
  query: Pick<typeof db, "select"> = db,
): Promise<UnreadUpTo[]> {
  if (upTo.size === 0) return []
  const rows = await query
    .select({ userId: dialogs.userId, chatId: dialogs.chatId, readMaxId: dialogs.readInboxMaxId })
    .from(dialogs)
    .where(inArray(dialogs.chatId, [...upTo.keys()]))
  return rows.flatMap(({ userId, chatId, readMaxId }) => {
    const upToMessageId = upTo.get(chatId) ?? 0
    return (readMaxId ?? 0) < upToMessageId ? [{ userId, chatId, upToMessageId }] : []
  })
}

let earlier: Promise<void> = Promise.resolve()

/** Changes to what iPhones already show, each person's in order. Nobody waits for them, and calls run one after another. */
export function sendQuietPushes(pushes: ReadonlyMap<number, readonly PushToUserPayload[]>): void {
  if (pushes.size === 0) return
  earlier = earlier
    .then(() => sendAll(pushes))
    .catch((error) => log.error("Failed to send quiet pushes", { error }))
  applicationBackgroundWork.track(earlier)
}

async function sendAll(pushes: ReadonlyMap<number, readonly PushToUserPayload[]>): Promise<void> {
  const sessions = await SessionsModel.getValidPushSessionsByUserIds([...pushes.keys()])
  const queue = sessions.entries()
  await Promise.all(Array.from({ length: PEOPLE_AT_ONCE }, async () => {
    for (const [userId, devices] of queue) {
      for (const payload of pushes.get(userId) ?? []) {
        const submit = await preparePushNotificationToUser({ userId, payload }, { sessions: devices })
        await submit?.()
      }
    }
  }))
}
