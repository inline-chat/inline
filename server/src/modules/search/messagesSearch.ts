import { db } from "@in/server/db"
import type { Transaction } from "@in/server/db/types"
import { buildMediaFilterClause } from "@in/server/db/models/messages"
import { messages } from "@in/server/db/schema"
import { MessageEntities } from "@inline-chat/protocol/core"
import { detectHasLink } from "@in/server/modules/message/linkDetection"
import { decryptBinary } from "@in/server/modules/encryption/encryption"
import { documents } from "@in/server/db/schema/media"
import { decryptMessage } from "@in/server/modules/encryption/encryptMessage"
import { decrypt } from "@in/server/modules/encryption/encryption"
import { and, desc, eq, gt, lt, sql } from "drizzle-orm"

const DEFAULT_BATCH_SIZE = 1000
/** Counting reads every row anyway, so larger batches mean fewer round trips. */
const COUNT_BATCH_SIZE = 5000

type SearchRow = {
  messageId: number
  hasLink: boolean | null
  hasPreview: boolean
  entitiesEncrypted: Buffer | null
  entitiesIv: Buffer | null
  entitiesTag: Buffer | null
  text: string | null
  textEncrypted: Buffer | null
  textIv: Buffer | null
  textTag: Buffer | null
  documentFileName: Buffer | null
  documentFileNameIv: Buffer | null
  documentFileNameTag: Buffer | null
}

type SearchMessagesInput = {
  chatId: number
  keywordGroups: string[][]
  maxResults: number
  batchSize?: number
  beforeMessageId?: number
  /** Only messages with a larger ID: the viewer's cleared history ends at this ID. */
  afterMessageId?: number
  mediaFilter?: MessageMediaFilter
  tx?: Transaction
}

export const MessageSearchModule = {
  searchMessagesInChat,
  countMessagesInChat,
}

type CountMessagesInput = Omit<SearchMessagesInput, "maxResults" | "beforeMessageId">

/** Counts every message in the chat that matches, scanning the whole history once. */
async function countMessagesInChat(input: CountMessagesInput): Promise<number> {
  // A running count: a chat with many matches doesn't hold every matching ID while it scans.
  let count = 0
  await scanMatches({ ...input, batchSize: input.batchSize ?? COUNT_BATCH_SIZE }, () => {
    count += 1
    return true
  })
  return count
}

export type MessageMediaFilter = "photos" | "videos" | "photo_video" | "documents" | "links" | "voice_memos"

async function searchMessagesInChat(input: SearchMessagesInput): Promise<bigint[]> {
  if (input.maxResults <= 0) return []
  const matchedMessageIds: bigint[] = []
  await scanMatches(input, (messageId) => {
    matchedMessageIds.push(messageId)
    return matchedMessageIds.length < input.maxResults
  })
  return matchedMessageIds
}

/**
 * Walks the chat newest first in batches and calls `onMatch` for each matching message until it
 * returns false or the history ends.
 */
async function scanMatches(
  input: Omit<SearchMessagesInput, "maxResults">,
  onMatch: (messageId: bigint) => boolean,
): Promise<void> {
  if (input.keywordGroups.length === 0 && input.mediaFilter !== "links") {
    return
  }

  const batchSize = input.batchSize && input.batchSize > 0 ? input.batchSize : DEFAULT_BATCH_SIZE
  let cursor: number | undefined = input.beforeMessageId
  const termGroups = input.keywordGroups.map(searchTerms)

  while (true) {
    const batch = await fetchSearchBatch(
      input.chatId,
      cursor,
      batchSize,
      input.mediaFilter,
      input.tx,
      input.keywordGroups.length > 0,
      input.afterMessageId,
    )

    if (batch.length === 0) {
      return
    }

    for (const row of batch) {
      if (
        input.mediaFilter === "links" &&
        !row.hasPreview &&
        !(
          row.hasLink ??
          detectHasLink({
            entities:
              row.entitiesEncrypted && row.entitiesIv && row.entitiesTag
                ? MessageEntities.fromBinary(
                    decryptBinary({
                      encrypted: row.entitiesEncrypted,
                      iv: row.entitiesIv,
                      authTag: row.entitiesTag,
                    }),
                  )
                : undefined,
          })
        )
      )
        continue
      if (input.keywordGroups.length > 0) {
        const searchText = getSearchText(row)
        if (!searchText || !matchesQueryGroups(searchText, termGroups)) {
          continue
        }
      }
      if (!onMatch(BigInt(row.messageId))) {
        return
      }
    }

    cursor = batch[batch.length - 1]?.messageId
  }
}

