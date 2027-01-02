import { removeActivityForMessages } from "@in/server/modules/activityItems"
import {
  MessageActions,
  MessageEntities,
  type AgentThreadContext,
  type AgentSessionMessageInfo,
  type BlockContent,
  type InputPeer,
} from "@inline-chat/protocol/core"
import { cleanMultilinePreviewText, cleanPreviewText } from "@inline-chat/url-preview"
import { db } from "@in/server/db"
import { padIdList, preparedShape } from "@in/server/db/preparedQueries"
import { ModelError } from "@in/server/db/models/_errors"
import { ChatModel } from "@in/server/db/models/chats"
import {
  FileModel,
  type DbFullDocument,
  type DbFullPhoto,
  type DbFullVideo,
  type DbFullVoice,
  type InputDbFullDocument,
  type InputDbFullPhoto,
  type InputDbFullVideo,
  type InputDbFullVoice,
} from "@in/server/db/models/files"
import {
  chats,
  agentSessionMessages,
  agentSessions,
  blockContents,
  messages,
  type DbBlockContent,
  type DbChat,
  type DbMessage,
  type DbNewMessage,
  type DbReaction,
  type DbTranslation,
  type DbUser,
} from "@in/server/db/schema"
import type { Transaction } from "@in/server/db/types"
import { messageAttachments, type DbMessageAttachment } from "@in/server/db/schema/attachments"
import { decryptMessage, encryptMessage, encryptMessageEntities } from "@in/server/modules/encryption/encryptMessage"
import { Log, LogLevel } from "@in/server/utils/log"
import { and, asc, desc, eq, gt, inArray, isNull, lt, not, or, sql } from "drizzle-orm"
import {
  decrypt,
  decryptBinary,
  encryptBinary,
  EncryptionConfigurationError,
} from "@in/server/modules/encryption/encryption"
import type { DbExternalTask, DbLinkEmbed } from "@in/server/db/schema/attachments"
import { Encryption2 } from "@in/server/modules/encryption/encryption2"
import { UpdateBucket } from "@in/server/db/schema/updates"
import { UpdatesModel, type UpdateSeqAndDate } from "@in/server/db/models/updates"
import { detectHasLink } from "@in/server/modules/message/linkDetection"
import type { DbMessageSticker } from "@in/server/modules/stickers/encode"
import { getMessageStickers } from "@in/server/modules/stickers/messageStickers"
import { persistChatMetadataUpdates, type ChatMetadataUpdate } from "@in/server/modules/chatMetadataUpdates"
import { decryptSystemMessagePayload, type SystemMessage } from "@in/server/modules/systemMessages/payload"
import {
  insertPreparedBlockContent,
  deleteUnreferencedBlockContents,
  replacePreparedBlockContent,
  type PreparedBlockContent,
} from "@in/server/modules/message/blockContentStorage"
import { decryptStoredBlockContent } from "@in/server/modules/message/blockContentPayload"
import { collectReadyBlockPhotoIds, validateBlockContent } from "@in/server/modules/message/blockContent"
import { decryptAgentRef } from "@in/server/modules/agentSessions/crypto"
import { messageActivityPredicate } from "@in/server/modules/message/activity"
import { invalidateGridTranscriptionForHistory } from "@in/server/modules/grid/transcription/state"

const log = new Log("MessageModel", LogLevel.INFO)

const previewTitleLength = 180
const previewDescriptionLength = 420
const previewSiteNameLength = 80

export const MessageModel = {
  //deleteMessage: deleteMessage,
  deleteMessages: deleteMessages,
  insertMessage: insertMessage,
  getMessages: getMessages,
  getLatestMessagesForChat: getLatestMessagesForChat,
  getMessagesWithMediaFilter: getMessagesWithMediaFilter,
  countMessagesWithMediaFilter: countMessagesWithMediaFilter,
  getMessage: getMessage, // 1 msg
  getMessageByRandomId: getMessageByRandomId,
  getMessagesByIds: getMessagesByIds,
  getMessagesAroundTarget: getMessagesAroundTarget,
  getNonFullMessagesRange: getNonFullMessagesRange,
  processMessages: processMessages,
  processMessage: processMessage,
  editMessage: editMessage,
  processAttachments: processAttachments,
  getAttachmentsByMessageGlobalIds: getAttachmentsByMessageGlobalIds,
  getNonFullMessagesFromNewToOld: getNonFullMessagesFromNewToOld,
  getSenderIdForMessage: getSenderIdForMessage,
  hasEarlierAlbumMessage: hasEarlierAlbumMessage,
}

export type DbInputFullAttachment = DbMessageAttachment & {
  externalTask?: DbExternalTask | null
  linkEmbed?:
    | (DbLinkEmbed & {
        photo?: InputDbFullPhoto | null
        authorPhoto?: InputDbFullPhoto | null
        video?: InputDbFullVideo | null
        document?: InputDbFullDocument | null
      })
    | null
}

export type DbInputFullMessage = DbMessage & {
  from: DbUser
  reactions: DbReaction[]
  photo: InputDbFullPhoto | null
  video: InputDbFullVideo | null
  document: InputDbFullDocument | null
  voice?: InputDbFullVoice | null
  messageAttachments?: DbInputFullAttachment[]
  blockContent?: DbBlockContent | null
  agentSession?: AgentSessionMessageInfo
}

export type MessageMediaFilter = "photos" | "videos" | "photo_video" | "documents" | "links" | "voice_memos"

export type ProcessedMessage = Omit<
  DbMessage,
  | "textEncrypted"
  | "textIv"
  | "textTag"
  | "entitiesEncrypted"
  | "entitiesIv"
  | "entitiesTag"
  | "actionsEncrypted"
  | "actionsIv"
  | "actionsTag"
  | "systemMessageEncrypted"
  | "systemMessageIv"
  | "systemMessageTag"
> & {
  text: string | null
  entities: MessageEntities | null
  actions?: MessageActions | null
  systemMessage: SystemMessage | null
  blockContent: BlockContent | null
}

export type ProcessedMessageTranslation = Omit<
  DbTranslation,
  "translation" | "translationIv" | "translationTag" | "entities"
> & {
  translation: string | null

  /** entities in the translation */
  entities: MessageEntities | null
}

export type ProcessedMessageAndTranslation = ProcessedMessage & {
  translation: ProcessedMessageTranslation | null
}

export type DbFullMessage = Omit<
  DbMessage,
  | "textEncrypted"
  | "textIv"
  | "textTag"
  | "entitiesEncrypted"
  | "entitiesIv"
  | "entitiesTag"
  | "actionsEncrypted"
  | "actionsIv"
  | "actionsTag"
  | "systemMessageEncrypted"
  | "systemMessageIv"
  | "systemMessageTag"
