import { dropUnreachableBotMentions } from "@in/server/modules/agents/access"
import type { BlockContent } from "@inline-chat/protocol/core"
import { MessageEntity_Type, type InputPeer, type MessageActions, type MessageEntities, type Update } from "@inline-chat/protocol/core"
import { ChatModel } from "@in/server/db/models/chats"
import { MessageModel, MessageRevisionConflict } from "@in/server/db/models/messages"
import { ModelError } from "@in/server/db/models/_errors"
import { UsersModel } from "@in/server/db/models/users"
import type { FunctionContext } from "@in/server/functions/_types"
import { Encoders } from "@in/server/realtime/encoders/encoders"
import { Log } from "../utils/log"
import { getUpdateGroupFromInputPeer, type UpdateGroup } from "../modules/updates"
import { RealtimeUpdates } from "../realtime/message"
import { encodeDateStrict } from "@in/server/realtime/encoders/helpers"
import type { UpdateSeqAndDate } from "@in/server/db/models/updates"
import { embedLoneThreadLinks, processOutgoingText } from "@in/server/modules/message/processOutgoingText"
import { prepareBlockContent, type PreparedBlockContent } from "@in/server/modules/message/blockContentStorage"
import { normalizeAndValidateMessageActions, validateBlockActionReferences } from "@in/server/modules/message/messageActions"
import { validateBotBlockContent } from "@in/server/modules/message/botBlockContent"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import { queueMessageThreadLinkMaterialization } from "@in/server/modules/threadGraph"
import { resolveThreadTitleLinks } from "@in/server/modules/message/resolveThreadTitleLinks"
import { resolveBotCommandTargets } from "@in/server/modules/message/resolveBotCommandTargets"
import { validateGroupMentions } from "@in/server/modules/message/resolveGroupMentions"
import { BotUpdateProjector } from "@in/server/modules/botUpdates/projector"
import { isImportedAgentMessage } from "@in/server/modules/agentSessions/service"
import { AccessGuards } from "@in/server/modules/authorization/accessGuards"
import { publishDurableReference } from "@in/server/modules/internalMessaging/durable"
import { recordChatParticipation } from "@in/server/modules/notifications/desktopPushSuppression"
import { withoutRemoteVideoLink } from "@in/server/modules/remoteVideo"
import {
  getMessageThreadProjectionsMap,
  isSubthreadParentMessage,
  type MessageThreadProjection,
} from "@in/server/modules/subthreads"

type Input = {
  messageId: bigint
  peer: InputPeer
  /** Omit to preserve text, entities, and structural block content. */
  text?: string
  entities?: MessageEntities
  actions?: MessageActions
  parseMarkdown?: boolean
  /** Bot-supplied structural content over the unparsed `text`; requires `text`. */
  botBlockContent?: BlockContent
  expectedRevision?: number
  expectedVoiceId?: number
}

type Output = {
  updates: Update[]
}

