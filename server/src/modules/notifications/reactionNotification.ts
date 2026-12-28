import type { DbChat } from "@in/server/db/schema"
import { MessageModel } from "@in/server/db/models/messages"
import { reactionNotificationsEnabled } from "@in/server/db/models/userSettings/types"
import { getCachedUserSettings } from "@in/server/modules/cache/userSettings"
import { getCachedUserName, UserNamesCache } from "@in/server/modules/cache/userNames"
import type { UpdateGroup } from "@in/server/modules/updates"
import { isReplyThread } from "@in/server/modules/subthreads"
import { textAfterReplyQuote } from "@in/server/modules/message/replyQuote"
import { Log } from "@in/server/utils/log"
import { desktopPushSuppressionTracker } from "./desktopPushSuppression"
import { maxNotificationNameBytes, messageNotificationBody, notificationText } from "./messagePreview"
import { Notifications } from "./notifications"
import { PUSH_TEXT, pushString, type PushLoc } from "./pushText"

const log = new Log("notifications.reaction")

export type ReactionNotificationInput = {
  chat: Pick<DbChat, "id" | "type" | "title" | "parentMessageId">
  messageId: number
  reactorUserId: number
  emoji: string
  /** Recipients of the reaction update; the author must still be one of them. */
  updateGroup: UpdateGroup
}

export type ReactionNotificationText = { title: string; body: string; titleLoc?: PushLoc; bodyLoc: PushLoc }

/**
 * DMs title the alert with the reactor, threads with the thread title. The body
 * quotes the message so the author knows which one was reacted to.
 */
export const reactionNotificationText = ({
  reactorName,
  emoji,
  chatTitle,
  messagePreview,
}: {
  reactorName: string | undefined
  emoji: string
  /** Set for threads only. */
  chatTitle: string | undefined
  messagePreview: string | undefined
}): ReactionNotificationText => {
  const name = reactorName || PUSH_TEXT.someone
  const titleLoc = reactorName ? undefined : pushString(PUSH_TEXT.someone).loc
  if (chatTitle) {
    const body = messagePreview
      ? pushString(PUSH_TEXT.namedReactedToQuote, name, emoji, messagePreview)
      : pushString(PUSH_TEXT.namedReactedToYourMessage, name, emoji)
    return { title: chatTitle, body: body.text, bodyLoc: body.loc }
  }
  const body = messagePreview
    ? pushString(PUSH_TEXT.reactedToQuote, emoji, messagePreview)
    : pushString(PUSH_TEXT.reactedToYourMessage, emoji)
  return { title: name, body: body.text, ...(titleLoc ? { titleLoc } : {}), bodyLoc: body.loc }
}

/** Alerts the message's author about a new reaction unless reaction notifications are off for them. */
export const notifyAuthorOfReaction = async (input: ReactionNotificationInput): Promise<void> => {
  const { chat, messageId, reactorUserId, emoji } = input
  const authorId = await MessageModel.getSenderIdForMessage({ chatId: chat.id, messageId })
  if (authorId === undefined || authorId === reactorUserId) return
  if (!input.updateGroup.userIds.includes(authorId)) return

  const settings = await getCachedUserSettings(authorId)
  if (!reactionNotificationsEnabled(settings)) return

  // The author is reacting/typing in this chat on a Mac; the iPhone stays quiet like it does for messages.
  const suppression = await desktopPushSuppressionTracker.shouldSuppressIOSSendMessagePush({
    userId: authorId,
    chatId: chat.id,
    isUrgentNudge: false,
  })
  if (suppression.suppress) return

  const [reactorName, message] = await Promise.all([
    getCachedUserName(reactorUserId),
    MessageModel.getMessage(messageId, chat.id).catch(() => undefined),
  ])
  const messagePreview = message
    ? messageNotificationBody({
        messageText: message.text && message.replyToMsgId
          ? textAfterReplyQuote(message.text, message.entities)
          : message.text ?? undefined,
        mediaType: message.mediaType,
        isSticker: message.isSticker,
        documentFileName: message.document?.fileName ?? undefined,
        isAnimated: message.video?.isAnimated,
        voiceDuration: message.voice?.duration,
        isAlbum: Boolean(message.groupedId),
      })
    : undefined
  const { title, body, titleLoc, bodyLoc } = reactionNotificationText({
    reactorName: reactorName
      ? notificationText(UserNamesCache.getDisplayName(reactorName), maxNotificationNameBytes) || undefined
      : undefined,
    emoji,
    chatTitle: chat.type === "thread" ? chat.title ?? undefined : undefined,
    messagePreview: messagePreview || undefined,
  })

  // Alerts already respect the chat's mute and the global "None" mode.
  await Notifications.sendToUser({
    userId: authorId,
    payload: {
      kind: "alert",
      senderUserId: reactorUserId,
      chatId: chat.id,
      threadId: `chat_${chat.id}`,
      title,
      body,
      titleLoc,
      bodyLoc,
      isThread: chat.type === "thread",
      isReplyThread: isReplyThread(chat),
    },
  })
  log.debug("Sent reaction notification", { chatId: chat.id, messageId })
}
