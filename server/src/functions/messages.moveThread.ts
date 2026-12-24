import { chatSubtreeIds, syncChatAccess } from "@in/server/modules/authorization/chatAccessSync"
import { chatTitleFields, chatTitleMatches } from "@in/server/modules/encryption/chatTitleStorage"
import { db } from "@in/server/db"
import { chats, chatParticipants, dialogs, members, type DbChat } from "@in/server/db/schema"
import { UpdatesModel } from "@in/server/db/models/updates"
import { UpdateBucket } from "@in/server/db/schema/updates"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import { Log } from "@in/server/utils/log"
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm"
import type { Update } from "@inline-chat/protocol/core"
import { getUpdateGroup, type UpdateGroup } from "@in/server/modules/updates"
import { RealtimeUpdates } from "@in/server/realtime/message"
import { Encoders } from "@in/server/realtime/encoders/encoders"
import { encodeDateStrict } from "@in/server/realtime/encoders/helpers"
import type { ServerUpdate } from "@in/server/protocol/server"
import type { FunctionContext } from "@in/server/functions/_types"
import { allocateThreadNumbers } from "@in/server/modules/threadNumbers"
import { invalidateGridTranscriptionForHistory } from "@in/server/modules/grid/transcription/state"
import { AccessGuards } from "@in/server/modules/authorization/accessGuards"
import { getEffectiveChatAccessUserIds } from "@in/server/modules/authorization/chatAccessProjection"
import { MAX_LIVE_UPDATES } from "@in/server/modules/internalMessaging/liveDelivery"
import { retryParticipantMutation } from "@in/server/modules/updates/participantMutationRetry"
import type { Transaction } from "@in/server/db/types"

const log = new Log("functions.moveThread")

type MoveThreadInput = {
  chatId: number
  // If undefined/null, move to home.
  spaceId?: number | null
}