async function fetchSearchBatch(
  chatId: number,
  beforeMessageId: number | undefined,
  limit: number,
  mediaFilter: MessageMediaFilter | undefined,
  tx?: Transaction,
  needsText = true,
  afterMessageId?: number,
): Promise<SearchRow[]> {
  const baseWhereClause = and(
    eq(messages.chatId, chatId),
    beforeMessageId ? lt(messages.messageId, beforeMessageId) : undefined,
    afterMessageId ? gt(messages.messageId, afterMessageId) : undefined,
  )
  const mediaClause = buildMediaFilterClause(mediaFilter)
  const whereClause = mediaClause ? and(baseWhereClause, mediaClause) : baseWhereClause

  return (tx ?? db)
    .select({
      messageId: messages.messageId,
      hasLink: messages.hasLink,
      hasPreview: sql<boolean>`EXISTS (SELECT 1 FROM message_attachments AS preview_attachment WHERE preview_attachment.message_id = ${messages.globalId} AND preview_attachment.url_preview_id IS NOT NULL)`,
      entitiesEncrypted: messages.entitiesEncrypted,
      entitiesIv: messages.entitiesIv,
      entitiesTag: messages.entitiesTag,
      text: needsText ? messages.text : sql<string | null>`NULL`,
      textEncrypted: needsText ? messages.textEncrypted : sql<Buffer | null>`NULL`,
      textIv: needsText ? messages.textIv : sql<Buffer | null>`NULL`,
      textTag: needsText ? messages.textTag : sql<Buffer | null>`NULL`,
      documentFileName: needsText ? documents.fileName : sql<Buffer | null>`NULL`,
      documentFileNameIv: needsText ? documents.fileNameIv : sql<Buffer | null>`NULL`,
      documentFileNameTag: needsText ? documents.fileNameTag : sql<Buffer | null>`NULL`,
    })
    .from(messages)
    .leftJoin(documents, eq(messages.documentId, documents.id))
    .where(whereClause)
    .orderBy(desc(messages.messageId))
    .limit(limit)
}

function getMessageText(row: SearchRow): string | null {
  if (row.textEncrypted && row.textIv && row.textTag) {
    return decryptMessage({ encrypted: row.textEncrypted, iv: row.textIv, authTag: row.textTag })
  }
  return row.text ?? null
}

function getDocumentFileName(row: SearchRow): string | null {
  if (row.documentFileName && row.documentFileNameIv && row.documentFileNameTag) {
    return decrypt({
      encrypted: row.documentFileName,
      iv: row.documentFileNameIv,
      authTag: row.documentFileNameTag,
    })
  }
  return null
}

function getSearchText(row: SearchRow): string | null {
  const text = getMessageText(row)
  const fileName = getDocumentFileName(row)

  if (!text && !fileName) {
    return null
  }

  if (text && fileName) {
    return `${text} ${fileName}`
  }

  return text ?? fileName
}

/** A quoted phrase is one term, as in the word index. Without a closed quote, every word stands alone. */
function searchTerms(keywords: string[]): string[] {
  const parts = keywords.join(" ").split('"')
  if (parts.length === 1 || parts.length % 2 === 0) return keywords
  const terms = parts.flatMap((part, index) => (index % 2 ? [part.trim()] : part.split(" "))).filter(Boolean)
  return terms.length > 0 ? terms : keywords
}

function matchesQueryGroups(text: string, termGroups: string[][]): boolean {
  // A phrase can run over a line break.
  const haystack = text.toLowerCase().replace(/\s+/gu, " ")
  return termGroups.some((terms) => terms.every((term) => haystack.includes(term)))
}