> & {
  text: string | null
  entities: MessageEntities | null
  actions?: MessageActions | null
  systemMessage: SystemMessage | null
  blockContent: BlockContent | null
  blockContentPhotos?: ReadonlyMap<bigint, DbFullPhoto>
  from: DbUser
  reactions: DbReaction[]
  photo: DbFullPhoto | null
  video: DbFullVideo | null
  document: DbFullDocument | null
  voice: DbFullVoice | null
  sticker?: DbMessageSticker
  messageAttachments?: ProcessedAttachment[]
  agentSession?: AgentSessionMessageInfo
}

export type ProcessedExternalTask = Omit<DbExternalTask, "title" | "titleIv" | "titleTag"> & {
  title: string | null
}

export type ProcessedLinkEmbed = Omit<
  DbLinkEmbed,
  | "url"
  | "urlIv"
  | "urlTag"
  | "title"
  | "titleIv"
  | "titleTag"
  | "description"
  | "descriptionIv"
  | "descriptionTag"
  | "author"
  | "authorIv"
  | "authorTag"
  | "externalUrl"
  | "externalUrlIv"
  | "externalUrlTag"
  | "embedUrl"
  | "embedUrlIv"
  | "embedUrlTag"
> & {
  url: string | null
  title: string | null
  description: string | null
  author: string | null
  externalUrl: string | null
  embedUrl: string | null
  photo?: DbFullPhoto | null
  authorPhoto?: DbFullPhoto | null
  video?: DbFullVideo | null
  document?: DbFullDocument | null
}

export type ProcessedAttachment = Omit<DbMessageAttachment, "externalTask" | "linkEmbed"> & {
  externalTask?: ProcessedExternalTask | null
  linkEmbed?: ProcessedLinkEmbed | null
}

export type ProcessedMessageAttachment = Omit<DbMessageAttachment, "externalTask" | "linkEmbed"> & {
  externalTask?: ProcessedExternalTask | null
  linkEmbed?: ProcessedLinkEmbed | null
}

function cleanStoredPreviewText(value: string | null | undefined, maxLength: number): string | null {
  return cleanPreviewText(value, maxLength)
}

function cleanStoredPreviewDescription(value: string | null | undefined): string | null {
  return cleanMultilinePreviewText(value, previewDescriptionLength)
}

type GetMessagesMode = "latest" | "older" | "newer" | "around"

type GetMessagesInput = {
  currentUserId: number
  tx?: Transaction
  chatId?: number
  offsetId?: bigint
  limit?: number
  mode?: GetMessagesMode
  beforeId?: bigint
  afterId?: bigint
  anchorId?: bigint
  beforeLimit?: number
  afterLimit?: number
  includeAnchor?: boolean
  /** Add the rest of an album cut by a page edge the page reads toward (`completeAlbumEdges`). */
  completeAlbums?: boolean
}

const fullPhotoRelations = {
  with: {
    photoSizes: {
      with: {
        file: true,
      },
    },
  },
} as const

const fullVideoRelations = {
  with: {
    file: true,
    photo: fullPhotoRelations,
  },
} as const

const fullDocumentRelations = {
  with: {
    file: true,
    photo: fullPhotoRelations,
  },
} as const

const fullVoiceRelations = {
  with: {
    file: true,
  },
} as const

/** Everything a client is shown of an attachment. */
export const messageAttachmentRelations = {
  externalTask: true,
  linkEmbed: {
    with: {
      photo: fullPhotoRelations,
      authorPhoto: fullPhotoRelations,
      video: fullVideoRelations,
      document: fullDocumentRelations,
    },
  },
} as const

// Keep attachments out of message-root relation trees. Drizzle builds aliases from
// the full relation path, and Postgres truncates identifiers over 63 bytes.
const fullMessageRelations = {
  from: true,
  reactions: true,
  photo: fullPhotoRelations,
  video: fullVideoRelations,
  document: fullDocumentRelations,
  voice: fullVoiceRelations,
  blockContent: true,
} as const

function getResolvedHistoryMode(input: GetMessagesInput): GetMessagesMode {
  if (input.mode) {
    return input.mode
  }

  // Legacy compatibility: offset_id implies older-page mode.
  if (input.offsetId !== undefined) {
    return "older"
  }

  return "latest"
}

async function getAttachmentsByMessageGlobalIds(
  globalIds: bigint[],
  tx?: Transaction,
): Promise<Map<bigint, DbInputFullAttachment[]>> {
  const ids = Array.from(new Set(globalIds))
  const byMessageId = new Map<bigint, DbInputFullAttachment[]>()

  if (ids.length === 0) {
    return byMessageId
  }

  // Padded ids keep this hydration to a few prepared shapes; IN ignores duplicates.
  const paddedIds = padIdList(ids)
  const attachments = await preparedShape(`messages.attachments.${paddedIds.length}`, (tx ?? db)._query.messageAttachments.findMany({
    where: inArray(messageAttachments.messageId, paddedIds),
    orderBy: asc(messageAttachments.id),
    with: messageAttachmentRelations,
  }))

  for (const attachment of attachments) {
    if (attachment.messageId === null) {
      continue
    }

    let list = byMessageId.get(attachment.messageId)
    if (!list) {
      list = []
      byMessageId.set(attachment.messageId, list)
    }

    list.push(attachment)
  }

  return byMessageId
}

async function addMessageAttachments(
  messagesList: DbInputFullMessage[],
  tx?: Transaction,
): Promise<DbInputFullMessage[]> {
  const attachmentsByMessageId = await getAttachmentsByMessageGlobalIds(
    messagesList.map((message) => message.globalId),
    tx,
  )

  return messagesList.map((message) => ({
    ...message,
    messageAttachments: attachmentsByMessageId.get(message.globalId) ?? [],
  }))
}

async function addAgentSessionInfo(
  messagesList: DbInputFullMessage[],
  tx?: Transaction,
): Promise<DbInputFullMessage[]> {
  const globalIds = Array.from(new Set(messagesList.map((message) => message.globalId)))
  if (globalIds.length === 0) return messagesList

  const paddedIds = padIdList(globalIds)
  const rows = await preparedShape(`messages.agentSessions.${paddedIds.length}`, (tx ?? db)
    .select({
      messageGlobalId: agentSessionMessages.messageGlobalId,
      agentSessionId: agentSessionMessages.agentSessionId,
      provider: agentSessions.provider,
      role: agentSessionMessages.role,
      relation: agentSessionMessages.relation,
    })
    .from(agentSessionMessages)
    .innerJoin(agentSessions, eq(agentSessions.id, agentSessionMessages.agentSessionId))
    .where(inArray(agentSessionMessages.messageGlobalId, paddedIds)))

  const byMessageGlobalId = new Map<bigint, AgentSessionMessageInfo>()
  const ambiguousMessageGlobalIds = new Set<bigint>()
  for (const row of rows) {
    if (row.messageGlobalId === null) continue
    if (ambiguousMessageGlobalIds.has(row.messageGlobalId)) continue
    if (byMessageGlobalId.has(row.messageGlobalId)) {
      byMessageGlobalId.delete(row.messageGlobalId)
      ambiguousMessageGlobalIds.add(row.messageGlobalId)
      continue
    }
    byMessageGlobalId.set(row.messageGlobalId, {
      agentSessionId: row.agentSessionId,
      provider: row.provider,
      role: row.role,
      relation: row.relation,
    })
  }

  return messagesList.map((message) => ({
    ...message,
    agentSession: byMessageGlobalId.get(message.globalId),
  }))
}

