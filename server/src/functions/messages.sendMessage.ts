import {
  InputPeer,
  MessageActions,
  MessageEntities,
  MessageSendMode,
  Update,
  type AgentThreadContext,
  type BlockContent,
  type InputMessageVia,
  type RemoteVideo,
} from "@inline-chat/protocol/core"
import { ensureBotCanReachDmPeer } from "@in/server/modules/contacts/contacts"
import { ChatModel } from "@in/server/db/models/chats"
import { FileModel, type DbFullPhoto, type DbFullVideo } from "@in/server/db/models/files"
import type { DbFullDocument, DbFullPlainFile, DbFullVoice } from "@in/server/db/models/files"
import { MessageModel } from "@in/server/db/models/messages"
import { UsersModel } from "@in/server/db/models/users"
import { db } from "@in/server/db"
import type { Transaction } from "@in/server/db/types"
import { chats, messageAttachments, messages, type DbChat, type DbMessage } from "@in/server/db/schema"
import type { FunctionContext } from "@in/server/functions/_types"
import { addChatParticipant } from "@in/server/functions/messages.addChatParticipant"
import { encryptMessage, encryptMessageEntities } from "@in/server/modules/encryption/encryptMessage"
import { prependReplyQuote } from "@in/server/modules/message/replyQuote"
import { Encoders } from "@in/server/realtime/encoders/encoders"
import { applicationBackgroundWork } from "@in/server/lifecycle/backgroundWork"
import { Log } from "@in/server/utils/log"
import { enforceBotSendPacing } from "@in/server/modules/pacing/botSendPacing"
import { encryptBinary } from "@in/server/modules/encryption/encryption"
import { getMentionedUserIds } from "@in/server/modules/message/helpers"
import { detectHasLink } from "@in/server/modules/message/linkDetection"
import type { UpdateSeqAndDate } from "@in/server/db/models/updates"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import { connectionManager, ConnVersion } from "@in/server/ws/connections"
import { AccessGuards } from "@in/server/modules/authorization/accessGuards"
import { and, eq, inArray } from "drizzle-orm"
import { embedLoneThreadLinks, processOutgoingText } from "@in/server/modules/message/processOutgoingText"
import { prepareBlockContent, type PreparedBlockContent } from "@in/server/modules/message/blockContentStorage"
import { validateBotBlockContent } from "@in/server/modules/message/botBlockContent"
import { getPreviewRoutesFromMessage } from "@in/server/modules/urlPreview/processUrlPreview"
import {
  normalizeAndValidateMessageActions,
  validateBlockActionReferences,
} from "@in/server/modules/message/messageActions"
import { getChatById } from "@in/server/modules/subthreads"
import { recordMessageActivity, type ActivityChanges } from "@in/server/modules/activityItems"
import { resolveThreadTitleLinks } from "@in/server/modules/message/resolveThreadTitleLinks"
import { resolveGroupMentions } from "@in/server/modules/message/resolveGroupMentions"
import { resolveBotCommandTargets, withoutBotCommands } from "@in/server/modules/message/resolveBotCommandTargets"
import { ModelError } from "@in/server/db/models/_errors"
import {
  encodeAgentThreadContext,
  chatAgentContext,
  normalizeAgentThreadContext,
  validateAgentThreadContext,
} from "@in/server/modules/agentConfiguration"
import { getReachableBotUserIdsForChatScope } from "@in/server/functions/bot.peerDiscovery"
import {
  dropUnreachableBotMentions,
  ensureCanWriteInBotDm,
  ensureCanWriteUnderBotDm,
} from "@in/server/modules/agents/access"
import { InlineError } from "@in/server/types/errors"
import { logReplacedSendDate, resolveMessageDate } from "@in/server/modules/message/clientSendDate"
import { resolveMessageVia } from "@in/server/modules/message/via"
import { deliverSentMessage } from "@in/server/modules/message/delivery"
import { URGENT_NUDGE_TEXT } from "@in/server/modules/message/delivery/notifications"
import type { DbMessageSticker } from "@in/server/modules/stickers/encode"
import { findSendableSticker, recordStickerUse } from "@in/server/modules/stickers/stickersModel"
import { findGifVideo, recordGifUse } from "@in/server/modules/gifs/gifsModel"

