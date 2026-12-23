import type {
  AgentThreadContext,
  BlockContent,
  InputPeer,
  MessageEntities,
  MessageSendMode,
  Update,
} from "@inline-chat/protocol/core"
import type { PreviewRoute } from "@inline-chat/url-preview"
import type { DbFullDocument, DbFullPhoto, DbFullVideo, DbFullVoice } from "@in/server/db/models/files"
import type { UpdateSeqAndDate } from "@in/server/db/models/updates"
import type { DbChat, DbMessage } from "@in/server/db/schema"
import type { FunctionContext } from "@in/server/functions/_types"
import { pushChanges as pushActivityChanges, type ActivityChanges } from "@in/server/modules/activityItems"
import { BotUpdateProjector } from "@in/server/modules/botUpdates/projector"
import { publishDurableReference } from "@in/server/modules/internalMessaging/durable"
import { recordAbuseSignal } from "@in/server/modules/monitoring/abuseAlerts"
import { recordChatParticipation } from "@in/server/modules/notifications/desktopPushSuppression"
import type { DbMessageSticker } from "@in/server/modules/stickers/encode"
import { queueFirstMessageExperience } from "@in/server/modules/subthreadParentMaterialization"
import {
  emitMessageSubthreadUpdateIfNeeded,
  isLinkedSubthread,
  isReplyThread,
  queueSubthreadParentUpdate,
} from "@in/server/modules/subthreads"
import { queueMessageThreadLinkMaterialization } from "@in/server/modules/threadGraph"
import {
  documentTitleContext,
  maybeScheduleThreadTitleGeneration,
  threadTitleContextFromAttachment,
} from "@in/server/modules/threadTitles"
import { getUpdateGroupForChat, type UpdateGroup } from "@in/server/modules/updates"
import { processUrlPreviews } from "@in/server/modules/urlPreview/processUrlPreview"
import { VoiceTranscriptionModule } from "@in/server/modules/voiceTranscription"
import { followThread, openRecipientDialogs, type DialogDelivery } from "./dialogs"
import { sendNotifications } from "./notifications"
import { deliveryLimits } from "./limits"
import { DeliverySteps } from "./steps"
import {
  agentContextUpdate,
  attachmentUpdateFor,
  loadSentAttachments,
  messageIdUpdate,
  newMessageUpdateFor,
  pushToUsers,
  type Addressing,
  type MessageInfo,
} from "./updates"

/** A message as its transaction committed it, and what the send learned about it on the way. */
export type SentMessage = {
  chat: DbChat
  /** The chat as the sender addresses it. */
  inputPeer: InputPeer
  message: DbMessage & { blockContent?: BlockContent | null }
  update: UpdateSeqAndDate
  /** Set when this message bound the chat's agent. */
  agentContext: { value: AgentThreadContext; update: UpdateSeqAndDate } | undefined
  text: string | undefined
  entities: MessageEntities | undefined
  mentionedUserIds: ReadonlySet<number>
  media: {
    photo?: DbFullPhoto
    video?: DbFullVideo
    document?: DbFullDocument
    voice?: DbFullVoice
    sticker?: DbMessageSticker
  }
  /** Previews or tasks stored with the message, as opposed to links resolved after it. */
  hasStoredAttachments: boolean
  previewRoutes: PreviewRoute[]
  activityChanges: ActivityChanges
  sendMode: MessageSendMode | undefined
  sourceChatId: number | undefined
  /** Whether the session that sent it also gets the message as a push. */
  pushToSendingSession: boolean
  context: FunctionContext
}

/**
 * Everything that follows a stored message: chats opening, live updates, bots, notifications,
 * previews and titles. The message is committed, so this never throws. Answers the sender's own
 * updates, which depend on nothing but the message.
 */