export const editMessage = async (input: Input, context: FunctionContext): Promise<Output> => {
  const chat = await ChatModel.getChatFromInputPeerUnchecked(input.peer, context)
  const chatId = chat.id
  const currentUserId = context.currentUserId
  await AccessGuards.ensureChatAccess(chat, currentUserId)
  let fullMessage
  try {
    fullMessage = await MessageModel.getMessage(Number(input.messageId), chatId)
  } catch (error) {
    // An asynchronous compare-and-swap operation treats disappearance as a
    // stale result. Ordinary edits retain their existing invalid-message path.
    if ((input.expectedRevision !== undefined || input.expectedVoiceId !== undefined) &&
        error instanceof ModelError && error.code === ModelError.Codes.MESSAGE_INVALID) {
      throw new MessageRevisionConflict()
    }
    throw error
  }
  if (fullMessage && await isSubthreadParentMessage(fullMessage.globalId)) {
    throw RealtimeRpcError.BadRequest()
  }
  if (fullMessage?.systemMessage?.event.oneofKind === "gridTranscript") {
    throw RealtimeRpcError.BadRequest()
  }
  if (await isImportedAgentMessage(chatId, Number(input.messageId))) {
    throw RealtimeRpcError.AgentSessionMessageImmutable()
  }
  if (!fullMessage || fullMessage.fromId !== currentUserId) {
    Log.shared.warn("editMessage blocked: message author mismatch", {
      chatId,
      messageId: Number(input.messageId),
      fromId: fullMessage?.fromId,
      currentUserId,
    })
    throw RealtimeRpcError.BadRequest()
  }
  if (input.text !== undefined && fullMessage.remoteVideo) {
    input = { ...input, ...withoutRemoteVideoLink(input.text, input.entities, fullMessage.remoteVideo) }
  }
  let botBlockContent: BlockContent | undefined
  if (input.botBlockContent) {
    const sender = await UsersModel.getUserById(currentUserId)
    if (!sender?.bot || input.parseMarkdown || input.text === undefined) throw RealtimeRpcError.BadRequest()
    botBlockContent = validateBotBlockContent(input.text, input.botBlockContent)
  }
  // Action IDs must not collide with the form IDs the message will carry.
  const normalizedActions = normalizeAndValidateMessageActions(
    input.actions,
    input.text === undefined ? fullMessage.blockContent : botBlockContent,
  )
  // Blocks' buttons must name actions the edited message still has.
  if (input.text !== undefined || input.actions !== undefined) {
    validateBlockActionReferences(
      input.text === undefined ? fullMessage.blockContent : botBlockContent,
      normalizedActions ?? fullMessage.actions,
    )
  }
  if (normalizedActions !== undefined) {
    const sender = await UsersModel.getUserById(currentUserId)
    if (!sender?.bot) {
      throw RealtimeRpcError.BadRequest()
    }
  }
  const outgoingText = input.text === undefined
    ? {
        text: fullMessage.text ?? "",
        entities: fullMessage.entities ?? undefined,
        blockContent: undefined,
        blockImageSources: undefined,
      }
    : await processOutgoingText({
        text: input.text,
        entities: input.entities,
        parseMarkdown: input.parseMarkdown,
        allowWidgets: context.isBot === true,
      })
  let entities = outgoingText.entities
  if (input.text !== undefined) {
    entities = await resolveThreadTitleLinks({ entities, context })
    entities = await resolveBotCommandTargets({
      text: outgoingText.text,
      entities,
      chat,
      currentUserId,
    })
    entities = await dropUnreachableBotMentions(entities, currentUserId)
    entities = await validateGroupMentions({ text: outgoingText.text, entities, chat, currentUserId })
  }

  let preparedBlockContent: PreparedBlockContent | null | undefined =
    input.text === undefined ? undefined : null
  // Again after title links resolve, so a lone link to a thread made by title is a card too.
  const nextBlockContent = botBlockContent
    ?? (input.text === undefined
      ? outgoingText.blockContent
      : embedLoneThreadLinks(outgoingText.text, entities, outgoingText.blockContent))
  if (input.text !== undefined && nextBlockContent) {
    try {
      preparedBlockContent = prepareBlockContent({
        text: outgoingText.text,
        entities,
        parsed: {
          blockContent: nextBlockContent,
          imageSources: botBlockContent ? [] : outgoingText.blockImageSources ?? [],
        },
      }) ?? null
    } catch (error) {
      Log.shared.error("rich content preparation failed; editing the plain projection", {
        chatId,
        currentUserId,
        errorType: error instanceof Error ? error.name : "UnknownError",
      })
    }
  }

  const { message, update } = await MessageModel.editMessage({
    messageId: Number(input.messageId),
    chatId,
    text: outgoingText.text,
    entities,
    actions: normalizedActions,
    blockContent: preparedBlockContent,
    suppressEditDate: context.isBot === true,
    expectedRevision: input.expectedRevision,
    expectedVoiceId: input.expectedVoiceId,
  })

  if (!message) {
    Log.shared.error("Message not found")
    throw new Error("Message not found")
  }

  if (input.text !== undefined && (hasThreadEntity(fullMessage.entities) || hasThreadEntity(entities))) {
    queueMessageThreadLinkMaterialization({
      sourceChatId: chatId,
      sourceMessageGlobalId: message.globalId,
      sourceMessageId: message.messageId,
      sourceMessageFromId: message.fromId,
      sourceMessageRevision: message.rev,
      entities,
    })
  }

  const messageInfo: MessageInfo = {
    message: {
      ...message,
      blockContent:
        message.blockContent === undefined
          ? fullMessage.blockContent
          : message.blockContent,
    },
    photo: fullMessage.photo ?? undefined,
    video: fullMessage.video ?? undefined,
    document: fullMessage.document ?? undefined,
    voice: fullMessage.voice ?? undefined,
    sticker: fullMessage.sticker,
  }
  const threadProjection = (
    await getMessageThreadProjectionsMap({
      parentChatId: chatId,
      parentMessageIds: [message.messageId],
      userId: currentUserId,
    })
  ).get(message.messageId)

  let { selfUpdates } = await pushUpdates({
    inputPeer: Encoders.peerFromChat(chat, { currentUserId }),
    messageInfo,
    currentUserId,
    update,
    actionsOverride: normalizedActions,
    threadProjection,
  })
  publishDurableReference({ bucket: { kind: "chat", chatId }, frontier: update.seq, senderUserId: currentUserId })

  BotUpdateProjector.messageEdited({
    chat,
    messageId: Number(input.messageId),
  })
  void recordChatParticipation(context, chatId)

  return { updates: selfUpdates }
}