type Input = {
  peerId: InputPeer
  message?: string
  replyToMessageId?: bigint
  /** Quote sent apart from `message` by older builds; folded back into the text as a blockquote. */
  replyQuote?: string
  randomId?: bigint
  photoId?: bigint
  videoId?: bigint
  documentId?: bigint
  voiceId?: bigint
  stickerId?: bigint
  /** A GIF Inline stores. The message gets its video, which stays the same for everyone who sends it. */
  gifId?: bigint
  /** Checked by the caller, with `checkRemoteVideo` or by being in a message already. */
  remoteVideo?: RemoteVideo
  /** A copy of another message, with or without a header saying so. Its media isn't checked again. */
  isForward?: boolean
  nudge?: boolean
  sendDate?: number
  isSticker?: boolean
  entities?: MessageEntities
  actions?: MessageActions
  sendMode?: MessageSendMode
  forwardHeader?: {
    fromPeerId: InputPeer
    fromId: number
    fromMessageId: number
  }
  messageAttachments?: { externalTaskId?: bigint; urlPreviewId?: bigint }[]

  /** Canonical structural projection supplied by trusted internal callers such as forwarding. */
  blockContent?: BlockContent

  /** Bot-supplied structural content over the unparsed `message` text; validated strictly. */
  botBlockContent?: BlockContent

  /** whether to process markdown string */
  parseMarkdown?: boolean

  /**
   * Charges a bot sender's pacing budget. Set by client entry points only, so
   * internal fan-out such as forwarding is never paced mid-operation.
   */
  paceBotSender?: { isBot?: boolean }

  /** skip processing links into attachments */
  skipLinkProcessing?: boolean
  /** A copy of a message that was sent elsewhere: a bot command in it is text to read, for nobody to run. */
  isForward?: boolean

  /** Set-once binding for an existing unbound Chat's first Agent-directed message. */
  initialAgentContext?: AgentThreadContext

  /** Trusted Bot API provenance for an explicit same-bot cross-Chat handoff. */
  sourceChatId?: number

  /** Add mentioned users who can't see this thread yet, when the sender may add them. */
  addMentionedUsers?: boolean

  /** The agent sending this for the sender, shown as "Sent via <name>". Forwards leave it out. */
  via?: InputMessageVia
  /** Album: consecutive photos/videos from one sender sharing this id. Zero means none. */
  groupedId?: bigint
  /**
   * Runs the insert in a transaction the caller owns, so several sends can be
   * stored together (`sendMultiMedia`). Defaults to a transaction of its own.
   */
  insertRunner?: <T>(insert: (tx: Transaction) => Promise<T>) => Promise<T>
}

/**
 * Rejects an `insertRunner` insert when the caller abandons the whole batch (another album item
 * failed). It passes through the insert's error handling untouched: the caller reports the item
 * that actually failed.
 */
export class InsertRunnerAborted extends Error {
  constructor(readonly reason: unknown) {
    super("insert abandoned with its batch")
  }
}

type Output = {
  updates: Update[]
  /** With addMentionedUsers: who was added, and who can't see the thread and couldn't be. */
  mentionAdds?: MentionAdds
}

type MentionAdds = { addedUserIds: number[]; unaddedUserIds: number[] }

const log = new Log("functions.sendMessage")

/** Older clients take the message, or its media, from a push rather than from the send's result. */
export const shouldPublishSendMessageToCurrentSession = ({
  isRealtimeV3Session,
  currentUserLayer,
  hasAttachments,
}: {
  isRealtimeV3Session: boolean
  currentUserLayer: number
  hasAttachments: boolean
}): boolean => !isRealtimeV3Session && (currentUserLayer < 2 || hasAttachments)

const photoFiles = (photo: DbFullPhoto | null | undefined): DbFullPlainFile[] =>
  photo?.photoSizes?.map((size) => size.file) ?? []

/**
 * Media ids are sequential, so only the sender's own uploads can be attached by id.
 * Forwarding clones source media into the forwarder's ownership first. Missing and
 * foreign ids fail alike so ids can't be probed.
 */
/** Media that can be part of an album: photos, videos and documents, never stickers. */
export const isAlbumMediaType = (mediaType: string | null, isSticker: boolean | undefined): boolean =>
  isSticker !== true && (mediaType === "photo" || mediaType === "video" || mediaType === "document")