async function processMessages(messagesList: DbInputFullMessage[], tx?: Transaction): Promise<DbFullMessage[]> {
  const hydrated = await addAgentSessionInfo(await addMessageAttachments(messagesList, tx), tx)
  const stickersById = await getMessageStickers(messagesList.flatMap((message) => message.stickerId ?? []), tx)
  const processed = hydrated.map((message) => {
    const sticker = message.stickerId === null ? undefined : stickersById.get(message.stickerId)
    return sticker ? { ...processMessage(message), sticker } : processMessage(message)
  })
  const readyPhotoIdsByMessage = processed.map((message) =>
    message.blockContent ? collectReadyBlockPhotoIds(message.blockContent) : [],
  )
  const readyPhotoIds = readyPhotoIdsByMessage.flat()
  if (readyPhotoIds.length === 0) return processed

  const photos = await FileModel.getPhotosByIds(readyPhotoIds, tx)
  if (photos.length === 0) return processed

  const photosById = new Map(photos.map((photo) => [BigInt(photo.id), photo]))
  return processed.map((message, index) => {
    const blockContentPhotos = new Map<bigint, DbFullPhoto>()
    for (const photoId of readyPhotoIdsByMessage[index] ?? []) {
      const photo = photosById.get(photoId)
      if (photo) blockContentPhotos.set(photoId, photo)
    }
    return blockContentPhotos.size > 0 ? { ...message, blockContentPhotos } : message
  })
}

async function getMessages(inputPeer: InputPeer, input: GetMessagesInput): Promise<DbFullMessage[]> {
  const { currentUserId } = input
  const chatId = input.chatId ?? (await ChatModel.getChatIdFromInputPeer(inputPeer, { currentUserId }))

  if (!chatId) {
    throw ModelError.ChatInvalid
  }

  const mode = getResolvedHistoryMode(input)
  const completeAlbums = <Row extends AlbumEdgeRow>(rows: Row[], edges: { older: boolean; newer: boolean }) =>
    input.completeAlbums
      ? completeAlbumEdges(rows, edges, (direction, edge) =>
          (input.tx ?? db)._query.messages.findMany({
            where: and(
              eq(messages.chatId, chatId),
              direction === "older" ? lt(messages.messageId, edge) : gt(messages.messageId, edge),
            ),
            orderBy: direction === "older" ? desc(messages.messageId) : asc(messages.messageId),
            limit: maxAlbumSize - 1,
            with: fullMessageRelations,
          }) as unknown as Promise<Row[]>,
        )
      : Promise.resolve(rows)

  if (mode === "latest") {
    // History pages are prepared: (chat_id, message_id) ordering serves every chat.
    const latestMessages = await preparedShape("messages.history.latest", (input.tx ?? db)._query.messages.findMany({
      where: eq(messages.chatId, chatId),
      orderBy: desc(messages.messageId),
      limit: input.limit ?? 60,
      with: fullMessageRelations,
    }))

    return processMessages(await completeAlbums(latestMessages, { older: true, newer: false }), input.tx)
  }

  if (mode === "older") {
    const beforeId = input.beforeId ?? input.offsetId
    const beforeIdNumber = beforeId ? Number(beforeId) : undefined

    const olderMessages = await preparedShape(beforeIdNumber ? "messages.history.older" : "messages.history.latest", (input.tx ?? db)._query.messages.findMany({
      where: beforeIdNumber
        ? and(eq(messages.chatId, chatId), lt(messages.messageId, beforeIdNumber))
        : eq(messages.chatId, chatId),
      orderBy: desc(messages.messageId),
      limit: input.limit ?? 60,
      with: fullMessageRelations,
    }))

    return processMessages(await completeAlbums(olderMessages, { older: true, newer: false }), input.tx)
  }

  if (mode === "newer") {
    if (input.afterId === undefined) {
      return []
    }

    const afterIdNumber = Number(input.afterId)

    const newerMessagesAsc = await preparedShape("messages.history.newer", (input.tx ?? db)._query.messages.findMany({
      where: and(eq(messages.chatId, chatId), gt(messages.messageId, afterIdNumber)),
      orderBy: asc(messages.messageId),
      limit: input.limit ?? 60,
      with: fullMessageRelations,
    }))

    newerMessagesAsc.reverse()
    return processMessages(await completeAlbums(newerMessagesAsc, { older: false, newer: true }), input.tx)
  }

  // mode === "around"
  if (input.anchorId === undefined) {
    return []
  }

  const anchorIdNumber = Number(input.anchorId)
  const includeAnchor = input.includeAnchor ?? true
  const aroundLimit = input.limit ?? 60
  const readAround = async (tx: Transaction) => {
    const anchorMessages = includeAnchor
      ? await tx._query.messages.findMany({
          where: and(eq(messages.chatId, chatId), eq(messages.messageId, anchorIdNumber)),
          limit: 1,
          with: fullMessageRelations,
        })
      : []

    const defaultBeforeLimit = Math.floor(aroundLimit / 2)
    const defaultAfterLimit = Math.max(aroundLimit - defaultBeforeLimit - anchorMessages.length, 0)
    const beforeLimit = Math.max(input.beforeLimit ?? defaultBeforeLimit, 0)
    const afterLimit = Math.max(input.afterLimit ?? defaultAfterLimit, 0)

    const beforeMessages =
      beforeLimit > 0
        ? await tx._query.messages.findMany({
            where: and(eq(messages.chatId, chatId), lt(messages.messageId, anchorIdNumber)),
            orderBy: desc(messages.messageId),
            limit: beforeLimit,
            with: fullMessageRelations,
          })
        : []
    const afterMessages =
      afterLimit > 0
        ? await tx._query.messages.findMany({
            where: and(eq(messages.chatId, chatId), gt(messages.messageId, anchorIdNumber)),
            orderBy: asc(messages.messageId),
            limit: afterLimit,
            with: fullMessageRelations,
          })
        : []

    return [...beforeMessages, ...anchorMessages, ...afterMessages]
  }
  const combinedAround = input.tx
    ? await readAround(input.tx)
    : await db.transaction(readAround, { isolationLevel: "repeatable read", accessMode: "read only" })

  combinedAround.sort((a, b) => b.messageId - a.messageId)

  return processMessages(await completeAlbums(combinedAround, { older: true, newer: true }), input.tx)
}

/** Clients split larger picks, so an album never has more messages than this. */
export const maxAlbumSize = 10

type AlbumEdgeRow = { messageId: number; fromId: number; groupedId: bigint | null }

/** Same album: consecutive messages from one sender sharing a non-zero grouped id. */
const sameAlbum = (a: AlbumEdgeRow, b: AlbumEdgeRow) =>
  a.groupedId !== null && a.groupedId !== 0n && a.groupedId === b.groupedId && a.fromId === b.fromId

