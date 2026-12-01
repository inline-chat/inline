import { SearchMessagesFilter, type InputPeer, type Message } from "@inline-chat/protocol/core"
import { MessageModel, type DbFullMessage, type MessageMediaFilter } from "@in/server/db/models/messages"
import type { FunctionContext } from "@in/server/functions/_types"
import { Encoders } from "@in/server/realtime/encoders/encoders"
import { Log } from "@in/server/utils/log"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import { getMessageThreadProjectionsMap } from "@in/server/modules/subthreads"
import { MessageSearchModule } from "@in/server/modules/search/messagesSearch"
import { CloudChatSearch } from "@in/server/modules/search/cloudChatSearch"
import { dialogs } from "@in/server/db/schema"
import type { Transaction } from "@in/server/db/types"
import { and, eq } from "drizzle-orm"

import { historyLimit, validateHistoryId, withHistorySnapshot } from "@in/server/modules/message/historySnapshot"

type Input = {
  peerId: InputPeer
  queries: string[]
  limit?: number
  offsetId?: bigint
  filter?: SearchMessagesFilter
  /** Count every match instead of returning a page; requires queries. */
  countOnly?: boolean
}

type Output = {
  messages: Message[]
  seq: bigint
  /** Set for count-only requests. */
  totalCount?: number
}

const log = new Log("functions.searchMessages")

const DEFAULT_LIMIT = 50

export const searchMessages = async (input: Input, context: FunctionContext): Promise<Output> => {
  const keywordGroups = normalizeQueries(input.queries)
  const mediaFilter = normalizeMediaFilter(input.filter)
  const hasQueries = keywordGroups.length > 0
  const hasFilter = mediaFilter !== undefined
  if (!hasQueries && !hasFilter) {
    throw RealtimeRpcError.BadRequest()
  }
  // A count needs a query, or a media filter on its own (links can only be found by scanning).
  const mediaCountFilter = !hasQueries && mediaFilter !== "links" ? mediaFilter : undefined
  if (input.countOnly && !hasQueries && !mediaCountFilter) {
    throw RealtimeRpcError.BadRequest()
  }

  if (input.countOnly) {
    return withHistorySnapshot(input.peerId, context.currentUserId, async (tx, chat) => {
      const afterMessageId = await clearedHistoryMaxId(tx, chat.id, context.currentUserId)
      // Text counts come from the word index when the whole chat is indexed; otherwise they scan.
      const totalCount =
        mediaCountFilter !== undefined
          ? await MessageModel.countMessagesWithMediaFilter({ chatId: chat.id, filter: mediaCountFilter, afterMessageId, tx })
          : ((await CloudChatSearch.countMessages({ chatId: chat.id, keywordGroups, afterMessageId, mediaFilter, tx })) ??
            (await MessageSearchModule.countMessagesInChat({
              chatId: chat.id,
              keywordGroups,
              afterMessageId,
              mediaFilter,
              tx,
            })))
      log.debug("searchMessages count", { chatId: chat.id, totalCount })
      return { messages: [], seq: BigInt(chat.updateSeq ?? 0), totalCount }
    })
  }

  const maxResults = historyLimit(input.limit, DEFAULT_LIMIT)
  validateHistoryId(input.offsetId)

  return withHistorySnapshot(input.peerId, context.currentUserId, async (tx, chat) => {
    const afterMessageId = await clearedHistoryMaxId(tx, chat.id, context.currentUserId)
    const canonicalPeer = Encoders.peerFromChat(chat, { currentUserId: context.currentUserId })
    log.debug("searchMessages start", {
      chatId: chat.id,
      queryCount: keywordGroups.length,
      keywordCount: keywordGroups.reduce((total, keywords) => total + keywords.length, 0),
      maxResults,
      offsetId: input.offsetId ? Number(input.offsetId) : undefined,
      mediaFilter,
    })

    if (!hasQueries && mediaFilter && mediaFilter !== "links") {
      const fullMessages = await MessageModel.getMessagesWithMediaFilter({
        chatId: chat.id,
        offsetId: input.offsetId,
        afterMessageId,
        limit: maxResults,
        filter: mediaFilter,
        tx,
      })
      const threadProjections = await getMessageThreadProjectionsMap({
        parentChatId: chat.id,
        parentMessageIds: fullMessages.map((message) => message.messageId),
        userId: context.currentUserId,
        tx,
      })

      return {
        seq: BigInt(chat.updateSeq ?? 0),
        messages: fullMessages.map((message) => {
          const threadProjection = threadProjections.get(message.messageId)
          return Encoders.fullMessage({
            message,
            encodingForUserId: context.currentUserId,
            encodingForPeer: { inputPeer: canonicalPeer },
            replies: threadProjection?.replies,
            subthread: threadProjection?.subthread,
          })
        }),
      }
    }

    // Whole words and phrases from the word index when the whole chat is indexed.
    // Otherwise, and for links, scan the history for substrings as before.
    const search = {
      chatId: chat.id,
      keywordGroups,
      maxResults,
      beforeMessageId: input.offsetId ? Number(input.offsetId) : undefined,
      afterMessageId,
      mediaFilter,
      tx,
    }
    const messageIds =
      (hasQueries ? await CloudChatSearch.searchMessages(search) : null) ??
      (await MessageSearchModule.searchMessagesInChat(search))

    if (messageIds.length === 0) {
      return { messages: [], seq: BigInt(chat.updateSeq ?? 0) }
    }

    const fullMessages = await MessageModel.getMessagesByIds(chat.id, messageIds, { tx })
    const orderedMessages = orderMessagesById(messageIds, fullMessages)
    if (orderedMessages.length !== messageIds.length) throw RealtimeRpcError.InternalError()
    const threadProjections = await getMessageThreadProjectionsMap({
      parentChatId: chat.id,
      parentMessageIds: orderedMessages.map((message) => message.messageId),
      userId: context.currentUserId,
      tx,
    })

    const encodedMessages = orderedMessages.map((message) => {
      const threadProjection = threadProjections.get(message.messageId)
      return Encoders.fullMessage({
        message,
        encodingForUserId: context.currentUserId,
        encodingForPeer: { inputPeer: canonicalPeer },
        replies: threadProjection?.replies,
        subthread: threadProjection?.subthread,
      })
    })

    return {
      seq: BigInt(chat.updateSeq ?? 0),
      messages: encodedMessages,
    }
  })
}