const loadOwnedMedia = async <Media>(
  pending: Promise<Media | undefined>,
  files: (media: Media) => DbFullPlainFile[],
  userId: number,
): Promise<Media> => {
  const media = await pending.catch((error: unknown) => {
    if (error instanceof ModelError) return undefined
    throw error
  })
  const mediaFiles = media === undefined ? [] : files(media)
  if (media === undefined || mediaFiles.length === 0 || mediaFiles.some((file) => file.userId !== userId)) {
    throw new InlineError(InlineError.ApiError.MEDIA_NOT_OWNED)
  }
  return media
}

export const sendMessage = async (input: Input, context: FunctionContext): Promise<Output> => {
  // input data
  const receivedAt = Date.now()
  const messageDate = resolveMessageDate(input.sendDate, receivedAt)
  const date = messageDate.date
  const fromId = context.currentUserId
  const currentUserId = context.currentUserId
  let senderIsBotLookup: Promise<boolean> | undefined
  const senderIsBot = () =>
    (senderIsBotLookup ??=
      context.isBot !== undefined
        ? Promise.resolve(context.isBot)
        : UsersModel.getUserById(currentUserId).then((user) => user?.bot === true))
  let chat = await ChatModel.getChatFromInputPeerUnchecked(input.peerId, context)
  await AccessGuards.ensureChatAccess(chat, currentUserId)
  await ensurePrivatePeerCanReceiveMessages(chat, currentUserId)
  if (chat.parentChatId != null) await ensureCanWriteUnderBotDm(chat, currentUserId)
  if (chat.type === "private" && (await senderIsBot())) await ensureBotCanReachDmPeer(chat, currentUserId)
  const inputPeer = Encoders.peerFromChat(chat, { currentUserId })
  const chatId = chat.id
  if (input.paceBotSender) {
    const committed = await paceBotSend({
      chatId, currentUserId, randomId: input.randomId, isBot: input.paceBotSender.isBot,
    })
    if (committed) return { updates: committed }
  }
  if (input.sourceChatId !== undefined) {
    const sourceChatId = Number(input.sourceChatId)
    if (!Number.isSafeInteger(sourceChatId) || sourceChatId <= 0 || sourceChatId === chatId) {
      throw RealtimeRpcError.BadRequest()
    }
    const sourceChat = await getChatById(sourceChatId)
    if (!(await senderIsBot()) || !sourceChat) throw RealtimeRpcError.BadRequest()
    await AccessGuards.ensureChatAccess(sourceChat, currentUserId)
    const sourceContext = chatAgentContext(sourceChat)
    const destinationContext = chatAgentContext(chat)
    if (Number(sourceContext?.botUserId) !== currentUserId || destinationContext === undefined) {
      throw RealtimeRpcError.BadRequest()
    }
  }
  if (input.initialAgentContext && input.randomId) {
    const normalizedRetryContext = normalizeAgentThreadContext(input.initialAgentContext)
    const recovered = await recoverInitialAgentMessageRetry({
      chatId,
      currentUserId,
      randomId: input.randomId,
      expectedContext: normalizedRetryContext,
    })
    if (recovered) return { updates: recovered }
  }
  const replyToMsgIdNumber = input.replyToMessageId ? Number(input.replyToMessageId) : null
  const via = await resolveMessageVia({ via: input.via, currentUserId, senderIsBot })
  const currentSessionConnections = connectionManager
    .getUserConnections(currentUserId)
    .filter(({ sessionId }) => sessionId === context.currentSessionId)
  const currentUserLayer = currentSessionConnections.reduce(
    (layer, connection) => Math.max(layer, connection.layer ?? 0),
    0,
  )
  const isRealtimeV3Session = currentSessionConnections.some(({ version }) => version === ConnVersion.REALTIME_V3)
  if (messageDate.replaced && input.sendDate !== undefined) {
    logReplacedSendDate({
      userId: currentUserId,
      chatId,
      sendDate: input.sendDate,
      receivedAt,
      clientType: currentSessionConnections.find((connection) => connection.clientType)?.clientType,
      layer: currentUserLayer,
    })
  }

  // Quotes live in the text as blockquotes. A quote sent apart from a reply goes back in front
  // of the text. Sent blocks index the text as sent, so a send carrying them is left alone.
  const replyQuote =
    replyToMsgIdNumber !== null &&
    !input.parseMarkdown &&
    !input.blockContent &&
    !input.botBlockContent &&
    input.replyQuote?.trim()
      ? prependReplyQuote(input.replyQuote, input.message, input.entities)
      : undefined
  const inputText = replyQuote?.text ?? input.message
  const outgoingText = inputText
    ? await processOutgoingText({
        text: inputText,
        entities: replyQuote?.entities ?? input.entities,
        parseMarkdown: input.parseMarkdown,
        allowWidgets: context.isBot === true,
      })
    : undefined
  let text = outgoingText?.text
  let entities: MessageEntities | undefined
  try {
    entities = await resolveThreadTitleLinks({
      entities: outgoingText?.entities,
      context,
    })
    if (text && input.isForward) {
      entities = withoutBotCommands(entities)
    } else if (text) {
      entities = await resolveBotCommandTargets({
        text,
        entities,
        chat,
        currentUserId,
        replyToMessageId: replyToMsgIdNumber ?? undefined,
      })
    }
    entities = await dropUnreachableBotMentions(entities, currentUserId)
  } catch (error) {
    log.error("sendMessage failed to resolve outgoing entities", { chatId, currentUserId, error })
    if (RealtimeRpcError.is(error)) {
      throw error
    }
    throw RealtimeRpcError.InternalError()
  }

  await ensureUrgentNudgeHasPriorTwoWayChat({
    chat,
    currentUserId,
    isUrgentNudge: input.nudge === true && text?.trim() === URGENT_NUDGE_TEXT,
  })

  const groupMentions = await resolveGroupMentions({
    text: text ?? "",
    entities,
    chat,
    currentUserId,
  })
  entities = groupMentions.entities
  const destinationAgentContext = chatAgentContext(chat)
  const selfMentionsExactBoundAgent =
    Number(destinationAgentContext?.botUserId) === currentUserId &&
    (entities?.entities ?? []).some((entity) => {
      if (entity.entity.oneofKind !== "mention") return false
      const mention = entity.entity.mention
      return Number(mention.userId) === currentUserId && mention.agentId === destinationAgentContext?.agentId
    })
  if (selfMentionsExactBoundAgent && input.sourceChatId === undefined) {
    throw RealtimeRpcError.BadRequest()
  }
  const mentionedUserIds = new Set<number>([...getMentionedUserIds(entities), ...groupMentions.mentionedUserIds])

  let preparedBlockContent: PreparedBlockContent | undefined
  let botBlockContent: BlockContent | undefined
  if (input.botBlockContent) {
    const sender = await UsersModel.getUserById(currentUserId)
    if (!sender?.bot || input.parseMarkdown || input.blockContent) throw RealtimeRpcError.BadRequest()
    botBlockContent = validateBotBlockContent(text, input.botBlockContent)
  }
  const trustedBlockContent = input.blockContent ?? botBlockContent
  // Again after title links resolve, so a lone link to a thread made by title is a card too.
  const outgoingBlockContent = text ? embedLoneThreadLinks(text, entities, outgoingText?.blockContent) : undefined
  const parsedBlockContent = trustedBlockContent
    ? { blockContent: trustedBlockContent, imageSources: [] }
    : outgoingBlockContent
    ? {
        blockContent: outgoingBlockContent,
        imageSources: outgoingText?.blockImageSources ?? [],
      }
    : undefined
  if (text && parsedBlockContent) {
    try {
      preparedBlockContent = prepareBlockContent({
        text,
        entities,
        parsed: parsedBlockContent,
      })
    } catch (error) {
      log.error("rich content preparation failed; sending the plain projection", {
        chatId,
        currentUserId,
        errorType: error instanceof Error ? error.name : "UnknownError",
      })
    }
  }

  const hasInputUrlPreview = input.messageAttachments?.some((attachment) => attachment.urlPreviewId != null) ?? false
  const previewRoutes =
    text && !input.skipLinkProcessing && !hasInputUrlPreview
      ? getPreviewRoutesFromMessage(text, entities, parsedBlockContent?.blockContent)
      : []
  const hasLink = detectHasLink({ entities }) || hasInputUrlPreview || previewRoutes.length > 0

  // Encrypt
  const encryptedMessage = text ? encryptMessage(text) : undefined
  const normalizedActions = normalizeAndValidateMessageActions(input.actions, botBlockContent)
  validateBlockActionReferences(botBlockContent, normalizedActions)
  if (normalizedActions !== undefined && !(await senderIsBot())) {
    throw RealtimeRpcError.BadRequest()
  }

  // photo, video, document, voice ids
  let dbFullPhoto: DbFullPhoto | undefined
  let dbFullVideo: DbFullVideo | undefined
  let dbFullDocument: DbFullDocument | undefined
  let dbFullVoice: DbFullVoice | undefined
  let sticker: DbMessageSticker | undefined
  let mediaType: DbMessage["mediaType"] = null

  if (input.nudge) {
    mediaType = "nudge"
  } else if (input.stickerId !== undefined) {
    // The sticker's still picture is the message's photo, for clients and notifications that don't play stickers.
    const found = await findSendableSticker(input.stickerId, { forwarding: input.isForward ?? false })
    dbFullPhoto = found && await FileModel.getPhotoById(BigInt(found.photoId))
    if (!found || !dbFullPhoto) {
      // The pack may be gone since an earlier try was stored. That message went out, so answer with it.
      const existing = input.randomId ? await committedRetryUpdates(input.randomId, currentUserId, chatId) : undefined
      if (existing) return { updates: existing }
      throw RealtimeRpcError.BadRequestWithReason("This sticker isn't available.")
    }
    sticker = found.sticker
    mediaType = "photo"
  } else if (input.photoId) {
    dbFullPhoto = await loadOwnedMedia(FileModel.getPhotoById(input.photoId), photoFiles, currentUserId)
    mediaType = "photo"
  } else if (input.gifId !== undefined) {
    dbFullVideo = await findGifVideo(input.gifId)
    if (!dbFullVideo) throw RealtimeRpcError.BadRequestWithReason("This GIF isn't available.")
    mediaType = "video"
  } else if (input.remoteVideo) {
    mediaType = "remote_video"
  } else if (input.videoId && input.isForward) {
    // A forwarded GIF is still someone else's upload, see `forwardMessages`.
    dbFullVideo = await FileModel.getVideoById(input.videoId)
    mediaType = "video"
  } else if (input.videoId) {
    dbFullVideo = await loadOwnedMedia(
      FileModel.getVideoById(input.videoId),
      (video) => [video.file, ...photoFiles(video.photo)],
      currentUserId,
    )
    mediaType = "video"
  } else if (input.documentId) {
    dbFullDocument = await loadOwnedMedia(
      FileModel.getDocumentById(input.documentId),
      (document) => [document.file, ...photoFiles(document.photo)],
      currentUserId,
    )
    mediaType = "document"
  } else if (input.voiceId) {
    dbFullVoice = await loadOwnedMedia(FileModel.getVoiceById(input.voiceId), (voice) => [voice.file], currentUserId)
    mediaType = "voice"
  }

  const isSticker = sticker !== undefined || (input.isSticker ?? false)
  const groupedId = input.groupedId ? input.groupedId : undefined
  if (groupedId !== undefined && !isAlbumMediaType(mediaType, isSticker)) {
    throw RealtimeRpcError.BadRequest()
  }

  let initialAgentContext: AgentThreadContext | undefined
  let encodedInitialAgentContext: Buffer | undefined
  if (input.initialAgentContext) {
    initialAgentContext = await validateAgentThreadContext(input.initialAgentContext, {
      bindingActorUserId: currentUserId,
      operation: "initial_message",
    })
    const botUserId = Number(initialAgentContext.botUserId)
    encodedInitialAgentContext = encodeAgentThreadContext(initialAgentContext)
    if (chat.agentContext !== null) {
      if (!input.randomId || !Buffer.from(chat.agentContext).equals(encodedInitialAgentContext)) {
        throw RealtimeRpcError.BadRequest()
      }
      try {
        const existing = await MessageModel.getMessageByRandomId(input.randomId, currentUserId)
        if (existing.chatId !== chatId) throw RealtimeRpcError.BadRequest()
        return { updates: selfUpdatesFromExistingMessage(input.randomId, existing) }
      } catch (error) {
        if (error instanceof RealtimeRpcError) throw error
        throw RealtimeRpcError.BadRequest()
      }
    }

    const visibleBotIds = await getReachableBotUserIdsForChatScope(chat, currentUserId)
    if (!visibleBotIds.includes(botUserId)) throw RealtimeRpcError.UserIdInvalid()

    const hasConsumableInput =
      Boolean(text?.trim()) ||
      mediaType === "photo" ||
      mediaType === "video" ||
      mediaType === "document" ||
      mediaType === "voice" ||
      mediaType === "remote_video"
    if (!hasConsumableInput) throw RealtimeRpcError.BadRequest()
  }

  // encrypt entities
  const binaryEntities = entities ? MessageEntities.toBinary(entities) : undefined
  const encryptedEntities =
    binaryEntities && binaryEntities.length > 0 ? encryptMessageEntities(binaryEntities) : undefined
  const binaryActions = normalizedActions ? MessageActions.toBinary(normalizedActions) : undefined
  const encryptedActions = binaryActions && binaryActions.length > 0 ? encryptBinary(binaryActions) : undefined

  let fwdFromPeerUserId: number | null = null
  let fwdFromPeerChatId: number | null = null
  let fwdFromMessageId: number | null = null
  let fwdFromSenderId: number | null = null

  if (input.forwardHeader) {
    const forwardPeer = input.forwardHeader.fromPeerId.type
    switch (forwardPeer.oneofKind) {
      case "user":
        fwdFromPeerUserId = Number(forwardPeer.user.userId)
        break
      case "chat":
        fwdFromPeerChatId = Number(forwardPeer.chat.chatId)
        break
      case "self":
        fwdFromPeerUserId = currentUserId
        break
      default:
        break
    }

    fwdFromMessageId = Number(input.forwardHeader.fromMessageId)
    fwdFromSenderId = Number(input.forwardHeader.fromId)
  }

  // Mentioning someone brings them in, so the message reaches them. After every
  // check, so a send that fails validation adds nobody.
  const mentionAdds = input.addMentionedUsers
    ? await addMentionedParticipants(chat, getMentionedUserIds(entities), context)
    : undefined

  // A bot's silent send is routine status, such as agent and bridge progress:
  // no unread, no activity and no notifications. A person's silent send still
  // counts as unread and only skips the push.
  const countsAsUnread = !(input.sendMode === MessageSendMode.MODE_SILENT && (await senderIsBot()))

  let newMessage: DbMessage & { blockContent?: BlockContent | null }
  let update: UpdateSeqAndDate
  let agentContextUpdate: UpdateSeqAndDate | undefined
  let activityChanges: ActivityChanges = new Map()
  try {
    // The first history snapshot must see the message and its initial attachments together.
    ;({
      chat,
      message: newMessage,
      update,
      agentContextUpdate,
    } = await (input.insertRunner ?? ((insert) => db.transaction(insert)))(async (tx) => {
      const inserted = await MessageModel.insertMessage(
        {
          chatId: chatId,
          fromId: fromId,
          textEncrypted: encryptedMessage?.encrypted ?? null,
          textIv: encryptedMessage?.iv ?? null,
          textTag: encryptedMessage?.authTag ?? null,
          replyToMsgId: replyToMsgIdNumber,
          fwdFromPeerUserId: fwdFromPeerUserId,
          fwdFromPeerChatId: fwdFromPeerChatId,
          fwdFromMessageId: fwdFromMessageId,
          fwdFromSenderId: fwdFromSenderId,
          randomId: input.randomId,
          date: date,
          mediaType: mediaType,
          groupedId: groupedId ?? null,
          photoId: dbFullPhoto?.id ?? null,
          videoId: dbFullVideo?.id ?? null,
          documentId: dbFullDocument?.id ?? null,
          voiceId: dbFullVoice?.id ?? null,
          isSticker,
          stickerId: sticker?.id ?? null,
          remoteVideo: input.remoteVideo ?? null,
          hasLink: hasLink,
          countsAsUnread,
          entitiesEncrypted: encryptedEntities?.encrypted ?? null,
          entitiesIv: encryptedEntities?.iv ?? null,
          entitiesTag: encryptedEntities?.authTag ?? null,
          actionsEncrypted: encryptedActions?.encrypted ?? null,
          actionsIv: encryptedActions?.iv ?? null,
          actionsTag: encryptedActions?.authTag ?? null,
          viaApp: via.viaApp,
          viaBotUserId: via.viaBotUserId,
          viaName: via.viaName,
        },
        preparedBlockContent,
        tx,
        initialAgentContext && encodedInitialAgentContext
          ? { value: initialAgentContext, encoded: encodedInitialAgentContext }
          : undefined,
      )
      if (input.messageAttachments && input.messageAttachments.length > 0) {
        const attachmentRows = input.messageAttachments
          .map((attachment) => ({
            messageId: inserted.message.globalId,
            externalTaskId: attachment.externalTaskId ?? null,
            urlPreviewId: attachment.urlPreviewId ?? null,
          }))
          .filter((attachment) => attachment.externalTaskId !== null || attachment.urlPreviewId !== null)

        if (attachmentRows.length > 0) {
          await tx.insert(messageAttachments).values(attachmentRows)
        }
      }
      activityChanges = await recordMessageActivity(tx, {
        chat: inserted.chat,
        message: {
          messageId: inserted.message.messageId,
          fromId: inserted.message.fromId,
          countsAsUnread: inserted.message.countsAsUnread,
          isSystemMessage: inserted.message.systemMessageEncrypted !== null,
        },
        mentionedUserIds,
        repliedToMessageId: replyToMsgIdNumber ?? undefined,
      })
      return inserted
    }))
  } catch (error) {
    if (error instanceof InsertRunnerAborted) throw error
    if (error instanceof ModelError && error.code === ModelError.Codes.AGENT_CONTEXT_ALREADY_SET) {
      if (input.randomId && encodedInitialAgentContext && initialAgentContext) {
        const recovered = await recoverInitialAgentMessageRetry({
          chatId,
          currentUserId,
          randomId: input.randomId,
          expectedContext: initialAgentContext,
        })
        if (recovered) return { updates: recovered }
      }
      throw RealtimeRpcError.BadRequest()
    }
    if (error instanceof Error && error.message.includes("random_id_per_sender_unique") && input.randomId) {
      const existing = await committedRetryUpdates(input.randomId, currentUserId, chatId)
      // Used for a message in another chat. Answering with that one would tell the
      // sender this message went out when nothing was stored.
      if (!existing) throw RealtimeRpcError.BadRequest()
      log.debug("duplicate random id recovered from existing message", { currentUserId })
      return { updates: existing }
    } else {
      log.error("error inserting message", error)
      throw RealtimeRpcError.InternalError()
    }
  }

  if (sticker && !input.isForward) {
    applicationBackgroundWork.track(recordStickerUse(currentUserId, sticker.id).catch((error) => {
      log.warn("sticker use was not recorded", { error })
    }))
  }

  // Only what comes from the GIF picker, while apps hide it. People who can't see the list don't get one.
  const sentGif = input.gifId && !input.isForward ? dbFullVideo : undefined
  if (sentGif) {
    applicationBackgroundWork.track((async () => {
      if (!(await senderIsBot())) await recordGifUse(currentUserId, sentGif.id)
    })().catch((error) => {
      log.warn("a sent GIF was not kept", { error })
    }))
  }

  const updates = await deliverSentMessage({
    chat,
    inputPeer,
    message: newMessage,
    update,
    agentContext:
      initialAgentContext && agentContextUpdate ? { value: initialAgentContext, update: agentContextUpdate } : undefined,
    text,
    entities,
    mentionedUserIds,
    media: { photo: dbFullPhoto, video: dbFullVideo, document: dbFullDocument, voice: dbFullVoice, sticker },
    hasStoredAttachments: (input.messageAttachments?.length ?? 0) > 0,
    previewRoutes,
    activityChanges,
    sendMode: input.sendMode,
    sourceChatId: input.sourceChatId,
    pushToSendingSession: shouldPublishSendMessageToCurrentSession({
      isRealtimeV3Session,
      currentUserLayer,
      hasAttachments: mediaType !== null && mediaType !== "nudge",
    }),
    context,
  })
  return { updates, mentionAdds }
}