/**
 * A history page never ends inside an album. When the message at an edge the
 * page reads toward is part of an album, the album's messages past that edge
 * are added (at most `maxAlbumSize - 1` rows, read only when the edge has a
 * grouped id), so clients always receive whole albums. `rows` is newest first,
 * and so is the result.
 */
export async function completeAlbumEdges<Row extends AlbumEdgeRow>(
  rows: Row[],
  edges: { older: boolean; newer: boolean },
  readPast: (direction: "older" | "newer", edgeMessageId: number) => Promise<Row[]>,
): Promise<Row[]> {
  const continuation = async (direction: "older" | "newer", edge: Row | undefined): Promise<Row[]> => {
    if (!edge || edge.groupedId === null || edge.groupedId === 0n) return []
    const past = await readPast(direction, edge.messageId)
    const members: Row[] = []
    for (const row of past) {
      if (!sameAlbum(edge, row)) break
      members.push(row)
    }
    return members
  }
  const older = edges.older ? await continuation("older", rows.at(-1)) : []
  const newer = edges.newer ? await continuation("newer", rows[0]) : []
  if (older.length === 0 && newer.length === 0) return rows
  // `newer` was read oldest first; the result is newest first.
  return [...newer.reverse(), ...rows, ...older]
}

/** Reads the newest message identities and core rows from an existing snapshot. */
async function getLatestMessagesForChat(chatId: number, limit: number, tx: Transaction): Promise<DbFullMessage[]> {
  const latestMessages = await tx._query.messages.findMany({
    where: eq(messages.chatId, chatId),
    orderBy: desc(messages.messageId),
    limit,
    with: fullMessageRelations,
  })

  return processMessages(latestMessages, tx)
}

/** A newest-first page of media matches, older than `offsetId` and newer than `afterMessageId` when set. */
async function getMessagesWithMediaFilter(input: {
  chatId: number
  offsetId?: bigint
  afterMessageId?: number
  limit: number
  filter: Exclude<MessageMediaFilter, "links">
  tx?: Transaction
}): Promise<DbFullMessage[]> {
  const beforeId = input.offsetId === undefined ? undefined : Number(input.offsetId)
  const result = await (input.tx ?? db)._query.messages.findMany({
    where: and(
      eq(messages.chatId, input.chatId),
      beforeId === undefined ? undefined : lt(messages.messageId, beforeId),
      input.afterMessageId === undefined ? undefined : gt(messages.messageId, input.afterMessageId),
      buildMediaFilterClause(input.filter),
    ),
    orderBy: desc(messages.messageId),
    limit: input.limit,
    with: fullMessageRelations,
  })
  return processMessages(result, input.tx)
}

/** Counts the chat's messages that match a media filter, newer than `afterMessageId` when set. */
async function countMessagesWithMediaFilter(input: {
  chatId: number
  filter: Exclude<MessageMediaFilter, "links">
  afterMessageId?: number
  tx?: Transaction
}): Promise<number> {
  const [row] = await (input.tx ?? db)
    .select({ count: sql<number>`count(*)::int` })
    .from(messages)
    .where(
      and(
        eq(messages.chatId, input.chatId),
        input.afterMessageId === undefined ? undefined : gt(messages.messageId, input.afterMessageId),
        buildMediaFilterClause(input.filter),
      ),
    )
  return row?.count ?? 0
}

export function buildMediaFilterClause(filter: MessageMediaFilter | undefined) {
  // Unsupported fileId-only attachments remain ordinary history rows. Resource
  // predicates omit them before LIMIT so a short matching page proves exhaustion.
  const photos = not(isNull(messages.photoId))
  const videos = and(isNull(messages.photoId), not(isNull(messages.videoId)))
  const notNudge = sql`${messages.mediaType} IS DISTINCT FROM 'nudge'`
  switch (filter) {
    case "photos":
      return and(photos, notNudge, sql`${messages.isSticker} IS NOT TRUE`)
    case "videos":
      return and(videos, notNudge, sql`${messages.isSticker} IS NOT TRUE`)
    case "photo_video":
      return and(or(photos, videos), notNudge, sql`${messages.isSticker} IS NOT TRUE`)
    case "documents":
      return and(
        isNull(messages.photoId),
        isNull(messages.videoId),
        not(isNull(messages.documentId)),
        notNudge,
        sql`${messages.isSticker} IS NOT TRUE`,
      )
    case "links":
      return or(
        eq(messages.hasLink, true),
        isNull(messages.hasLink),
        sql`EXISTS (SELECT 1 FROM message_attachments AS preview_attachment WHERE
        preview_attachment.message_id = ${messages.globalId} AND preview_attachment.url_preview_id IS NOT NULL)`,
      )
    case "voice_memos":
      return and(
        isNull(messages.photoId),
        isNull(messages.videoId),
        isNull(messages.documentId),
        not(isNull(messages.voiceId)),
        notNudge,
      )
    default:
      return undefined
  }
}

type StoredMessageContent = Pick<
  DbMessage,
  "chatId" | "messageId" | "text" | "textEncrypted" | "textIv" | "textTag" | "entitiesEncrypted" | "entitiesIv" | "entitiesTag"
>

/**
 * A message whose stored text can't be decrypted, such as one written under another key, reads
 * as empty instead of failing every chat list and history page it appears in. A missing or
 * malformed key still throws.
 */
function decryptStoredText(message: StoredMessageContent): string | null {
  if (!message.textEncrypted || !message.textIv || !message.textTag) return message.text
  try {
    return decryptMessage({ encrypted: message.textEncrypted, iv: message.textIv, authTag: message.textTag })
  } catch (error) {
    if (error instanceof EncryptionConfigurationError) throw error
    log.error("Failed to decrypt message text", { chatId: message.chatId, messageId: message.messageId, error })
    return null
  }
}

function decryptStoredEntities(message: StoredMessageContent): MessageEntities | null {
  if (!message.entitiesEncrypted || !message.entitiesIv || !message.entitiesTag) return null
  try {
    return MessageEntities.fromBinary(
      decryptBinary({ encrypted: message.entitiesEncrypted, iv: message.entitiesIv, authTag: message.entitiesTag }),
    )
  } catch (error) {
    if (error instanceof EncryptionConfigurationError) throw error
    log.error("Failed to decrypt message entities", { chatId: message.chatId, messageId: message.messageId, error })
    return null
  }
}

