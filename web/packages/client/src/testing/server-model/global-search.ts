import {
  GlobalMessageSearchHit,
  GlobalSearchExcerpt,
  GlobalSearchExcerpt_Field,
  RpcError_Code,
  type RpcCall,
} from "@inline-chat/protocol/core"
import type { RpcOutcome } from "./model"
import { chatPeer, type ModelMessage } from "./protocol"

type Input = Extract<RpcCall["input"], { oneofKind: "searchMessagesGlobal" }>["searchMessagesGlobal"]

const EXCERPT_LENGTH = 200
const BEFORE_MATCH = 48

const segmenter = new Intl.Segmenter(undefined, { granularity: "word" })
const wordsOf = (text: string) =>
  Array.from(segmenter.segment(text)).flatMap(({ segment, index, isWordLike }) =>
    isWordLike ? [{ word: segment.toLowerCase(), index, length: segment.length }] : [],
  )

/**
 * `SEARCH_MESSAGES_GLOBAL` as the server answers it, in small: messages that
 * hold every word of the query, whole and in any order, newest first, each
 * with an excerpt around its first match. `chats` gives each chat's messages
 * newest first. One page only; no file names, filters or phrases.
 */
export const searchAllChats = (input: Input, chats: Iterable<Iterable<ModelMessage>>): RpcOutcome => {
  const wanted = new Set(wordsOf(input.query).map(({ word }) => word))
  if (wanted.size === 0 || input.query.includes("*") || input.query.split('"').length % 2 === 0) {
    return { error: { code: RpcError_Code.BAD_REQUEST, message: "query" } }
  }
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 50)
  const [first] = wanted
  const found: { message: ModelMessage; matches: ReturnType<typeof wordsOf> }[] = []
  for (const messages of chats) {
    let left = limit
    for (const message of messages) {
      if (left === 0) break
      // Cheap first: most messages hold none of it.
      if (!message.text.toLowerCase().includes(first!)) continue
      const matches = wordsOf(message.text).filter(({ word }) => wanted.has(word))
      if (new Set(matches.map(({ word }) => word)).size < wanted.size) continue
      found.push({ message, matches })
      left -= 1
    }
  }
  const newestFirst = (left: bigint, right: bigint) => (left > right ? -1 : left < right ? 1 : 0)
  found.sort(
    ({ message: left }, { message: right }) =>
      newestFirst(left.date, right.date) || newestFirst(left.chatId, right.chatId) || newestFirst(left.id, right.id),
  )
  const hits = found.slice(0, limit).map(({ message, matches }) => {
    const from = Math.max(0, matches[0]!.index - BEFORE_MATCH)
    const text = message.text.slice(from, from + EXCERPT_LENGTH)
    return GlobalMessageSearchHit.create({
      peer: chatPeer(message.chatId),
      chatId: message.chatId,
      messageId: message.id,
      date: message.date,
      fromUserId: message.fromId,
      excerpts: [
        GlobalSearchExcerpt.create({
          field: GlobalSearchExcerpt_Field.BODY,
          text,
          highlights: matches
            .filter(({ index, length }) => index + length <= from + text.length)
            .map(({ index, length }) => ({ offset: index - from, length })),
        }),
      ],
    })
  })
  return { result: { oneofKind: "searchMessagesGlobal", searchMessagesGlobal: { hits, indexIncomplete: false } } }
}