export async function deliverSentMessage(sent: SentMessage): Promise<Update[]> {
  const { chat, message } = sent
  const steps = new DeliverySteps({ chatId: chat.id, messageId: message.messageId })
  const senderUserId = message.fromId
  recordAbuseSignal("messageFlood", { userId: senderUserId })
  const messageInfo: MessageInfo = {
    message,
    ...sent.media,
    sendMode: sent.sendMode,
    mentionedUserIds: sent.mentionedUserIds,
  }
  const addressing: Addressing = { senderUserId, inputPeer: sent.inputPeer, isPrivate: chat.type === "private" }

  const attachments = sent.hasStoredAttachments
    ? steps.run("load the message's attachments", () => loadSentAttachments(message.globalId))
    : undefined
  const delivery: Delivery = { sent, steps, messageInfo, addressing, attachments }

  queueMessageThreadLinkMaterialization({
    sourceChat: chat,
    sourceChatId: chat.id,
    sourceMessageGlobalId: message.globalId,
    sourceMessageId: message.messageId,
    sourceMessageFromId: message.fromId,
    sourceMessageRevision: message.rev,
    entities: sent.entities,
  })

  const findAudience = () => getUpdateGroupForChat(chat)
  const audience = await steps.run("find the message's recipients", findAudience)
  let followUpdates: Update[] = []
  if (audience) {
    followUpdates = (await steps.run("deliver the message", () => deliverTo(audience, delivery))) ?? []
  } else {
    steps.background("deliver the message late", async () => {
      const lateAudience = await steps.retry("find the message's recipients", findAudience)
      if (lateAudience) await deliverTo(lateAudience, delivery)
    })
  }

  const ownAttachments = attachments ? ((await attachments)?.encoded ?? []) : []
  return [
    ...(sent.agentContext ? [agentContextUpdate(chat.id, sent.agentContext)] : []),
    messageIdUpdate(messageInfo),
    newMessageUpdateFor(senderUserId, messageInfo, sent.update, addressing),
    ...followUpdates,
    ...ownAttachments.map((attachment) => attachmentUpdateFor(senderUserId, attachment, messageInfo, addressing)),
  ]
}

type Delivery = {
  sent: SentMessage
  steps: DeliverySteps
  messageInfo: MessageInfo
  addressing: Addressing
  attachments: Promise<Awaited<ReturnType<typeof loadSentAttachments>> | undefined> | undefined
}

/**
 * In order, so nobody hears about a message, or anything attached to it, before they have it. Answers what
 * else changed the chat with it, for the sender's own session.
 */
async function deliverTo(audience: UpdateGroup, delivery: Delivery): Promise<Update[]> {
  const { sent, steps, messageInfo, addressing, attachments } = delivery
  const { chat, message, update } = sent
  const { senderUserId } = addressing
  const sendingSessionId = sent.context.currentSessionId
  const push = (name: string, userIds: number[], updatesFor: (userId: number) => Update[], toSendingSession = false) =>
    pushToUsers(steps, name, userIds, updatesFor, {
      userId: senderUserId,
      skipSessionId: toSendingSession ? undefined : sendingSessionId,
    })

  if (sent.agentContext) {
    const chatInfo = agentContextUpdate(chat.id, sent.agentContext)
    void push("push the chat's agent", audience.userIds, () => [chatInfo])
  }
  // Recorded before anyone can answer, so an answer already finds the sender at their desktop.
  const participation = steps.run("record chat participation", () => recordChatParticipation(sent.context, chat.id))
  const dialogs: DialogDelivery = {
    chat,
    senderUserId,
    senderIsBot: sent.context.isBot,
    messageId: message.messageId,
    replyToMessageId: message.replyToMsgId ?? undefined,
    mentionedUserIds: sent.mentionedUserIds,
    text: sent.text,
    entities: sent.entities,
    audience,
  }
  const following = followThread(dialogs, steps)
  await steps.waitAtMost(deliveryLimits.followBeforeMessage, "follow the thread", async () => {
    await following.finished
  })
  await steps.waitAtMost(deliveryLimits.dialogsBeforeMessage, "update recipients' chat lists", async () => {
    await Promise.all([
      participation,
      following.finished.then((followed) => openRecipientDialogs(dialogs, followed, steps)),
    ])
  })

  const pushMessage = (userIds: number[]) =>
    push(
      "push the message",
      userIds,
      (userId) => {
        const newMessage = newMessageUpdateFor(userId, messageInfo, update, addressing)
        return userId === senderUserId ? [messageIdUpdate(messageInfo), newMessage] : [newMessage]
      },
      sent.pushToSendingSession,
    )
  const pushAttachments = async (userIds: number[]) => {
    const encoded = (await attachments)?.encoded ?? []
    if (encoded.length === 0) return
    await push("push the message's attachments", userIds, (userId) =>
      encoded.map((attachment) => attachmentUpdateFor(userId, attachment, messageInfo, addressing)),
    )
  }
  // Stored after the message, so numbered after it too: whoever hears of it first would ask for what they missed.
  const pushFollowingBots = async (toSendingSession: boolean) => {
    const changes = following.takeBotChanges()
    for (const change of changes) {
      await push("push which bots follow the thread", audience.userIds, () => [change.update], toSendingSession)
      steps.start("tell other servers which bots follow the thread", () =>
        publishDurableReference({
          bucket: { kind: "chat", chatId: chat.id },
          frontier: change.seq,
          senderUserId,
          ...(toSendingSession ? {} : { excludeSessionId: sendingSessionId }),
        }),
      )
    }
    return changes.map((change) => change.update)
  }
  const startTheRest = () => {
    steps.start("tell other servers about the message", () =>
      publishDurableReference({
        bucket: { kind: "chat", chatId: chat.id },
        frontier: update.seq,
        senderUserId,
        ...(sent.pushToSendingSession ? {} : { excludeSessionId: sendingSessionId }),
      }),
    )
    startFollowUps(audience, delivery)
  }

  // A bot looks up whether it follows the thread when the message arrives, and stays silent if it doesn't
  // yet. Whatever else changes the chat waits with it: the bot would fetch the message on hearing of that.
  const lateUserIds = await following.mustFollowFirst()
  const promptUserIds = audience.userIds.filter((userId) => !lateUserIds.includes(userId))
  await pushMessage(promptUserIds)
  notifyRecipients(audience, delivery)
  let followUpdates: Update[] = []
  if (lateUserIds.length === 0) {
    startTheRest()
    followUpdates = await pushFollowingBots(sent.pushToSendingSession)
    // People have the message already, but a follow that failed so far is still theirs.
    steps.background("follow the thread late", async () => {
      await following.finishLate()
      await pushFollowingBots(true)
    })
  } else {
    steps.background("deliver the message to those who follow late", async () => {
      await following.finishLate()
      await pushMessage(lateUserIds)
      startTheRest()
      await pushFollowingBots(true)
      await pushAttachments(lateUserIds)
    })
  }
  await pushAttachments(promptUserIds)

  if (isReplyThread(chat)) {
    await steps.waitAtMost(deliveryLimits.parentCardBeforeReturn, "update the reply thread's card", async () => {
      await steps.retry("update the reply thread's card", () =>
        emitMessageSubthreadUpdateIfNeeded({ chatId: chat.id, currentUserId: senderUserId }),
      )
    })
  } else if (isLinkedSubthread(chat)) {
    queueSubthreadParentUpdate({ chatId: chat.id, currentUserId: senderUserId, reason: "message send" })
  }
  return followUpdates
}