function processMessage(message: DbInputFullMessage): DbFullMessage {
  const text = decryptStoredText(message)
  const { blockContent, entities } = decodeBlockContentProjection(
    message.blockContent,
    text,
    decryptStoredEntities(message),
  )

  return {
    ...message,
    text,
    entities,
    hasLink:
      (message.hasLink ?? detectHasLink({ entities })) ||
      (message.messageAttachments?.some((attachment) => attachment.linkEmbed != null) ?? false),
    actions:
      message.actionsEncrypted && message.actionsIv && message.actionsTag
        ? MessageActions.fromBinary(
            decryptBinary({
              encrypted: message.actionsEncrypted,
              iv: message.actionsIv,
              authTag: message.actionsTag,
            }),
          )
        : null,
    systemMessage:
      message.systemMessageEncrypted && message.systemMessageIv && message.systemMessageTag
        ? decryptSystemMessagePayload({
            encrypted: message.systemMessageEncrypted,
            iv: message.systemMessageIv,
            authTag: message.systemMessageTag,
          })
        : null,
    blockContent,
    photo: message.photo ? FileModel.processFullPhoto(message.photo) : null,
    video: message.video ? FileModel.processFullVideo(message.video) : null,
    document: message.document ? FileModel.processFullDocument(message.document) : null,
    voice: message.voice ? FileModel.processFullVoice(message.voice) : null,
    messageAttachments: message.messageAttachments ? processAttachments(message.messageAttachments) : [],
  }
}

/**
 * Reads a message's blocks and the entities that go with them. Blocks are ranges over the text, so
 * a copy of different text drops them. Entities alone can differ on messages edited before
 * db8e7deeb: an edit that removed the last entity rewrote the block copy but left the old entities
 * on the message. The block copy is the newer of the two there, so its entities win.
 */
function decodeBlockContentProjection(
  row: DbBlockContent | null | undefined,
  text: string | null,
  entities: MessageEntities | null,
): { blockContent: BlockContent | null; entities: MessageEntities | null } {
  if (!row || text === null) return { blockContent: null, entities }

  try {
    const stored = decryptStoredBlockContent({
      encrypted: row.payloadEncrypted,
      iv: row.payloadIv,
      authTag: row.payloadTag,
    })

    const entitiesMatch = equalMessageEntities(stored.entities, entities)
    if (stored.text !== text) {
      log.error("block content mirror mismatch", {
        mismatchKind: entitiesMatch ? "text" : "text_and_entities",
        contentSchemaVersion: row.schemaVersion,
        contentRevision: row.revision,
      })
      return { blockContent: null, entities }
    }

    validateBlockContent(text, stored.blockContent, "persisted")
    if (!entitiesMatch) {
      log.warn("block content entities differ from the message; using the block copy", {
        contentSchemaVersion: row.schemaVersion,
        contentRevision: row.revision,
      })
    }
    return {
      blockContent: stored.blockContent,
      entities: entitiesMatch ? entities : stored.entities ?? null,
    }
  } catch (error) {
    log.error("invalid block content projection", {
      contentSchemaVersion: row.schemaVersion,
      contentRevision: row.revision,
      errorType: error instanceof Error ? error.name : "UnknownError",
    })
    return { blockContent: null, entities }
  }
}

function equalMessageEntities(left: MessageEntities | undefined, right: MessageEntities | null): boolean {
  const leftBytes = left ? MessageEntities.toBinary(left) : new Uint8Array()
  const rightBytes = right ? MessageEntities.toBinary(right) : new Uint8Array()
  return Buffer.from(leftBytes).equals(Buffer.from(rightBytes))
}

type InsertMessageOutput = {
  chat: DbChat
  message: DbMessage & { blockContent?: BlockContent | null }
  update: UpdateSeqAndDate
  agentContextUpdate?: UpdateSeqAndDate
}

async function insertMessage(
  message: Omit<DbNewMessage, "messageId">,
  preparedBlockContent?: PreparedBlockContent,
  transaction?: Transaction,
  initialAgentContext?: { value: AgentThreadContext; encoded: Uint8Array },
): Promise<InsertMessageOutput> {
  const chatId = message.chatId

  const insert = async (tx: Transaction): Promise<InsertMessageOutput> => {
    // First lock the specific chat row
    const [chat] = await preparedShape("chats.lockById", tx
      .select()
      .from(chats)
      .where(eq(chats.id, message.chatId))
      .for("update") // This locks the row
      .limit(1))

    if (!chat) {
      throw ModelError.ChatInvalid
    }

    if (initialAgentContext && chat.agentContext !== null) {
      throw ModelError.AgentContextAlreadySet
    }

    if (initialAgentContext) {
      const [existingSession] = await tx
        .select({
          botUserId: agentSessions.botUserId,
          projectRefEncrypted: agentSessions.projectRefEncrypted,
        })
        .from(agentSessions)
        .where(eq(agentSessions.chatId, chat.id))
        .limit(1)
      const selectedProjectId = initialAgentContext.value.configuration?.projectId
      if (
        existingSession &&
        (existingSession.botUserId !== Number(initialAgentContext.value.botUserId) ||
          (selectedProjectId !== undefined &&
            (existingSession.projectRefEncrypted === null ||
              decryptAgentRef(existingSession.projectRefEncrypted) !== selectedProjectId)))
      ) {
        throw ModelError.AgentContextAlreadySet
      }
    }

    const agentContextUpdate = initialAgentContext
      ? await UpdatesModel.insertUpdate(tx, {
          update: {
            oneofKind: "chatInfo",
            chatInfo: {
              chatId: BigInt(chat.id),
              agentContext: initialAgentContext.value,
            },
          },
          bucket: UpdateBucket.Chat,
          entity: chat,
        })
      : undefined

    const nextId = ChatModel.nextMessageId(chat)
    const blockContentId = preparedBlockContent ? await insertPreparedBlockContent(tx, preparedBlockContent, 0) : null

    // Insert the new message
    const [newDbMessage] = await tx
      .insert(messages)
      .values({
        ...message,
        chatId: chatId,
        messageId: nextId,
        blockContentId,
      })
      .returning()

    if (!newDbMessage) {
      throw ModelError.Failed
    }

    // Insert update
    const update = await UpdatesModel.insertUpdate(tx, {
      update: {
        oneofKind: "newMessage",
        newMessage: {
          chatId: BigInt(chatId),
          msgId: BigInt(nextId),
        },
      },
      bucket: UpdateBucket.Chat,
      entity: agentContextUpdate ? { ...chat, updateSeq: agentContextUpdate.seq } : chat,
    })

    // Update chat's PTS and lastMsgId
    await tx
      .update(chats)
      .set({
        lastMsgId: nextId,
        lastMessageDate: newDbMessage.date,
        messageIdCounter: nextId,
        updateSeq: update.seq,
        lastUpdateDate: update.date,
        ...(initialAgentContext ? { agentContext: Buffer.from(initialAgentContext.encoded) } : {}),
      })
      .where(eq(chats.id, chatId))

    return {
      chat: {
        ...chat,
        agentContext: initialAgentContext ? Buffer.from(initialAgentContext.encoded) : chat.agentContext,
        lastMsgId: nextId,
        lastMessageDate: newDbMessage.date,
        messageIdCounter: nextId,
        updateSeq: update.seq,
        lastUpdateDate: update.date,
      },
      message: {
        ...newDbMessage,
        blockContent: preparedBlockContent?.blockContent ?? null,
      },
      update,
      agentContextUpdate,
    }
  }

  return transaction ? insert(transaction) : db.transaction(insert)
}