export async function moveThread(
  input: MoveThreadInput,
  context: FunctionContext,
): Promise<{ chat: DbChat }> {
  const chatId = Number(input.chatId)
  if (!Number.isSafeInteger(chatId) || chatId <= 0) {
    throw RealtimeRpcError.ChatIdInvalid()
  }

  const targetSpaceId = input.spaceId === undefined || input.spaceId === null ? null : Number(input.spaceId)
  if (targetSpaceId !== null && (!Number.isSafeInteger(targetSpaceId) || targetSpaceId <= 0)) {
    throw new RealtimeRpcError(RealtimeRpcError.Code.BAD_REQUEST, "Space ID is invalid", 400)
  }

  let updatedChat: DbChat | undefined
  let movedSubthreadIds: number[] = []
  let updatePayload: ServerUpdate["update"] | undefined

  try {
    // Going home numbers each subthread under its author, whose row someone's own change may hold while it
    // waits for one of these chats. The database ends one of the two; if it is this one, start over.
    const result = await retryParticipantMutation(() => db.transaction(async (tx): Promise<{
      chat: DbChat
      subthreadIds: number[]
      updatePayload?: ServerUpdate["update"]
    }> => {
      const [chat] = await tx.select().from(chats).where(eq(chats.id, chatId)).for("update").limit(1)

      if (!chat) {
        throw RealtimeRpcError.ChatIdInvalid()
      }

      // Authority is evaluated against current state, inside the transaction:
      // a creator who was removed from the Space (or the thread) no longer has
      // access, so `createdBy` alone must never restore control over it.
      const currentSpaceId = chat.spaceId ?? null
      const hasAccess = await AccessGuards.hasChatAccess(chat, context.currentUserId, tx)
      const isSourceAdmin = currentSpaceId !== null &&
        await isSpaceAdminOrOwner(tx, currentSpaceId, context.currentUserId)
      if (!hasAccess && !isSourceAdmin) {
        throw RealtimeRpcError.ChatIdInvalid()
      }

      if (chat.type !== "thread") {
        throw new RealtimeRpcError(RealtimeRpcError.Code.BAD_REQUEST, "Chat is not a thread", 400)
      }

      // v1: only private threads.
      // Future: allow moving public threads out of a space (likely converting members to participants).
      if (chat.publicThread) {
        throw new RealtimeRpcError(RealtimeRpcError.Code.BAD_REQUEST, "Only private threads can be moved", 400)
      }

      // v1: only home <-> space moves. Cross-space later.
      if (currentSpaceId !== null && targetSpaceId !== null && currentSpaceId !== targetSpaceId) {
        throw new RealtimeRpcError(
          RealtimeRpcError.Code.BAD_REQUEST,
          "Cross-space thread moves are not supported yet",
          400,
        )
      }

      if (currentSpaceId === targetSpaceId) {
        // No-op: only someone who can read the thread gets it back.
        if (!hasAccess) throw RealtimeRpcError.ChatIdInvalid()
        return { chat, subthreadIds: [] }
      }

      // Creator authority only counts while the creator still has access.
      const isCurrentCreator = hasAccess && chat.createdBy !== null && chat.createdBy === context.currentUserId

      // Authorization:
      // - a creator with current access can move (subject to participant/membership rules below)
      // - into a space: the actor must be able to read the thread, and be its creator or a target admin/owner
      // - out of a space: an admin/owner of that space, or the creator with current access
      if (targetSpaceId !== null) {
        const isTargetAdmin = await isSpaceAdminOrOwner(tx, targetSpaceId, context.currentUserId)
        if (!hasAccess || (!isCurrentCreator && !isTargetAdmin)) {
          throw RealtimeRpcError.SpaceAdminRequired()
        }
      } else if (currentSpaceId !== null && !isCurrentCreator && !isSourceAdmin) {
        throw RealtimeRpcError.SpaceAdminRequired()
      }

      const participantRows = await tx
        .select({ userId: chatParticipants.userId })
        .from(chatParticipants)
        .where(eq(chatParticipants.chatId, chat.id))

      const participantIds = participantRows.map((r) => r.userId)
      if (participantIds.length === 0) {
        // Private threads should always have participants.
        throw new RealtimeRpcError(RealtimeRpcError.Code.BAD_REQUEST, "Thread has no participants", 400)
      }

      if (targetSpaceId !== null) {
        // All participants must be members of the target space.
        const memberRows = await tx
          .select({ userId: members.userId })
          .from(members)
          .where(and(eq(members.spaceId, targetSpaceId), inArray(members.userId, participantIds)))

        if (memberRows.length !== participantIds.length) {
          throw new RealtimeRpcError(
            RealtimeRpcError.Code.BAD_REQUEST,
            "All participants must be space members",
            400,
          )
        }
      }

      if (targetSpaceId === null && chat.createdBy === null) {
        throw new RealtimeRpcError(
          RealtimeRpcError.Code.BAD_REQUEST,
          "Thread has no user scope owner",
          400,
        )
      }

      // Everything under a thread lives where it does, so all of it moves along. A subthread that was
      // once moved on its own comes back to its parent here.
      const subthreads = await lockSubthreads(tx, chat.id)
      const threadNumbers = await numberMovedThreads(tx, targetSpaceId, [chat, ...subthreads])

      if (targetSpaceId !== null) {
        // v1: keep space title uniqueness behavior consistent with createChat.
        // Home threads are intentionally not unique.
        const trimmedTitle = chat.title?.trim()
        if (trimmedTitle && chat.isUntitled !== true) {
          const titleLower = trimmedTitle.toLowerCase()
          const duplicate = await tx
            .select({ id: chats.id })
            .from(chats)
            .where(
              and(
                eq(chats.type, "thread"),
                eq(chats.spaceId, targetSpaceId),
                // exclude self
                sql`${chats.id} <> ${chat.id}`,
                chatTitleMatches(titleLower, { spaceId: targetSpaceId }),
              ),
            )
            .limit(1)

          if (duplicate.length > 0) {
            throw new RealtimeRpcError(
              RealtimeRpcError.Code.BAD_REQUEST,
              "A thread with that name already exists",
              400,
            )
          }
        }
      }

      updatePayload = {
        oneofKind: "chatMoved",
        chatMoved: {
          chatId: BigInt(chat.id),
          ...(currentSpaceId !== null ? { oldSpaceId: BigInt(currentSpaceId) } : {}),
          ...(targetSpaceId !== null ? { newSpaceId: BigInt(targetSpaceId) } : {}),
        },
      }

      const subthreadIds = subthreads.map((subthread) => subthread.id)
      await invalidateGridTranscriptionForHistory(tx, { chatIds: [chat.id, ...subthreadIds], reason: "chat_moved" })

      const update = await UpdatesModel.insertUpdate(tx, {
        update: updatePayload,
        bucket: UpdateBucket.Chat,
        entity: chat,
      })

      // The thread and its subthreads now resolve access through the target Space.
      await syncChatAccess(tx, { kind: "chats", chatIds: [chat.id] })
      const [chatRecord] = await tx
        .update(chats)
        .set({
          ...chatTitleFields(chat.title, { spaceId: targetSpaceId, createdBy: chat.createdBy }),
          spaceId: targetSpaceId,
          threadNumber: threadNumbers.get(chat.id) ?? null,
          updateSeq: update.seq,
          lastUpdateDate: update.date,
        })
        .where(eq(chats.id, chat.id))
        .returning()

      if (!chatRecord) {
        throw RealtimeRpcError.InternalError()
      }

      // Ensure dialogs exist for all participants and reflect the new location (home vs space).
      await tx
        .insert(dialogs)
        .values(
          participantIds.map((userId) => ({
            chatId: chat.id,
            userId,
            spaceId: targetSpaceId,
            peerUserId: null,
            date: new Date(),
          })),
        )
        .onConflictDoNothing()

      for (const subthread of subthreads) {
        await tx
          .update(chats)
          .set({
            ...chatTitleFields(subthread.title, { spaceId: targetSpaceId, createdBy: subthread.createdBy }),
            spaceId: targetSpaceId,
            threadNumber: threadNumbers.get(subthread.id) ?? null,
          })
          .where(eq(chats.id, subthread.id))
      }
      // Every dialog there is, also of people who lost the thread and may get it back. Subthreads get no new
      // ones: that would put a reply thread in people's chat list.
      await tx.update(dialogs).set({ spaceId: targetSpaceId }).where(inArray(dialogs.chatId, [chat.id, ...subthreadIds]))

      return { chat: chatRecord, subthreadIds, updatePayload }
    }))

    updatedChat = result.chat
    movedSubthreadIds = result.subthreadIds
    updatePayload = result.updatePayload
  } catch (error) {
    log.error("Failed to move thread", { chatId, targetSpaceId, error })
    if (error instanceof RealtimeRpcError) {
      throw error
    }
    throw new RealtimeRpcError(RealtimeRpcError.Code.INTERNAL_ERROR, "Failed to move thread", 500)
  }

  if (!updatedChat) {
    throw RealtimeRpcError.InternalError()
  }

  if (updatePayload && updatePayload.oneofKind === "chatMoved") {
    await pushUpdates({
      chat: updatedChat,
      updatePayload,
      currentUserId: context.currentUserId,
    })
    await pushSubthreadUpdates(movedSubthreadIds, updatePayload.chatMoved)
  }

  return { chat: updatedChat }
}