/**
 * Adds explicitly mentioned users who can't see a private thread yet, with the
 * same rules as adding them by hand. DMs and public threads never change.
 */
async function addMentionedParticipants(
  chat: DbChat,
  mentioned: Iterable<number>,
  context: FunctionContext,
): Promise<MentionAdds> {
  const addedUserIds: number[] = []
  const unaddedUserIds: number[] = []
  for (const userId of new Set(mentioned)) {
    if (userId === context.currentUserId) continue
    if (await AccessGuards.hasChatAccess(chat, userId)) continue
    if (chat.type !== "thread" || chat.publicThread === true) {
      unaddedUserIds.push(userId)
      continue
    }
    try {
      await addChatParticipant({ chatId: chat.id, userId }, context)
      addedUserIds.push(userId)
    } catch (error) {
      if (!(error instanceof RealtimeRpcError)) throw error
      unaddedUserIds.push(userId)
    }
  }
  return { addedUserIds, unaddedUserIds }
}

async function ensurePrivatePeerCanReceiveMessages(chat: DbChat, currentUserId: number): Promise<void> {
  if (chat.type !== "private" || chat.minUserId == null || chat.maxUserId == null) {
    return
  }

  const peerUserId = chat.minUserId === currentUserId ? chat.maxUserId : chat.minUserId
  if (peerUserId === currentUserId) {
    return
  }

  const peerUser = await UsersModel.getUserById(peerUserId)
  if (!peerUser || UsersModel.isDeleted(peerUser)) {
    throw RealtimeRpcError.PeerIdInvalid()
  }
  // A bot's DM takes messages from people who can reach the bot, and answers
  // to something the bot asked them there.
  if (peerUser.bot === true) await ensureCanWriteInBotDm(chat.id, peerUser, currentUserId)
}

