import { sendQuietPushes, type UnreadUpTo } from "@in/server/modules/notifications/quietPushes"
import { preparePushNotificationToUser, sendPushNotificationToUser, type PushToUserPayload } from "@in/server/modules/notifications/sendToUser"
import { sendMessageDeletedPushNotificationToUser } from "@in/server/modules/notifications/sendMessageDeleted"
import { sendMessagesReadUpToPushNotificationToUser } from "@in/server/modules/notifications/sendMessagesReadUpTo"

export const Notifications = {
  sendToUser: sendPushNotificationToUser,
  prepareSendToUser: preparePushNotificationToUser,
  /** Brings the number on these people's iPhones up to date. */
  refreshBadge: (userIds: Iterable<number>, chatId: number): void => {
    sendQuietPushes(new Map([...userIds].map((userId) => [userId, [{ kind: "badge", threadId: `chat_${chatId}` }]])))
  },
  /**
   * After a chat's messages are gone: takes them off lock screens, as reading them does, then brings the
   * number up to date, once a person. `counting` had the messages in their number.
   */
  removeDelivered: (chatId: number, gone: { unread: readonly UnreadUpTo[]; counting: readonly number[] }): void => {
    const pushes = new Map<number, PushToUserPayload[]>(gone.counting.map((userId) => [userId, []]))
    for (const { userId, chatId, upToMessageId } of gone.unread) {
      const reads = pushes.get(userId) ?? []
      reads.push({
        kind: "messages_read", threadId: `chat_${chatId}`, readUpToMessageId: String(upToMessageId), badgeFollows: true,
      })
      pushes.set(userId, reads)
    }
    for (const reads of pushes.values()) reads.push({ kind: "badge", threadId: `chat_${chatId}` })
    sendQuietPushes(pushes)
  },
  sendMessageDeletedToUser: sendMessageDeletedPushNotificationToUser,
  sendMessagesReadUpToToUser: sendMessagesReadUpToPushNotificationToUser,
}
