import type { InputPeer, Update } from "@inline-chat/protocol/core"
import type { ServerUpdate } from "@in/server/protocol/server"
import type { FunctionContext } from "@in/server/functions/_types"
import { db } from "@in/server/db"
import { ChatModel } from "@in/server/db/models/chats"
import { UpdatesModel, type UpdateSeqAndDate } from "@in/server/db/models/updates"
import { chats, type DbChat } from "@in/server/db/schema"
import { UpdateBucket } from "@in/server/db/schema/updates"
import { clearExpiredChatHistory, ensureCanClearHistory } from "@in/server/modules/historyClear"
import { invalidateChatInfoCache } from "@in/server/modules/cache/chatInfo"
import { publishCacheInvalidation } from "@in/server/modules/cache/cluster"
import { publishDurableReference } from "@in/server/modules/internalMessaging/durable"
import { insertAutoDeleteSystemMessage } from "@in/server/modules/systemMessages"
import { getUpdateGroupFromInputPeer } from "@in/server/modules/updates"
import { encodeDateStrict } from "@in/server/realtime/encoders/helpers"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import { RealtimeUpdates } from "@in/server/realtime/message"
import { Log } from "@in/server/utils/log"
import { eq } from "drizzle-orm"

const log = new Log("functions.setChatAutoDelete")

const DAY_SECONDS = 86_400
const MAX_AUTO_DELETE_DAYS = 365

type SetChatAutoDeleteInput = {
  peer: InputPeer
  /** Seconds; 0 turns auto-delete off. */
  period: number
}

type Committed =
  | { changed: false }
  | { changed: true; chat: DbChat; update: UpdateSeqAndDate; previous: number | null; next: number | null }

/** Whole days from 1 to 365, or 0 for off (returned as null). */
export function normalizeAutoDeletePeriod(period: number): number | null {
  if (!Number.isSafeInteger(period) || period < 0) throw RealtimeRpcError.BadRequest()
  if (period === 0) return null
  if (period % DAY_SECONDS !== 0 || period > MAX_AUTO_DELETE_DAYS * DAY_SECONDS) {
    throw RealtimeRpcError.BadRequest()
  }
  return period
}

/**
 * Sets or turns off a chat's auto-delete period, under the Delete History permission. Turning it
 * on or shortening it clears what is already older than the period right away, the same as the
 * one-shot clear would; the sweeper keeps it that way afterwards.
 */
/** Batches the RPC clears before answering; the rest is left to the sweeper. */
const IMMEDIATE_CLEAR_MAX_PASSES = 10

export async function setChatAutoDelete(
  input: SetChatAutoDeleteInput,
  context: FunctionContext,
): Promise<{ updates: Update[] }> {
  const next = normalizeAutoDeletePeriod(input.period)
  const chat = await ChatModel.getChatFromInputPeerUnchecked(input.peer, context)
  await ensureCanClearHistory(chat, context.currentUserId)

  const committed = await db.transaction(async (tx): Promise<Committed> => {
    const [locked] = await tx.select().from(chats).where(eq(chats.id, chat.id)).for("update").limit(1)
    if (!locked) throw RealtimeRpcError.ChatIdInvalid()
    await ensureCanClearHistory(locked, context.currentUserId, tx)

    const previous = locked.autoDeletePeriod ?? null
    if (previous === next) return { changed: false }

    const updatePayload: ServerUpdate["update"] = {
      oneofKind: "chatInfo",
      chatInfo: { chatId: BigInt(locked.id), autoDeletePeriod: next ?? 0 },
    }
    const update = await UpdatesModel.insertUpdate(tx, {
      update: updatePayload,
      bucket: UpdateBucket.Chat,
      entity: locked,
    })

    const [updated] = await tx
      .update(chats)
      .set({ autoDeletePeriod: next, updateSeq: update.seq, lastUpdateDate: update.date })
      .where(eq(chats.id, locked.id))
      .returning()
    if (!updated) throw RealtimeRpcError.InternalError()

    return { changed: true, chat: updated, update, previous, next }
  })

  if (!committed.changed) return { updates: [] }

  const updatedChat = committed.chat
  invalidateChatInfoCache(updatedChat.id)
  publishCacheInvalidation({ kind: "chatMetadata", chatId: updatedChat.id })
  publishDurableReference({
    bucket: { kind: "chat", chatId: updatedChat.id },
    frontier: updatedChat.updateSeq ?? 0,
    senderUserId: context.currentUserId,
  })

  const chatInfoUpdate: Update = {
    // Chat info names a chat, not a peer, so apps can't match a DM's sequence to the DM. They apply it
    // without one and catch up later.
    ...(updatedChat.type === "thread"
      ? { seq: committed.update.seq, date: encodeDateStrict(committed.update.date) }
      : {}),
    update: {
      oneofKind: "chatInfo",
      chatInfo: { chatId: BigInt(updatedChat.id), autoDeletePeriod: committed.next ?? 0 },
    },
  }
  const updateGroup = await getUpdateGroupFromInputPeer(input.peer, { currentUserId: context.currentUserId })
  for (const userId of updateGroup.userIds) {
    RealtimeUpdates.pushToUser(userId, [chatInfoUpdate])
  }

  const updates: Update[] = [chatInfoUpdate]

  // Turning it on or shortening it removes what is already past the new period now, as the
  // confirmation said, instead of within the next sweep. Each pass clears a bounded batch; a chat
  // with more history than IMMEDIATE_CLEAR_MAX_PASSES batches finishes in the sweeper.
  if (committed.next != null && (committed.previous == null || committed.next < committed.previous)) {
    try {
      const cutoffDate = new Date(Date.now() - committed.next * 1000)
      for (let pass = 0; pass < IMMEDIATE_CLEAR_MAX_PASSES; pass += 1) {
        const cleared = await clearExpiredChatHistory({
          chat: updatedChat,
          period: committed.next,
          cutoffDate,
          caller: { userId: context.currentUserId, peer: input.peer },
        })
        updates.push(...cleared.updates)
        if (!cleared.more) break
      }
    } catch (error) {
      // The sweeper retries; the period itself is saved.
      log.error("Failed to clear history after setting auto-delete", { chatId: updatedChat.id, error })
    }
  }

  await insertAutoDeleteSystemMessage({
    chatId: updatedChat.id,
    actorUserId: context.currentUserId,
    period: committed.next ?? 0,
  }).catch((error) => {
    log.error("Failed to insert auto-delete service message", { chatId: updatedChat.id, error })
  })

  return { updates }
}
