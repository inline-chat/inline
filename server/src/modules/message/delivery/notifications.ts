import { MessageSendMode, type InputPeer, type MessageEntities } from "@inline-chat/protocol/core"
import { db } from "@in/server/db"
import { MessageModel } from "@in/server/db/models/messages"
import { SessionsModel, type PushSession } from "@in/server/db/models/sessions"
import type { DbChat, DbMessage } from "@in/server/db/schema"
import { getEffectiveChatAccessUserIds } from "@in/server/modules/authorization/chatAccessProjection"
import { getCachedUserName, UserNamesCache, type UserName } from "@in/server/modules/cache/userNames"
import { getCachedUserProfilePhoto } from "@in/server/modules/cache/userPhotos"
import { getCachedUserSettings } from "@in/server/modules/cache/userSettings"
import { getMentionedUserIds, isUserMentioned } from "@in/server/modules/message/helpers"
import { decideNotification } from "@in/server/modules/notifications/decision"
import { desktopPushSuppressionTracker } from "@in/server/modules/notifications/desktopPushSuppression"
import {
  decodeDialogNotificationSettings,
  resolveEffectiveNotificationMode,
} from "@in/server/modules/notifications/dialogNotificationSettings"
import { getInheritedDialogNotificationSettings } from "@in/server/modules/notifications/inheritedDialogNotificationSettings"
import {
  maxNotificationNameBytes,
  messageNotificationPreview,
  notificationText,
} from "@in/server/modules/notifications/messagePreview"
import { notificationPhotoUrl } from "@in/server/modules/notifications/notificationPhoto"
import { Notifications } from "@in/server/modules/notifications/notifications"
import { normalizeGlobalNotificationMode } from "@in/server/modules/notifications/notificationSettingsCompat"
import { PUSH_TEXT } from "@in/server/modules/notifications/pushText"
import { getReplyThreadAnchorSenderId, isReplyThread } from "@in/server/modules/subthreads"
import { getUpdateGroupForChat, type UpdateGroup } from "@in/server/modules/updates"
import { encodePeerFromChat } from "@in/server/realtime/encoders/encodePeer"
import { RealtimeUpdates } from "@in/server/realtime/message"
import { Log } from "@in/server/utils/log"
import { encodeMessageFor, type MessageInfo } from "./updates"

const log = new Log("message.notifications")

/** The text of a nudge that breaks through every notification setting. */
export const URGENT_NUDGE_TEXT = "🚨"

const isNudgeMessage = ({ messageInfo }: { messageInfo: MessageInfo }): boolean =>
  messageInfo.message.mediaType === "nudge"

type SendPushForMsgInput = {
  updateGroup: UpdateGroup
  messageInfo: MessageInfo
  currentUserId: number
  chat: DbChat
  unencryptedText: string | undefined
  unencryptedEntities: MessageEntities | undefined
  mentionedUserIds: ReadonlySet<number>
  inputPeer: InputPeer
  sendMode?: MessageSendMode
}