async function ensureUrgentNudgeHasPriorTwoWayChat({
  chat,
  currentUserId,
  isUrgentNudge,
}: {
  chat: DbChat
  currentUserId: number
  isUrgentNudge: boolean
}): Promise<void> {
  if (!isUrgentNudge) {
    return
  }

  if (chat.type !== "private" || chat.minUserId == null || chat.maxUserId == null) {
    throw RealtimeRpcError.BadRequest()
  }

  const peerUserId = chat.minUserId === currentUserId ? chat.maxUserId : chat.minUserId
  if (peerUserId === currentUserId) {
    return
  }

  const priorAuthors = await db
    .selectDistinct({ fromId: messages.fromId })
    .from(messages)
    .where(and(eq(messages.chatId, chat.id), inArray(messages.fromId, [currentUserId, peerUserId])))
    .limit(2)

  const priorAuthorIds = new Set(priorAuthors.map(({ fromId }) => fromId))
  if (!priorAuthorIds.has(currentUserId) || !priorAuthorIds.has(peerUserId)) {
    throw RealtimeRpcError.BadRequest()
  }
}

/**
 * Before any write: a flooding bot gets RATE_LIMIT with a retry-after instead
 * of fanning more updates out to every recipient. A resend of a message that
 * already committed is not a new send, so it returns the original result.
 */
