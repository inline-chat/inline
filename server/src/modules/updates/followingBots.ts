import { publishDurableReference } from "@in/server/modules/internalMessaging/durable"
import { recordBotAccessChange, type FollowingBotsChange } from "@in/server/modules/followingBots"
import { getUpdateGroupForChat } from "@in/server/modules/updates"
import { RealtimeUpdates } from "@in/server/realtime/message"
import { Log } from "@in/server/utils/log"

const log = new Log("updates.followingBots")

/**
 * Tells everyone in the thread which bots take its messages now. The change is stored, so a failure here only
 * makes it arrive with their next update.
 */
export async function publishFollowingBots(change: FollowingBotsChange | undefined): Promise<void> {
  if (!change) return
  try {
    const { userIds } = await getUpdateGroupForChat(change.chat)
    for (const userId of userIds) RealtimeUpdates.pushToUser(userId, [change.update])
    publishDurableReference({ bucket: { kind: "chat", chatId: change.chat.id }, frontier: change.seq })
  } catch (error) {
    log.warn("Failed to push which bots follow the thread", { chatId: change.chat.id, error })
  }
}

/** After someone is added to a thread or taken out of it. */
export async function announceBotAccessChange(chatId: number, userId: number): Promise<void> {
  try {
    await publishFollowingBots(await recordBotAccessChange(chatId, userId))
  } catch (error) {
    log.warn("Failed to record which bots follow the thread", { chatId, error })
  }
}