/**
 * Locks everything under a thread the caller has locked. A subthread created meanwhile either finished
 * before its parent was locked, and the next pass finds it, or waits for this transaction to end.
 */
async function lockSubthreads(tx: Transaction, rootId: number): Promise<DbChat[]> {
  let locked: DbChat[] = []
  for (;;) {
    const ids = (await chatSubtreeIds(tx, [rootId])).filter((id) => id !== rootId)
    if (ids.length === locked.length) return locked
    locked = await tx.select().from(chats).where(inArray(chats.id, ids)).orderBy(chats.id).for("update")
  }
}

/** New numbers in the place the threads move to. At home a thread is numbered by who created it. */
async function numberMovedThreads(
  tx: Transaction,
  targetSpaceId: number | null,
  threads: DbChat[],
): Promise<Map<number, number>> {
  const byScope = new Map<number, number[]>()
  for (const thread of threads) {
    const scopeId = targetSpaceId ?? thread.createdBy
    if (scopeId === null) continue
    byScope.set(scopeId, [...(byScope.get(scopeId) ?? []), thread.id])
  }
  const type = targetSpaceId !== null ? "space" : "user"
  const numbers = new Map<number, number>()
  // Always in the same order, so two moves can't each wait for the other's user row.
  for (const [id, threadIds] of [...byScope].sort(([a], [b]) => a - b)) {
    const first = await allocateThreadNumbers(tx, { type, id }, threadIds.length)
    threadIds.forEach((threadId, index) => numbers.set(threadId, first + index))
  }
  return numbers
}