async function paceBotSend(input: {
  chatId: number
  currentUserId: number
  randomId: bigint | undefined
  isBot: boolean | undefined
}): Promise<Update[] | undefined> {
  try {
    await enforceBotSendPacing({ senderUserId: input.currentUserId, chatId: input.chatId, isBot: input.isBot })
    return undefined
  } catch (error) {
    if (input.randomId && RealtimeRpcError.is(error, RealtimeRpcError.Code.RATE_LIMIT)) {
      const existing = await committedRetryUpdates(input.randomId, input.currentUserId, input.chatId)
      if (existing) return existing
    }
    throw error
  }
}

async function committedRetryUpdates(randomId: bigint, currentUserId: number, chatId: number): Promise<Update[] | undefined> {
  let message: DbMessage
  try {
    message = await MessageModel.getMessageByRandomId(randomId, currentUserId)
  } catch (error) {
    if (error instanceof ModelError && error.code === ModelError.Codes.MESSAGE_INVALID) return undefined
    throw error
  }
  return message.chatId === chatId ? selfUpdatesFromExistingMessage(randomId, message) : undefined
}

function selfUpdatesFromExistingMessage(randomId: bigint, message: DbMessage): Update[] {
  return [
    {
      update: {
        oneofKind: "updateMessageId",
        updateMessageId: { messageId: BigInt(message.messageId), randomId: randomId },
      },
    },
    // No newMessage here: the sync engine fetches it once it detects the missing pts.
  ]
}

async function recoverInitialAgentMessageRetry(input: {
  chatId: number
  currentUserId: number
  randomId: bigint
  expectedContext: AgentThreadContext
}): Promise<Update[] | undefined> {
  let message: DbMessage
  try {
    message = await MessageModel.getMessageByRandomId(input.randomId, input.currentUserId)
  } catch (error) {
    if (error instanceof ModelError && error.code === ModelError.Codes.MESSAGE_INVALID) {
      return undefined
    }
    throw error
  }
  const persistedChat = await db._query.chats.findFirst({ where: eq(chats.id, input.chatId) })
  const persistedContext = persistedChat ? chatAgentContext(persistedChat) : undefined
  // The committed message already owns its optional Agent/configuration. Retry
  // identity is anchored by sender, random ID, Chat, and the required bot target.
  if (message.chatId !== input.chatId || persistedContext?.botUserId !== input.expectedContext.botUserId) {
    throw RealtimeRpcError.BadRequest()
  }
  return selfUpdatesFromExistingMessage(input.randomId, message)
}