/** Send push notifications for this message */
export async function sendNotifications(input: SendPushForMsgInput) {
  if (input.sendMode === MessageSendMode.MODE_SILENT) {
    return
  }

  const { updateGroup, messageInfo, currentUserId, chat, unencryptedText, inputPeer, mentionedUserIds } = input
  // One notification per album: its first message says "Album" (or its caption), the rest are silent.
  const groupedId = messageInfo.message.groupedId
  if (
    groupedId &&
    (await MessageModel.hasEarlierAlbumMessage({
      chatId: messageInfo.message.chatId,
      messageId: messageInfo.message.messageId,
      fromId: messageInfo.message.fromId,
      groupedId,
    }))
  ) {
    return
  }
  const isNudge = isNudgeMessage({ messageInfo })
  const trimmedText = unencryptedText?.trim()
  const isUrgentNudge = isNudge && trimmedText === URGENT_NUDGE_TEXT

  const replyMentionUserIds = await getReplyMentionUserIds(chat, messageInfo.message)

  const messageEntities = input.unencryptedEntities

  const [senderNameInfo, senderPhoto] = await Promise.all([
    getCachedUserName(messageInfo.message.fromId),
    getCachedUserProfilePhoto(messageInfo.message.fromId),
  ])

  const recipientUserIds = updateGroup.userIds.filter((userId) => userId !== currentUserId)
  const dialogNotificationSettingsByUserId = await getInheritedDialogNotificationSettings(chat.id, recipientUserIds)
  // One query for every recipient's devices instead of one per recipient.
  const pushSessionsByUserId = await SessionsModel.getValidPushSessionsByUserIds(recipientUserIds).catch((error) => {
    log.error("Failed to load recipients' push sessions", { error, chatId: chat.id })
    return undefined
  })

  // Resolve policy/provider preparation first, then take one current authority
  // snapshot immediately before submitting the eligible notification audience.
  const prepared = await Promise.all(
    recipientUserIds.map(async (userId) => {
      try {
        const send = await prepareNotificationForUser({
          userId,
          messageInfo,
          messageText: unencryptedText,
          messageEntities,
          mentionedUserIds,
          replyMentionUserIds,
          chat,
          isNudge,
          isUrgentNudge,
          updateGroup,
          inputPeer,
          currentUserId,
          senderNameInfo,
          senderProfilePhotoUrl: senderPhoto?.cdnUrl,
          senderHasProfilePhoto: senderPhoto?.hasPhoto,
          dialogNotificationSettings: dialogNotificationSettingsByUserId.get(userId),
          pushSessions: pushSessionsByUserId ? (pushSessionsByUserId.get(userId) ?? []) : undefined,
        })
        return send ? { userId, send } : undefined
      } catch (error) {
        log.error("Failed to prepare message notification", { error, userId, chatId: chat.id })
        return undefined
      }
    }),
  )
  const notifications = prepared.filter((value) => value !== undefined)
  const access = await getEffectiveChatAccessUserIds(db, [chat.id], {
    userIds: notifications.map((value) => value.userId),
    source: "messages.send",
    committed: true,
  })
  await Promise.all(
    notifications
      .filter((value) => access.get(chat.id)?.has(value.userId))
      .map(async (value) => {
        try {
          await value.send()
        } catch (error) {
          log.error("Failed to send message notification", { error, userId: value.userId, chatId: chat.id })
        }
      }),
  )
}

/** People a message is a reply to, directly or by its place in a reply thread. */
async function getReplyMentionUserIds(
  chat: DbChat,
  message: Pick<DbMessage, "chatId" | "replyToMsgId">,
): Promise<Set<number>> {
  // A direct reply (replyToMsgId) targets a concrete message in this chat.
  const repliedToSenderId = message.replyToMsgId
    ? await MessageModel.getSenderIdForMessage({ chatId: message.chatId, messageId: message.replyToMsgId })
    : undefined

  // In linked reply threads (anchored by parentMessageId), each child message is
  // semantically a reply to the anchor message. We treat the anchor author as a
  // reply target so users in "any message to you" mode don't miss thread activity.
  // "Only mentions" ignores reply targets (see decideNotification).
  const replyThreadAnchorSenderId = await getReplyThreadAnchorSenderId(chat)
  return new Set(
    [repliedToSenderId, replyThreadAnchorSenderId].filter(
      (userId): userId is number => userId != null && Number.isSafeInteger(userId) && userId > 0,
    ),
  )
}

/** Whether a message alerts one person: how it addresses them, against their settings. */
async function decideMessageNotification(input: {
  userId: number
  isDM: boolean
  isNudge: boolean
  isUrgentNudge: boolean
  replyMentionUserIds: ReadonlySet<number>
  mentionedUserIds: ReadonlySet<number>
  messageEntities: MessageEntities | undefined
  dialogNotificationSettings: ReturnType<typeof decodeDialogNotificationSettings> | undefined
}) {
  const { userId, mentionedUserIds, messageEntities } = input
  return decideNotification({
    mode: resolveEffectiveNotificationMode({
      globalMode: normalizeGlobalNotificationMode(await getCachedUserSettings(userId)),
      dialogNotificationSettings: input.dialogNotificationSettings,
    }),
    isUrgentNudge: input.isUrgentNudge,
    isNudge: input.isNudge,
    isDM: input.isDM,
    isReplyToUser: input.replyMentionUserIds.has(userId),
    isExplicitlyMentioned:
      mentionedUserIds.has(userId) ||
      (messageEntities ? isUserMentioned(messageEntities, userId, mentionedUserIds) : false),
  })
}