/**
 * Deletes multiple messages from a chat
 **/
async function deleteMessages(
  messageIds: bigint[],
  chatId: number,
  transaction?: Transaction,
): Promise<{
  update: UpdateSeqAndDate
  metadataChatUpdates: ChatMetadataUpdate[]
}> {
  log.trace("deleteMessages", { messageIds, chatId })

  // Use a transaction with FOR UPDATE to lock the row while we're working with it
  const persist = async (tx: Transaction) => {
    let [chat] = await tx.select().from(chats).where(eq(chats.id, chatId)).for("update")

    if (!chat) throw ModelError.ChatInvalid

    const messageIdsNum = messageIds.map((id) => Number(id))

    // Orphaning anchored children also mutates their chat rows. Own these
    // before the run fence, matching final writers' chat -> run order.
    await tx.select({ id: chats.id }).from(chats)
      .where(and(eq(chats.parentChatId, chatId), inArray(chats.parentMessageId, messageIdsNum)))
      .orderBy(chats.id).for("update")

    // Deleting a visible anchor/link retires capture and future enrollment.
    // A finalized turn deletion leaves its admitted/final dedup tombstone.
    await invalidateGridTranscriptionForHistory(tx, {
      messageRefs: messageIdsNum.map((messageId) => ({ chatId, messageId })),
      reason: "message_deleted",
    })

    // Clear first to allow for deleting
    await tx.update(chats).set({ lastMsgId: null, lastMessageDate: null }).where(eq(chats.id, chatId))

    const orphanedChatIds = await orphanReplyThreadsForDeletedMessages(tx, chatId, messageIdsNum)

    // Tell mentioned and replied-to users before the cascade removes their activity rows.
    await removeActivityForMessages(tx, { chat, messageIds: messageIdsNum })

    // Delete message
    let deleted = await tx
      .delete(messages)
      .where(and(eq(messages.chatId, chatId), inArray(messages.messageId, messageIdsNum)))
      .returning()

    if (deleted.length === 0) {
      log.trace("messages not found", { messageIds, chatId })
      throw ModelError.MessageInvalid
    }

    await deleteUnreferencedBlockContents(
      tx,
      deleted.flatMap((message) => (message.blockContentId ? [message.blockContentId] : [])),
    )

    let [message] = await tx
      .select({ messageId: messages.messageId, date: messages.date })
      .from(messages)
      .where(and(eq(messages.chatId, chatId), messageActivityPredicate()))
      .orderBy(desc(messages.messageId))
      .limit(1)

    const newLastMsgId = message?.messageId ?? null

    // Insert update
    const update = await UpdatesModel.insertUpdate(tx, {
      update: {
        oneofKind: "deleteMessages",
        deleteMessages: {
          chatId: BigInt(chatId),
          msgIds: messageIds,
        },
      },
      bucket: UpdateBucket.Chat,
      entity: chat,
    })

    await tx
      .update(chats)
      .set({
        // Update last message
        lastMsgId: newLastMsgId,
        lastMessageDate: message?.date ?? null,
        // Update PTS and update date
        updateSeq: update.seq,
        lastUpdateDate: update.date,
      })
      .where(eq(chats.id, chatId))

    const metadataChatUpdates = await persistChatMetadataUpdates(tx, orphanedChatIds)

    return { update, metadataChatUpdates }
  }

  return transaction ? persist(transaction) : db.transaction(persist)
}

async function orphanReplyThreadsForDeletedMessages(
  tx: Transaction,
  chatId: number,
  messageIds: number[],
): Promise<number[]> {
  const uniqueMessageIds = Array.from(new Set(messageIds))
  if (uniqueMessageIds.length === 0) {
    return []
  }

  const rows = await tx
    .update(chats)
    .set({ parentMessageId: null })
    .where(and(eq(chats.parentChatId, chatId), inArray(chats.parentMessageId, uniqueMessageIds)))
    .returning({ chatId: chats.id })

  return rows.map((row) => row.chatId)
}

type EditMessageInput = {
  messageId: number
  chatId: number
  text: string
  entities?: MessageEntities
  actions?: MessageActions
  blockContent?: PreparedBlockContent | null
  /** Bot/agent streaming edits reuse this mutation without presenting as user edits. */
  suppressEditDate?: boolean
  /** Used by asynchronous enhancements that must not replace a newer edit. */
  expectedRevision?: number
  expectedVoiceId?: number
}

export class MessageRevisionConflict extends Error {}