// ------------------------------------------------------------
// Updates
// ------------------------------------------------------------

const pushUpdates = async ({
  chat,
  updatePayload,
  currentUserId,
}: {
  chat: DbChat
  updatePayload: ServerUpdate["update"]
  currentUserId: number
}): Promise<{ updateGroup: UpdateGroup }> => {
  const updateGroup = await getUpdateGroup({ threadId: chat.id }, { currentUserId })

  if (updatePayload.oneofKind !== "chatMoved") {
    return { updateGroup }
  }

  const chatsByUserId = await Encoders.chatForUsers(chat, updateGroup.userIds)
  updateGroup.userIds.forEach((userId) => {
    const update: Update = {
      seq: chat.updateSeq ?? undefined,
      date: chat.lastUpdateDate ? encodeDateStrict(chat.lastUpdateDate) : undefined,
      update: {
        oneofKind: "chatMoved",
        chatMoved: {
          chat: chatsByUserId.get(userId),
          ...(updatePayload.chatMoved.oldSpaceId !== undefined ? { oldSpaceId: updatePayload.chatMoved.oldSpaceId } : {}),
          ...(updatePayload.chatMoved.newSpaceId !== undefined ? { newSpaceId: updatePayload.chatMoved.newSpaceId } : {}),
        },
      },
    }
    RealtimeUpdates.pushToUser(userId, [update])
  })

  return { updateGroup }
}

/**
 * Tells people about the subthreads they have in their chat list. Nothing is stored per subthread, and
 * nobody else is told: a stored update would make every participant's app fetch every subthread, and
 * Apple's would then list ones the person never opened. Someone who was away sees the old place until
 * they open the subthread.
 */
const pushSubthreadUpdates = async (
  subthreadIds: number[],
  moved: { oldSpaceId?: bigint; newSpaceId?: bigint },
): Promise<void> => {
  if (subthreadIds.length === 0) return
  // Read again: with no sequence, an older copy would put back a title that changed since the move.
  const listed = await db
    .select({ userId: dialogs.userId, chat: chats })
    .from(dialogs)
    .innerJoin(chats, eq(chats.id, dialogs.chatId))
    .where(
      and(
        inArray(dialogs.chatId, subthreadIds),
        or(isNull(dialogs.chatListHidden), eq(dialogs.chatListHidden, false)),
      ),
    )
    .orderBy(chats.id)
  // One chat the person can't read would stop the whole push, and a list entry outlives access.
  const access = await getEffectiveChatAccessUserIds(db, listed.map(({ chat }) => chat.id), {
    userIds: listed.map(({ userId }) => userId),
  })
  const chatsByUserId = new Map<number, DbChat[]>()
  for (const { userId, chat } of listed) {
    if (!access.get(chat.id)?.has(userId)) continue
    const userChats = chatsByUserId.get(userId)
    if (userChats) userChats.push(chat)
    else chatsByUserId.set(userId, [chat])
  }
  for (const [userId, listedChats] of chatsByUserId) {
    for (let start = 0; start < listedChats.length; start += MAX_LIVE_UPDATES) {
      const encoded = await Encoders.chatsForUser(
        listedChats.slice(start, start + MAX_LIVE_UPDATES),
        { encodingForUserId: userId },
      )
      RealtimeUpdates.pushToUser(userId, encoded.map((chat) => ({
        update: {
          oneofKind: "chatMoved",
          chatMoved: { chat, oldSpaceId: moved.oldSpaceId, newSpaceId: moved.newSpaceId },
        },
      })))
    }
  }
}

async function isSpaceAdminOrOwner(tx: Transaction, spaceId: number, userId: number): Promise<boolean> {
  const [member] = await tx
    .select({ role: members.role })
    .from(members)
    .where(and(eq(members.spaceId, spaceId), eq(members.userId, userId)))
    .limit(1)
  return member?.role === "admin" || member?.role === "owner"
}
