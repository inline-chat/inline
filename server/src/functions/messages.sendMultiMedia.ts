import { and, eq, inArray } from "drizzle-orm"
import type { InputPeer, MessageEntities, MessageSendMode, Update } from "@inline-chat/protocol/core"
import { db } from "@in/server/db"
import type { Transaction } from "@in/server/db/types"
import { messages } from "@in/server/db/schema"
import type { FunctionContext } from "@in/server/functions/_types"
import { InsertRunnerAborted, sendMessage } from "@in/server/functions/messages.sendMessage"
import { ChatModel } from "@in/server/db/models/chats"
import { enforceBotSendPacing } from "@in/server/modules/pacing/botSendPacing"
import { RealtimeRpcError } from "@in/server/realtime/errors"

/** The most items one album holds; clients split longer runs. */
export const MAX_MULTI_MEDIA_ITEMS = 10

type Item = {
  randomId: bigint
  photoId?: bigint
  videoId?: bigint
  documentId?: bigint
  message?: string
  entities?: MessageEntities
}

type Input = {
  peerId: InputPeer
  replyToMessageId?: bigint
  sendMode?: MessageSendMode
  groupedId: bigint
  sendDate?: number
  items: Item[]
  paceBotSender?: { isBot?: boolean }
}

type Waiting = {
  insert: (tx: Transaction) => Promise<unknown>
  resolve: (inserted: unknown) => void
  reject: (error: unknown) => void
}

/**
 * Sends an album in one call: every item or none, as consecutive messages.
 *
 * Each item goes through the normal send path (access, ownership, text and
 * mentions, pacing). Its insert is handed back here instead of running alone;
 * once every item is ready the inserts run in order in one transaction, which
 * holds the chat row, so no other message can land between them and a bad
 * item stores nothing. After the commit each item finishes (pushes,
 * notifications) in order, so recipients get the album's messages in order.
 */
export async function sendMultiMedia(input: Input, context: FunctionContext): Promise<{ updates: Update[] }> {
  const { items } = input
  if (items.length < 2 || items.length > MAX_MULTI_MEDIA_ITEMS) throw RealtimeRpcError.BadRequest()
  if (!input.groupedId) throw RealtimeRpcError.BadRequest()
  const randomIds = items.map((item) => item.randomId)
  if (randomIds.some((id) => !id) || new Set(randomIds).size !== randomIds.length) throw RealtimeRpcError.BadRequest()
  for (const item of items) {
    const media = [item.photoId, item.videoId, item.documentId].filter((id) => id !== undefined)
    if (media.length !== 1) throw RealtimeRpcError.BadRequest()
  }

  // A retry of an album that already landed answers with the stored ids, like a
  // single send's retry. Some but not all stored means the items were sent
  // apart, and any in another chat that the ids were used there; this call
  // can't complete either as one album.
  const storedAlbum = async (): Promise<{ updates: Update[] } | "none" | "mismatch"> => {
    const stored = await db
      .select({ randomId: messages.randomId, messageId: messages.messageId, chatId: messages.chatId })
      .from(messages)
      .where(and(eq(messages.fromId, context.currentUserId), inArray(messages.randomId, randomIds)))
    if (stored.length === 0) return "none"
    if (stored.length !== items.length) return "mismatch"
    const chat = await ChatModel.getChatFromInputPeerUnchecked(input.peerId, context)
    if (stored.some((row) => row.chatId !== chat.id)) return "mismatch"
    const byRandomId = new Map(stored.map((row) => [row.randomId, row.messageId]))
    return {
      updates: randomIds.map((randomId) => ({
        update: {
          oneofKind: "updateMessageId",
          updateMessageId: { messageId: BigInt(byRandomId.get(randomId)!), randomId },
        },
      })),
    }
  }
  const earlier = await storedAlbum()
  if (earlier === "mismatch") throw RealtimeRpcError.BadRequest()
  if (earlier !== "none") return earlier
  // A bot pays for the whole album at once, or for none of it: paced item by
  // item, a bot short of tokens lost the ones its first items took, and one
  // that waited exactly the retry-after could never send the album.
  if (input.paceBotSender) {
    await enforceBotSendPacing({
      senderUserId: context.currentUserId,
      chatId: async () => (await ChatModel.getAuthorizedChatFromInputPeer(input.peerId, context)).id,
      isBot: input.paceBotSender.isBot,
      count: items.length,
    })
  }

  const waiting: (Waiting | null | undefined)[] = Array.from({ length: items.length })
  let arrived = 0
  let failure: { error: unknown } | undefined
  // Once stored, a failing item must not cancel the rest: they are committed.
  let committed = false
  let allArrived!: () => void
  const ready = new Promise<void>((resolve) => (allArrived = resolve))

  const arrive = (index: number, entry: Waiting | null) => {
    if (waiting[index] !== undefined) return
    waiting[index] = entry
    if (++arrived === items.length) allArrived()
  }
  const abort = (error: unknown) => {
    if (failure) return
    failure = { error }
    if (committed) return
    for (const entry of waiting) entry?.reject(new InsertRunnerAborted(error))
  }

  const sends = items.map((item, index) =>
    sendMessage(
      {
        peerId: input.peerId,
        message: item.message,
        entities: item.entities,
        randomId: item.randomId,
        photoId: item.photoId,
        videoId: item.videoId,
        documentId: item.documentId,
        replyToMessageId: index === 0 ? input.replyToMessageId : undefined,
        sendMode: input.sendMode,
        sendDate: input.sendDate,
        groupedId: input.groupedId,
        insertRunner: <T>(insert: (tx: Transaction) => Promise<T>) =>
          new Promise<T>((resolve, reject) => {
            if (failure) return reject(new InsertRunnerAborted(failure.error))
            arrive(index, { insert, resolve: resolve as (inserted: unknown) => void, reject })
          }),
      },
      context,
    ).then(
      (result) => {
        // A send can finish without inserting (a paced retry of a stored message).
        arrive(index, null)
        return result
      },
      (error: unknown) => {
        abort(error)
        throw error
      },
    ),
  )
  const settled = Promise.allSettled(sends)

  await Promise.race([ready, settled])
  if (!failure) {
    const entries = waiting.filter((entry): entry is Waiting => entry != null)
    try {
      const inserted = await db.transaction(async (tx) => {
        const results: unknown[] = []
        for (const entry of entries) results.push(await entry.insert(tx))
        return results
      })
      committed = true
      // One at a time, so each item's pushes go out before the next item's.
      for (const [index, entry] of entries.entries()) {
        entry.resolve(inserted[index])
        await sends[waiting.indexOf(entry)]!.catch(() => {})
      }
    } catch (error) {
      abort(error)
    }
  }

  const results = await settled
  // After a commit, a failure here was in an item's follow-up work: the album is
  // stored, and the client's retry gets every id back from the stored rows.
  if (failure) {
    if (!committed) {
      // Nothing of this call was stored. A concurrent retry of the same album may have
      // stored it first (this transaction then hit its random ids): answer with those ids.
      const stored = await storedAlbum()
      if (stored !== "none" && stored !== "mismatch") return stored
      // The item that failed, not the others abandoned because of it.
      throw failure.error
    }
    const firstRejected = results.find((result) => result.status === "rejected")
    throw firstRejected?.status === "rejected" ? firstRejected.reason : failure.error
  }
  return { updates: results.flatMap((result) => (result.status === "fulfilled" ? result.value.updates : [])) }
}