async function editMessage(input: EditMessageInput): Promise<{
  message: DbMessage & { blockContent?: BlockContent | null }
  update: UpdateSeqAndDate
}> {
  let { messageId, chatId, text, entities, actions } = input

  const encryptedMessage = text ? encryptMessage(text) : null
  const binaryEntities = entities ? MessageEntities.toBinary(entities) : null
  const encryptedEntities = binaryEntities && binaryEntities.length > 0 ? encryptMessageEntities(binaryEntities) : null
  const binaryActions = actions ? MessageActions.toBinary(actions) : undefined
  const encryptedActions = binaryActions && binaryActions.length > 0 ? encryptBinary(binaryActions) : undefined
  const hasLink = detectHasLink({ entities })

  let { message, update } = await db.transaction(async (tx) => {
    // First lock the specific chat row
    const [chat] = await preparedShape("chats.lockById", tx
      .select()
      .from(chats)
      .where(eq(chats.id, chatId))
      .for("update") // This locks the row
      .limit(1))

    if (!chat) {
      throw ModelError.ChatInvalid
    }

    const [currentMessage] = await tx
      .select({
        blockContentId: messages.blockContentId, rev: messages.rev, voiceId: messages.voiceId,
        systemMessageEncrypted: messages.systemMessageEncrypted,
        systemMessageIv: messages.systemMessageIv,
        systemMessageTag: messages.systemMessageTag,
      })
      .from(messages)
      .where(and(eq(messages.chatId, chatId), eq(messages.messageId, messageId)))
      .for("update")
      .limit(1)

    if (!currentMessage) {
      if (input.expectedRevision !== undefined || input.expectedVoiceId !== undefined) {
        throw new MessageRevisionConflict()
      }
      throw ModelError.MessageInvalid
    }
    if (
      currentMessage.systemMessageEncrypted && currentMessage.systemMessageIv && currentMessage.systemMessageTag &&
      decryptSystemMessagePayload({
        encrypted: currentMessage.systemMessageEncrypted,
        iv: currentMessage.systemMessageIv,
        authTag: currentMessage.systemMessageTag,
      }).event.oneofKind === "gridTranscript"
    ) {
      throw ModelError.MessageInvalid
    }
    if (
      (input.expectedRevision !== undefined && (currentMessage.rev ?? 0) !== input.expectedRevision) ||
      (input.expectedVoiceId !== undefined && currentMessage.voiceId !== input.expectedVoiceId)
    ) {
      throw new MessageRevisionConflict()
    }

    let nextBlockContentId = currentMessage.blockContentId
    if (input.blockContent) {
      if (currentMessage.blockContentId) {
        const [currentContent] = await tx
          .select({ revision: blockContents.revision })
          .from(blockContents)
          .where(eq(blockContents.id, currentMessage.blockContentId))
          .for("update")
          .limit(1)
        if (currentContent) {
          await replacePreparedBlockContent({
            tx,
            contentId: currentMessage.blockContentId,
            currentRevision: currentContent.revision,
            prepared: input.blockContent,
          })
        } else {
          nextBlockContentId = await insertPreparedBlockContent(tx, input.blockContent, 0)
        }
      } else {
        nextBlockContentId = await insertPreparedBlockContent(tx, input.blockContent, 0)
      }
    } else if (input.blockContent === null) {
      nextBlockContentId = null
    }

    const updatePayload: Record<string, unknown> = {
      editDate: input.suppressEditDate ? null : new Date(),
      rev: sql`${messages.rev} + 1`,
      // text
      text: null,
      textEncrypted: encryptedMessage?.encrypted ?? null,
      textIv: encryptedMessage?.iv ?? null,
      textTag: encryptedMessage?.authTag ?? null,
      // entities
      entitiesEncrypted: encryptedEntities?.encrypted ?? null,
      entitiesIv: encryptedEntities?.iv ?? null,
      entitiesTag: encryptedEntities?.authTag ?? null,
      hasLink: hasLink,
      blockContentId: nextBlockContentId,
    }

    // Optional action replacement semantics:
    // - undefined => keep existing
    // - empty rows => clear
    // - non-empty rows => replace
    if (actions !== undefined) {
      if ((actions.rows?.length ?? 0) === 0) {
        updatePayload["actionsEncrypted"] = null
        updatePayload["actionsIv"] = null
        updatePayload["actionsTag"] = null
      } else {
        updatePayload["actionsEncrypted"] = encryptedActions?.encrypted ?? null
        updatePayload["actionsIv"] = encryptedActions?.iv ?? null
        updatePayload["actionsTag"] = encryptedActions?.authTag ?? null
      }
    }

    // Confirm the message mutation before allocating a durable edit update.
    // If the message was deleted concurrently, throwing inside this
    // transaction rolls back both the message-side work and the chat update
    // sequence instead of committing a ghost edit update.
    const [editedMessage] = await tx
      .update(messages)
      .set(updatePayload)
      .where(and(eq(messages.chatId, chatId), eq(messages.messageId, messageId)))
      .returning()

    if (!editedMessage) {
      log.trace("message not found", { messageId, chatId })
      throw ModelError.MessageInvalid
    }

    if (input.blockContent === null && currentMessage.blockContentId) {
      await deleteUnreferencedBlockContents(tx, [currentMessage.blockContentId])
    }

    const update = await UpdatesModel.insertUpdate(tx, {
      update: {
        oneofKind: "editMessage",
        editMessage: {
          chatId: BigInt(chatId),
          msgId: BigInt(messageId),
        },
      },
      bucket: UpdateBucket.Chat,
      entity: chat,
    })

    await tx
      .update(chats)
      .set({
        updateSeq: update.seq,
        lastUpdateDate: update.date,
      })
      .where(eq(chats.id, chatId))

    return {
      message: {
        ...editedMessage,
        blockContent: input.blockContent === undefined ? undefined : input.blockContent?.blockContent ?? null,
      },
      update,
    }
  })

  return { message, update }
}

async function getMessageByRandomId(randomId: bigint, fromId: number): Promise<DbMessage> {
  let result = await db.query.messages.findMany({
    where: { randomId, fromId },
  })

  // Only one message should be found
  if (result.length !== 1) {
    log.trace("this should never happen: message not found by random id", { randomId, fromId })
    throw ModelError.MessageInvalid
  }

  return result[0]!
}

async function getMessage(messageId: number, chatId: number): Promise<DbFullMessage> {
  let result = await db._query.messages.findFirst({
    where: and(eq(messages.chatId, chatId), eq(messages.messageId, messageId)),
    with: fullMessageRelations,
  })

  if (!result) {
    throw ModelError.MessageInvalid
  }

  const [message] = await processMessages([result])
  return message!
}

/**
 * Decrypts a message translation
 * @param translation - The translation to decrypt
 * @returns The decrypted translation
 */
export function processMessageTranslation(translation: DbTranslation): ProcessedMessageTranslation {
  return {
    ...translation,
    translation:
      translation.translation && translation.translationIv && translation.translationTag
        ? decrypt({
            encrypted: translation.translation,
            iv: translation.translationIv,
            authTag: translation.translationTag,
          })
        : null,

    entities: translation.entities ? MessageEntities.fromBinary(Encryption2.decryptBinary(translation.entities)) : null,
  }
}

export function processAttachments(
  attachments: (DbMessageAttachment & {
    externalTask?: DbExternalTask | null
    linkEmbed?:
      | (DbLinkEmbed & {
          photo?: InputDbFullPhoto | null
          authorPhoto?: InputDbFullPhoto | null
          video?: InputDbFullVideo | null
          document?: InputDbFullDocument | null
        })
      | null
  })[],
): ProcessedMessageAttachment[] {
  return attachments.map((attachment) => {
    const { externalTask: _externalTask, linkEmbed: _linkEmbed, ...rest } = attachment
    let processed: ProcessedMessageAttachment = { ...rest }

    // Process externalTask if present
    if (attachment.externalTask) {
      // Omit encrypted fields from the spread
      const { title, titleIv, titleTag, ...rest } = attachment.externalTask
      processed.externalTask = {
        ...rest,
        title:
          title && titleIv && titleTag
            ? decrypt({
                encrypted: title,
                iv: titleIv,
                authTag: titleTag,
              })
            : null,
      }
    }

    // Process linkEmbed (url preview) if present
    if (attachment.linkEmbed) {
      const {
        url,
        urlIv,
        urlTag,
        title: linkTitle,
        titleIv: linkTitleIv,
        titleTag: linkTitleTag,
        description,
        descriptionIv,
        descriptionTag,
        author,
        authorIv,
        authorTag,
        externalUrl,
        externalUrlIv,
        externalUrlTag,
        embedUrl,
        embedUrlIv,
        embedUrlTag,
        photo,
        authorPhoto,
        video,
        document,
        ...rest
      } = attachment.linkEmbed
      processed.linkEmbed = {
        ...rest,
        siteName: cleanStoredPreviewText(rest.siteName, previewSiteNameLength),
        url:
          url && urlIv && urlTag
            ? decrypt({
                encrypted: url,
                iv: urlIv,
                authTag: urlTag,
              })
            : null,
        title:
          linkTitle && linkTitleIv && linkTitleTag
            ? cleanStoredPreviewText(
                decrypt({
                  encrypted: linkTitle,
                  iv: linkTitleIv,
                  authTag: linkTitleTag,
                }),
                previewTitleLength,
              )
            : null,
        description:
          description && descriptionIv && descriptionTag
            ? cleanStoredPreviewDescription(
                decrypt({
                  encrypted: description,
                  iv: descriptionIv,
                  authTag: descriptionTag,
                }),
              )
            : null,
        author:
          author && authorIv && authorTag
            ? cleanStoredPreviewText(
                decrypt({
                  encrypted: author,
                  iv: authorIv,
                  authTag: authorTag,
                }),
                previewSiteNameLength,
              )
            : null,
        externalUrl:
          externalUrl && externalUrlIv && externalUrlTag
            ? decrypt({
                encrypted: externalUrl,
                iv: externalUrlIv,
                authTag: externalUrlTag,
              })
            : null,
        embedUrl:
          embedUrl && embedUrlIv && embedUrlTag
            ? decrypt({
                encrypted: embedUrl,
                iv: embedUrlIv,
                authTag: embedUrlTag,
              })
            : null,
        photo: photo ? FileModel.processFullPhoto(photo) : null,
        authorPhoto: authorPhoto ? FileModel.processFullPhoto(authorPhoto) : null,
        video: video ? FileModel.processFullVideo(video) : null,
        document: document ? FileModel.processFullDocument(document) : null,
      }
    }

    return processed
  })
}