function notifyRecipients(audience: UpdateGroup, { sent, steps, messageInfo, addressing }: Delivery) {
  steps.background("notify recipients", () =>
    sendNotifications({
      updateGroup: audience,
      messageInfo,
      currentUserId: addressing.senderUserId,
      chat: sent.chat,
      unencryptedText: sent.text,
      unencryptedEntities: sent.entities,
      mentionedUserIds: sent.mentionedUserIds,
      inputPeer: addressing.inputPeer,
      sendMode: sent.sendMode,
    }),
  )
}

/** Work the sender doesn't wait for: each one runs, and fails, on its own. */
function startFollowUps(audience: UpdateGroup, { sent, steps, addressing, attachments }: Delivery) {
  const { chat, message, text, entities, context } = sent
  const { senderUserId, inputPeer } = addressing
  const { voice } = sent.media
  const titleAttachments = documentTitleContext(sent.media.document)
  const authored = { chat, message, text, entities, currentUserId: senderUserId }

  steps.start("tell bots", () =>
    BotUpdateProjector.messageCreated({
      chat,
      messageId: message.messageId,
      updateGroup: audience,
      sourceChatId: sent.sourceChatId,
    }),
  )
  steps.start("push activity", () => pushActivityChanges(sent.activityChanges))
  if (sent.previewRoutes.length > 0) {
    // Also titles the thread, once it knows what the links are.
    steps.background("preview the message's links", () =>
      processUrlPreviews({
        message,
        previewRoutes: sent.previewRoutes,
        chatId: chat.id,
        spaceId: chat.spaceId,
        currentUserId: senderUserId,
        inputPeer,
        chat,
        messageText: text,
        messageEntities: entities,
        titleAttachments,
      }),
    )
  } else {
    steps.background("title the thread", async () => {
      const stored = (await attachments)?.stored ?? []
      await maybeScheduleThreadTitleGeneration({
        ...authored,
        attachments: [...titleAttachments, ...stored.flatMap(threadTitleContextFromAttachment)],
      })
    })
  }
  if (voice && !text) {
    steps.start("transcribe the voice message", () =>
      VoiceTranscriptionModule.schedule({ message, voice, inputPeer, context }),
    )
  }
  steps.start("introduce the subthread", () =>
    queueFirstMessageExperience({ ...authored, attachments: titleAttachments }),
  )
}