/**
 * Which of these people a message sent the normal way already alerted, by the same
 * decision `sendNotifications` makes. For a second alert about that message, like an
 * agent's question. Someone at their Mac isn't counted, because the phone was left out.
 * Empty when the message is gone or someone else's.
 */
export async function getUsersAlertedByMessage(input: {
  chat: DbChat
  messageId: number
  senderId: number
  userIds: number[]
}): Promise<Set<number>> {
  const { chat, messageId, senderId } = input
  const [message] = await MessageModel.getMessagesByIds(chat.id, [BigInt(messageId)])
  if (message?.fromId !== senderId) return new Set()

  const audience = new Set((await getUpdateGroupForChat(chat)).userIds)
  const userIds = input.userIds.filter((userId) => userId !== senderId && audience.has(userId))
  if (userIds.length === 0) return new Set()

  const messageEntities = message.entities ?? undefined
  const mentionedUserIds = new Set(getMentionedUserIds(messageEntities))
  const [replyMentionUserIds, dialogSettings] = await Promise.all([
    getReplyMentionUserIds(chat, message),
    getInheritedDialogNotificationSettings(chat.id, userIds),
  ])
  const alerted = new Set<number>()
  for (const userId of userIds) {
    const decision = await decideMessageNotification({
      userId,
      isDM: chat.type === "private",
      isNudge: false,
      isUrgentNudge: false,
      replyMentionUserIds,
      mentionedUserIds,
      messageEntities,
      dialogNotificationSettings: dialogSettings.get(userId),
    })
    if (!decision.shouldNotify) continue
    const { suppress } = await desktopPushSuppressionTracker.shouldSuppressIOSSendMessagePush({
      userId,
      chatId: chat.id,
      isUrgentNudge: false,
    })
    if (!suppress) alerted.add(userId)
  }
  return alerted
}

/**
 * Reuse the ordinary notification policy for a newly committed live agent
 * projection without reusing the ordinary send path (which would activate
 * bots, title work, previews, and dialog mutations).
 */
export async function sendProjectedMessageNotification(input: {
  chat: DbChat
  message: DbMessage
  text: string | undefined
  entities: MessageEntities | undefined
}): Promise<void> {
  const inputPeer = encodePeerFromChat(input.chat, { currentUserId: input.message.fromId })
  const updateGroup = await getUpdateGroupForChat(input.chat)
  await sendNotifications({
    updateGroup,
    messageInfo: { message: input.message },
    currentUserId: input.message.fromId,
    chat: input.chat,
    unencryptedText: input.text,
    unencryptedEntities: input.entities,
    mentionedUserIds: new Set(getMentionedUserIds(input.entities)),
    inputPeer,
  })
}