async function getNonFullMessagesRange(chatId: number, offsetId: number, limit: number): Promise<ProcessedMessage[]> {
  let result = await db._query.messages.findMany({
    where: and(eq(messages.chatId, chatId), gt(messages.messageId, offsetId)),
    orderBy: desc(messages.messageId),
    limit: limit ?? 60,
  })

  return result.map((msg) => ({
    ...msg,
    text: decryptStoredText(msg),
    entities: decryptStoredEntities(msg),
    actions:
      msg.actionsEncrypted && msg.actionsIv && msg.actionsTag
        ? MessageActions.fromBinary(
            decryptBinary({ encrypted: msg.actionsEncrypted, iv: msg.actionsIv, authTag: msg.actionsTag }),
          )
        : null,
    systemMessage:
      msg.systemMessageEncrypted && msg.systemMessageIv && msg.systemMessageTag
        ? decryptSystemMessagePayload({
            encrypted: msg.systemMessageEncrypted,
            iv: msg.systemMessageIv,
            authTag: msg.systemMessageTag,
          })
        : null,
    blockContent: null,
  }))
}

async function getNonFullMessagesFromNewToOld(input: {
  chatId: number
  newestMsgId: number
  limit: number
}): Promise<ProcessedMessage[]> {
  let result = await db._query.messages.findMany({
    where: and(eq(messages.chatId, input.chatId), lt(messages.messageId, input.newestMsgId)),
    orderBy: desc(messages.messageId),
    limit: input.limit,
  })

  result.reverse()

  return result.map((msg) => ({
    ...msg,
    text: decryptStoredText(msg),
    entities: decryptStoredEntities(msg),
    actions:
      msg.actionsEncrypted && msg.actionsIv && msg.actionsTag
        ? MessageActions.fromBinary(
            decryptBinary({ encrypted: msg.actionsEncrypted, iv: msg.actionsIv, authTag: msg.actionsTag }),
          )
        : null,
    systemMessage:
      msg.systemMessageEncrypted && msg.systemMessageIv && msg.systemMessageTag
        ? decryptSystemMessagePayload({
            encrypted: msg.systemMessageEncrypted,
            iv: msg.systemMessageIv,
            authTag: msg.systemMessageTag,
          })
        : null,
    blockContent: null,
  }))
}

async function getMessagesAroundTarget(
  chatId: number,
  targetMessageId: number,
  beforeCount: number = 15,
  afterCount: number = 15,
): Promise<ProcessedMessage[]> {
  const [messagesBefore, messagesAfter] = await Promise.all([
    // Get messages before the target (older messages) - optimized query
    db._query.messages.findMany({
      where: and(eq(messages.chatId, chatId), lt(messages.messageId, targetMessageId)),
      orderBy: desc(messages.messageId),
      limit: beforeCount,
    }),
    // Get messages after the target (newer messages) - optimized query
    db._query.messages.findMany({
      where: and(eq(messages.chatId, chatId), gt(messages.messageId, targetMessageId)),
      orderBy: asc(messages.messageId),
      limit: afterCount,
    }),
  ])

  // Reverse messagesBefore to get chronological order (oldest first)
  messagesBefore.reverse()

  // Combine in chronological order
  const combinedMessages = [...messagesBefore, ...messagesAfter]

  return combinedMessages.map((msg) => ({
    ...msg,
    text: decryptStoredText(msg),
    entities: decryptStoredEntities(msg),
    actions:
      msg.actionsEncrypted && msg.actionsIv && msg.actionsTag
        ? MessageActions.fromBinary(
            decryptBinary({ encrypted: msg.actionsEncrypted, iv: msg.actionsIv, authTag: msg.actionsTag }),
          )
        : null,
    systemMessage:
      msg.systemMessageEncrypted && msg.systemMessageIv && msg.systemMessageTag
        ? decryptSystemMessagePayload({
            encrypted: msg.systemMessageEncrypted,
            iv: msg.systemMessageIv,
            authTag: msg.systemMessageTag,
          })
        : null,
    blockContent: null,
  }))
}

/**
 * Get the sender ID for a message
 * @param input - The input object containing the chat ID and message IDs
 * @returns The sender ID or null if the message is not found
 */
/**
 * Whether an earlier message of the same album (same sender, same grouped id)
 * sits shortly before `messageId`. Reads at most a short id range on the
 * `(chat_id, message_id)` index; an album's messages are sent back to back.
 */
async function hasEarlierAlbumMessage(input: {
  chatId: number
  messageId: number
  fromId: number
  groupedId: bigint
}): Promise<boolean> {
  const earlier = await db
    .select({ messageId: messages.messageId })
    .from(messages)
    .where(
      and(
        eq(messages.chatId, input.chatId),
        lt(messages.messageId, input.messageId),
        gt(messages.messageId, input.messageId - 4 * maxAlbumSize),
        eq(messages.groupedId, input.groupedId),
        eq(messages.fromId, input.fromId),
      ),
    )
    .limit(1)
  return earlier.length > 0
}

async function getSenderIdForMessage({
  chatId,
  messageId,
}: {
  chatId: number
  messageId: number
}): Promise<number | undefined> {
  const message = await db.query.messages.findFirst({
    where: {
      chatId,
      messageId,
    },
    columns: {
      fromId: true,
    },
  })

  return message?.fromId ?? undefined
}

async function getMessagesByIds(
  chatId: number,
  messageIds: bigint[],
  options?: { tx?: Transaction },
): Promise<DbFullMessage[]> {
  if (messageIds.length === 0) {
    return []
  }

  const query = options?.tx?._query ?? db._query
  const result = await query.messages.findMany({
    where: and(
      eq(messages.chatId, chatId),
      inArray(
        messages.messageId,
        messageIds.map((id) => Number(id)),
      ),
    ),
    with: fullMessageRelations,
  })

  return processMessages(result, options?.tx)
}