/**
 * History the viewer cleared for themselves is hidden in the app, so neither counts nor pages
 * return it: messages at or below this id are skipped.
 */
async function clearedHistoryMaxId(tx: Transaction, chatId: number, userId: number): Promise<number | undefined> {
  const [dialog] = await tx
    .select({ collapsedMaxId: dialogs.collapsedMaxId })
    .from(dialogs)
    .where(and(eq(dialogs.chatId, chatId), eq(dialogs.userId, userId)))
    .limit(1)
  return dialog?.collapsedMaxId ?? undefined
}

function normalizeQueries(queries: string[] | undefined): string[][] {
  if (!queries) {
    return []
  }

  const normalized = queries
    .map((query) =>
      query
        .split(/\s+/)
        .map((keyword) => keyword.trim().toLowerCase())
        .filter((keyword) => keyword.length > 0),
    )
    .map((keywords) => [...new Set(keywords)])
    .filter((keywords) => keywords.length > 0)

  return normalized
}

function normalizeMediaFilter(filter: SearchMessagesFilter | undefined): MessageMediaFilter | undefined {
  switch (filter) {
    case SearchMessagesFilter.FILTER_PHOTOS:
      return "photos"
    case SearchMessagesFilter.FILTER_VIDEOS:
      return "videos"
    case SearchMessagesFilter.FILTER_PHOTO_VIDEO:
      return "photo_video"
    case SearchMessagesFilter.FILTER_DOCUMENTS:
      return "documents"
    case SearchMessagesFilter.FILTER_LINKS:
      return "links"
    case SearchMessagesFilter.FILTER_VOICE_MEMOS:
      return "voice_memos"
    case SearchMessagesFilter.FILTER_UNSPECIFIED:
    case undefined:
      return undefined
    default:
      throw RealtimeRpcError.BadRequest()
  }
}

function orderMessagesById(messageIds: bigint[], messages: DbFullMessage[]): DbFullMessage[] {
  const messageMap = new Map<number, DbFullMessage>(messages.map((message) => [message.messageId, message]))

  const ordered: DbFullMessage[] = []
  for (const messageId of messageIds) {
    const message = messageMap.get(Number(messageId))
    if (message) {
      ordered.push(message)
    }
  }

  return ordered
}