/** Send push notifications for this message */
async function prepareNotificationForUser({
  userId,
  messageInfo,
  messageText,
  messageEntities,
  mentionedUserIds,
  replyMentionUserIds,
  chat,
  isNudge,
  isUrgentNudge,
  updateGroup,
  inputPeer,
  currentUserId,
  senderNameInfo,
  senderProfilePhotoUrl,
  senderHasProfilePhoto,
  dialogNotificationSettings,
  pushSessions,
}: {
  userId: number
  messageInfo: MessageInfo
  messageText: string | undefined
  messageEntities: MessageEntities | undefined
  mentionedUserIds: ReadonlySet<number>
  replyMentionUserIds: Set<number>
  chat?: DbChat
  isNudge: boolean
  isUrgentNudge: boolean
  // For explicit mac notification
  updateGroup: UpdateGroup
  inputPeer: InputPeer
  currentUserId: number
  senderNameInfo?: UserName
  senderProfilePhotoUrl?: string
  senderHasProfilePhoto?: boolean
  dialogNotificationSettings?: ReturnType<typeof decodeDialogNotificationSettings>
  /** Preloaded push sessions; undefined loads them for this user. */
  pushSessions?: PushSession[]
}) {
  // FIRST, check if we should notify this user or not ---------------------------------
  const decision = await decideMessageNotification({
    userId,
    isDM: inputPeer.type.oneofKind === "user",
    isNudge,
    isUrgentNudge,
    replyMentionUserIds,
    mentionedUserIds,
    messageEntities,
    dialogNotificationSettings,
  })

  if (!decision.shouldNotify) {
    return
  }

  const needsExplicitMacNotification = decision.needsExplicitMacNotification
  const reason = decision.reason

  // THEN, send notification ------------------------------------------------------------

  const senderUserName = senderNameInfo ?? (await getCachedUserName(messageInfo.message.fromId))

  if (!senderUserName) {
    Log.shared.warn("No user name found for sender", { senderUserId: messageInfo.message.fromId })
    return
  }

  // Stays English: the catalog key "Message" is the verb on Message buttons in several languages.
  let title: string = PUSH_TEXT.message
  const preview = messageNotificationPreview({
    messageText,
    mediaType: messageInfo.message.mediaType,
    isSticker: messageInfo.message.isSticker,
    documentFileName: messageInfo.document?.fileName,
    isAnimated: messageInfo.video?.isAnimated,
    voiceDuration: messageInfo.voice?.duration,
    isAlbum: Boolean(messageInfo.message.groupedId),
  })
  let body = preview.text

  let includeSenderNameInMessage = false
  const senderName = notificationText(UserNamesCache.getDisplayName(senderUserName), maxNotificationNameBytes)
  // Only provide chat title for threads not DMs
  const chatTitle = chat?.type === "thread" ? chat.title ?? undefined : undefined

  if (chatTitle) {
    // If thread
    title = chatTitle
    if (senderName) {
      includeSenderNameInMessage = true
    }
  } else if (senderName) {
    // If DM
    title = senderName
  } else {
    // If no sender name, use default
    title = PUSH_TEXT.message
  }

  if (includeSenderNameInMessage) {
    body = `${senderName}: ${body}`
  }

  const suppressionDecision = await desktopPushSuppressionTracker.shouldSuppressIOSSendMessagePush({
    userId,
    chatId: messageInfo.message.chatId,
    isUrgentNudge,
  })

  const pushSubmission = !suppressionDecision.suppress
    ? await Notifications.prepareSendToUser({
        userId,
        payload: {
          kind: "send_message",
          senderUserId: messageInfo.message.fromId,
          threadId: `chat_${messageInfo.message.chatId}`,
          isThread: chat?.type == "thread",
          isReplyThread: chat != null ? isReplyThread(chat) : false,
          messageId: String(messageInfo.message.messageId),
          title,
          body,
          ...(preview.loc ? { bodyLoc: preview.loc } : {}),
          isUrgentNudge: isUrgentNudge,
          senderDisplayName: senderName ?? undefined,
          senderProfilePhotoUrl,
          senderHasProfilePhoto,
          threadEmoji: chat?.emoji ?? undefined,
          photoUrl: messageInfo.message.isSticker ? undefined : notificationPhotoUrl(messageInfo.photo),
        },
      }, pushSessions ? { sessions: pushSessions } : undefined)
    : undefined

  return async () => {
    await pushSubmission?.()

    if (suppressionDecision.suppress) {
      log.debug("Suppressing iOS send_message push due to active desktop chat", {
        userId,
        chatId: messageInfo.message.chatId,
        reason: suppressionDecision.reason,
      })
    }

    if (needsExplicitMacNotification) {
      RealtimeUpdates.pushToUser(userId, [
        {
          update: {
            oneofKind: "newMessageNotification",
            newMessageNotification: {
              message: encodeMessageFor(userId, messageInfo, {
                senderUserId: currentUserId,
                inputPeer,
                isPrivate: updateGroup.type === "dmUsers",
              }),
              reason: reason,
            },
          },
        },
      ])
    }
  }
}