type EncodeMessageInput = Parameters<typeof Encoders.message>[0]
type MessageInfo = Omit<EncodeMessageInput, "encodingForUserId" | "encodingForPeer">

function hasThreadEntity(entities: MessageEntities | null | undefined): boolean {
  return entities?.entities.some((entity) => entity.type === MessageEntity_Type.THREAD) ?? false
}

// ------------------------------------------------------------
// Updates
// ------------------------------------------------------------

/** Push updates for edit messages */
const pushUpdates = async ({
  inputPeer,
  messageInfo,
  currentUserId,
  update,
  actionsOverride,
  threadProjection,
}: {
  inputPeer: InputPeer
  messageInfo: MessageInfo
  currentUserId: number
  update: UpdateSeqAndDate
  actionsOverride?: MessageActions
  threadProjection?: MessageThreadProjection
}): Promise<{ selfUpdates: Update[]; updateGroup: UpdateGroup }> => {
  const updateGroup = await getUpdateGroupFromInputPeer(inputPeer, { currentUserId })

  const projectionForUser = async (userId: number): Promise<MessageThreadProjection | undefined> => {
    if (!threadProjection || userId === currentUserId) {
      return threadProjection
    }
    return (
      await getMessageThreadProjectionsMap({
        parentChatId: messageInfo.message.chatId,
        parentMessageIds: [messageInfo.message.messageId],
        userId,
      })
    ).get(messageInfo.message.messageId)
  }

  let selfUpdates: Update[] = []
  const sends: Promise<void>[] = []

  if (updateGroup.type === "dmUsers") {
    for (const userId of updateGroup.userIds) {
      const encodingForUserId = userId
      const encodingForInputPeer: InputPeer =
        userId === currentUserId ? inputPeer : { type: { oneofKind: "user", user: { userId: BigInt(currentUserId) } } }
      const projection = await projectionForUser(userId)
      const encodedMessage = Encoders.message({
        ...messageInfo,
        encodingForPeer: { inputPeer: encodingForInputPeer },
        encodingForUserId,
        replies: projection?.replies,
        subthread: projection?.subthread,
      })
      if (actionsOverride !== undefined) {
        encodedMessage.actions = actionsOverride
      }

      let newMessageUpdate: Update = {
        date: encodeDateStrict(update.date),
        seq: update.seq,

        update: {
          oneofKind: "editMessage",
          editMessage: {
            message: encodedMessage,
          },
        },
      }

      if (userId === currentUserId) {
        // current user gets the message id update and new message update
        sends.push(RealtimeUpdates.pushToUser(userId, [
          // order matters here
          newMessageUpdate,
        ]))
        selfUpdates = [
          // order matters here
          newMessageUpdate,
        ]
      } else {
        // other users get the message only
        sends.push(RealtimeUpdates.pushToUser(userId, [newMessageUpdate]))
      }
    }
  } else if (updateGroup.type === "threadUsers") {
    for (const userId of updateGroup.userIds) {
      const projection = await projectionForUser(userId)
      const encodedMessage = Encoders.message({
        ...messageInfo,
        encodingForPeer: { inputPeer },
        encodingForUserId: userId,
        replies: projection?.replies,
        subthread: projection?.subthread,
      })
      if (actionsOverride !== undefined) {
        encodedMessage.actions = actionsOverride
      }

      // New updates
      let editMessageUpdate: Update = {
        date: encodeDateStrict(update.date),
        seq: update.seq,

        update: {
          oneofKind: "editMessage",
          editMessage: {
            message: encodedMessage,
          },
        },
      }

      if (userId === currentUserId) {
        // current user gets the message id update and new message update
        sends.push(RealtimeUpdates.pushToUser(userId, [
          // order matters here
          editMessageUpdate,
        ]))
        selfUpdates = [
          // order matters here
          editMessageUpdate,
        ]
      } else {
        // other users get the message only
        sends.push(RealtimeUpdates.pushToUser(userId, [editMessageUpdate]))
      }
    }
  }

  await Promise.all(sends)
  return { selfUpdates, updateGroup }
}
