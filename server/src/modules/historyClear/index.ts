import type { InputPeer, Update } from "@inline-chat/protocol/core"
import type { ServerUpdate } from "@in/server/protocol/server"
import { db } from "@in/server/db"
import { ChatModel } from "@in/server/db/models/chats"
import { UpdatesModel, type UpdateSeqAndDate } from "@in/server/db/models/updates"
import { chats, members, messages, spaces, users, type DbChat } from "@in/server/db/schema"
import { UpdateBucket } from "@in/server/db/schema/updates"
import type { Transaction } from "@in/server/db/types"
import { AccessGuards } from "@in/server/modules/authorization/accessGuards"
import { getEffectiveChatAccessUserIds } from "@in/server/modules/authorization/chatAccessProjection"
import { messageActivityPredicate } from "@in/server/modules/message/activity"
import { lockUsersInOrder } from "@in/server/modules/users/lockUsersInOrder"
import { persistChatMetadataUpdates, type ChatMetadataUpdate } from "@in/server/modules/chatMetadataUpdates"
import { pushChatMetadataUpdates } from "@in/server/modules/chatMetadataUpdatePush"
import { getUpdateGroupFromInputPeer } from "@in/server/modules/updates"
import { UserBucketUpdates } from "@in/server/modules/updates/userBucketUpdates"
import {
  emitMessageSubthreadUpdateIfNeeded,
  isLinkedSubthread,
  isReplyThread,
  queueSubthreadParentUpdate,
} from "@in/server/modules/subthreads"
import {
  deleteBacklinkMessages,
  getBacklinkMessagesForClearedChatMessages,
  getBacklinkMessagesForClearedSpaceMessages,
} from "@in/server/modules/threadGraph"
import { Encoders } from "@in/server/realtime/encoders/encoders"
import { encodeDateStrict } from "@in/server/realtime/encoders/helpers"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import { RealtimeUpdates } from "@in/server/realtime/message"
import { Log } from "@in/server/utils/log"
import { and, asc, eq, inArray, lt, sql } from "drizzle-orm"
import {
  clearChatHistoryData,
  clearSpaceHistoryData,
  deleteThreadsBelow,
  planClearChatHistoryData,
  planClearSpaceHistoryData,
  type ClearChatHistoryPlan,
  type ClearHistoryAccessLoss,
  type ClearHistoryDeletedChat,
  type ClearHistorySideEffects,
  type ClearSpaceHistoryPlan,
} from "./data"

type ClearHistoryOptions = {
  keepLastDays: number
  deleteReplyThreads: boolean
}

export type ClearHistoryInput =
  | (ClearHistoryOptions & {
      peer: InputPeer
      spaceId?: never
    })
  | (ClearHistoryOptions & {
      spaceId: number
      peer?: never
    })

export type ClearHistoryContext = {
  currentUserId: number
  currentSessionId?: number
}

export type ClearHistoryOutput = {
  updates: Update[]
}

type Cutoff = {
  date: Date
  seconds: bigint
}

type ClearHistoryUpdate = {
  inputPeer: InputPeer
  update: UpdateSeqAndDate
  beforeDate?: bigint
  deleteReplyThreads: boolean
  sideEffects: ClearHistorySideEffects
}

type DeletedChatUpdate = ClearHistoryDeletedChat & {
  update: UpdateSeqAndDate
  accessUpdates: { userId: number; update: UpdateSeqAndDate }[]
}

type RemovedChatAccessUpdate = {
  chatId: number
  userId: number
  update: UpdateSeqAndDate
}

const MAX_KEEP_LAST_DAYS = 36_500
const DAY_SECONDS = 24 * 60 * 60
const MAX_CLEAR_HISTORY_PLAN_ATTEMPTS = 3
/**
 * Most messages one auto-delete pass removes. Turning it on for a long chat leaves a backlog
 * that one transaction would hold the chat row (and block sends) for too long; passes take it
 * oldest first instead.
 */
export const AUTO_DELETE_MESSAGES_PER_PASS = 1_000

const log = new Log("modules.historyClear")

class ClearHistoryPlanChanged extends Error {
  constructor() {
    super("History clear plan changed while locking mutation owners")
  }
}

export const clearChatHistory = async (
  input: ClearHistoryInput,
  context: ClearHistoryContext,
): Promise<ClearHistoryOutput> => {
  const cutoff = resolveCutoff(input.keepLastDays)
  const deleteReplyThreads = Boolean(input.deleteReplyThreads)

  if (input.spaceId != null) {
    return clearSpaceHistory({
      spaceId: input.spaceId,
      cutoff,
      deleteReplyThreads,
      context,
    })
  }

  return clearPeerHistory({
    peer: input.peer,
    cutoff,
    deleteReplyThreads,
    context,
    mode: { kind: "caller" },
  })
}

/**
 * Auto-delete: one pass over a chat's messages older than `cutoffDate`, for everyone, with no
 * caller permission check (whoever set the period was checked then). A pass takes about
 * `maxMessages` of the oldest (whole seconds, so a few more on a tie); `more` says it stopped
 * short of the cutoff.
 *
 * Under the chat row lock it re-reads the period and does nothing when the period changed, or
 * when no message is older than `dueBefore` (the sweeper's slack, so a second server that picked
 * the same chat does not clear it again). Busy rows are retried like a user's clear, then left
 * for the next sweep. Reply threads anchored to deleted messages are deleted with them, so
 * nothing older than the period stays reachable.
 *
 * `caller` addresses the RPC caller's own updates when the set RPC clears right away; the sweeper
 * leaves it out and every recipient gets the update by push.
 */
export async function clearExpiredChatHistory(input: {
  chat: DbChat
  period: number
  cutoffDate: Date
  dueBefore?: Date
  caller?: { userId: number; peer: InputPeer }
  maxMessages?: number
}): Promise<ClearHistoryOutput & { cleared: boolean; more: boolean }> {
  const periodSeconds = Math.floor(input.cutoffDate.getTime() / 1000)
  const passEnd = await autoDeletePassEndSeconds(
    input.chat.id,
    new Date(periodSeconds * 1000),
    input.maxMessages ?? AUTO_DELETE_MESSAGES_PER_PASS,
  )
  const seconds = passEnd != null && passEnd < periodSeconds ? passEnd : periodSeconds
  const address = input.caller
    ? { peer: input.caller.peer, userId: input.caller.userId }
    : autoDeleteAddress(input.chat)
  if (!address) return { updates: [], cleared: false, more: false }

  const cutoffDate = new Date(seconds * 1000)
  const dueBefore = input.dueBefore ?? cutoffDate
  try {
    const output = await clearPeerHistory({
      peer: address.peer,
      cutoff: { date: cutoffDate, seconds: BigInt(seconds) },
      deleteReplyThreads: true,
      context: { currentUserId: address.userId },
      mode: {
        kind: "autoDelete",
        chatId: input.chat.id,
        period: input.period,
        mustHaveBefore: dueBefore < cutoffDate ? dueBefore : cutoffDate,
      },
    })
    return { ...output, cleared: true, more: seconds < periodSeconds }
  } catch (error) {
    if (error instanceof AutoDeleteSkipped) return { updates: [], cleared: false, more: false }
    throw error
  }
}

/**
 * The end of this pass in whole seconds (the update's unit): just past the date of the Nth
 * oldest expired message, so a pass always deletes at least N and never splits a second. Null
 * when fewer than N messages are past the cutoff.
 */
async function autoDeletePassEndSeconds(chatId: number, cutoffDate: Date, maxMessages: number): Promise<number | null> {
  const [row] = await db
    .select({ date: messages.date })
    .from(messages)
    .where(and(eq(messages.chatId, chatId), lt(messages.date, cutoffDate)))
    .orderBy(asc(messages.date))
    .offset(Math.max(1, maxMessages) - 1)
    .limit(1)
  if (!row?.date) return null
  return Math.floor(row.date.getTime() / 1000) + 1
}

/**
 * Who the sweeper's updates are addressed as. The id only picks how a DM peer is encoded for each
 * side and which updates count as "self"; no permission is checked with it.
 */
function autoDeleteAddress(chat: DbChat): { peer: InputPeer; userId: number } | null {
  if (chat.type === "private") {
    if (chat.minUserId == null || chat.maxUserId == null) return null
    return {
      peer: { type: { oneofKind: "user", user: { userId: BigInt(chat.maxUserId) } } },
      userId: chat.minUserId,
    }
  }
  return {
    peer: { type: { oneofKind: "chat", chat: { chatId: BigInt(chat.id) } } },
    userId: chat.createdBy ?? 0,
  }
}

type PeerClearMode =
  | { kind: "caller" }
  | { kind: "autoDelete"; chatId: number; period: number; mustHaveBefore: Date }

/** The chat's period changed, nothing is old enough, or its rows stay busy: leave it for the next sweep. */
class AutoDeleteSkipped extends Error {
  constructor(reason: string) {
    super(`Auto-delete skipped: ${reason}`)
  }
}

async function clearPeerHistory(input: {
  peer: InputPeer
  cutoff: Cutoff | undefined
  deleteReplyThreads: boolean
  context: ClearHistoryContext
  mode: PeerClearMode
}): Promise<ClearHistoryOutput> {
  const autoDelete = input.mode.kind === "autoDelete" ? input.mode : undefined
  const chat = await ChatModel.getChatFromInputPeerUnchecked(input.peer, input.context)
  if (autoDelete && chat.id !== autoDelete.chatId) {
    throw new AutoDeleteSkipped("peer resolved to another chat")
  }

  if (!autoDelete) {
    await ensureCanClearHistory(chat, input.context.currentUserId)
  }
  const backlinkMessages = await getBacklinkMessagesForClearedChatMessages({
    chatId: chat.id,
    beforeDate: input.cutoff?.date,
  })
  const planInput = {
    chatId: chat.id,
    beforeDate: input.cutoff?.date,
    deleteReplyThreads: input.deleteReplyThreads,
  }
  let expectedPlan = await db.transaction((tx) => planClearChatHistoryData(tx, planInput))
  let committed: Awaited<ReturnType<typeof clearLockedChatHistory>> | undefined

  for (let attempt = 0; attempt < MAX_CLEAR_HISTORY_PLAN_ATTEMPTS; attempt += 1) {
    try {
      committed = await db.transaction(async (tx) => {
        const lockedUserIds = uniqueSortedUserIds([
          ...expectedPlan.recipientUserIds,
          input.context.currentUserId,
        ])
        const lockedUsers = await tx
          .select({ id: users.id, deleted: users.deleted })
          .from(users)
          .where(inArray(users.id, lockedUserIds))
          .orderBy(users.id)
          .for("update", { noWait: true })
        const actor = lockedUsers.find((user) => user.id === input.context.currentUserId)
        if (!autoDelete && (!actor || actor.deleted === true)) {
          throw RealtimeRpcError.Unauthenticated()
        }

        const lockedChats = await tx
          .select()
          .from(chats)
          .where(inArray(chats.id, expectedPlan.affectedChatIds))
          .orderBy(chats.id)
          .for("update", { noWait: true })
        const lockedChat = lockedChats.find((item) => item.id === chat.id)
        if (!lockedChat) {
          if (autoDelete) throw new AutoDeleteSkipped("chat deleted")
          throw RealtimeRpcError.ChatIdInvalid()
        }

        if (autoDelete) {
          if (lockedChat.autoDeletePeriod !== autoDelete.period) {
            throw new AutoDeleteSkipped("period changed")
          }
          if (!(await hasMessagesBefore(tx, lockedChat.id, autoDelete.mustHaveBefore))) {
            throw new AutoDeleteSkipped("nothing to delete")
          }
        } else {
          await ensureCanClearHistory(lockedChat, input.context.currentUserId, tx)
        }
        const lockedPlan = await planClearChatHistoryData(tx, planInput)
        if (!sameClearHistoryPlan(expectedPlan, lockedPlan)) {
          throw new ClearHistoryPlanChanged()
        }

        return clearLockedChatHistory({
          tx,
          chat: lockedChat,
          cutoff: input.cutoff,
          deleteReplyThreads: input.deleteReplyThreads,
          lockedUserIds: new Set(lockedUserIds),
          transcriptionScope: autoDelete ? "deletedLinks" : "chat",
        })
      })
      break
    } catch (error) {
      const resourceBusy = isResourceLockUnavailable(error)
      if (!(error instanceof ClearHistoryPlanChanged) && !resourceBusy) throw error
      if (attempt + 1 === MAX_CLEAR_HISTORY_PLAN_ATTEMPTS) {
        if (autoDelete) throw new AutoDeleteSkipped(resourceBusy ? "rows busy" : "plan kept changing")
        throw RealtimeRpcError.InternalError()
      }
      if (resourceBusy) {
        await Bun.sleep(50 * (attempt + 1) + Math.floor(Math.random() * 50))
      }
      expectedPlan = await db.transaction((tx) => planClearChatHistoryData(tx, planInput))
    }
  }

  if (!committed) throw RealtimeRpcError.InternalError()
  const { clearUpdate, sideEffects, metadataChatUpdates, deletedChatUpdates, removedAccessUpdates } = committed

  const { selfUpdates } = await pushClearHistoryUpdates({
    currentUserId: input.context.currentUserId,
    clearUpdates: [
      {
        inputPeer: input.peer,
        update: clearUpdate,
        beforeDate: input.cutoff?.seconds,
        deleteReplyThreads: input.deleteReplyThreads,
        sideEffects,
      },
    ],
  })

  const { selfUpdates: metadataSelfUpdates } = await pushChatMetadataUpdates({
    currentUserId: input.context.currentUserId,
    chatUpdates: metadataChatUpdates,
  })

  const { selfUpdates: deletedSelfUpdates } = await pushDeletedChatUpdates({
    currentUserId: input.context.currentUserId,
    chatUpdates: deletedChatUpdates,
  })

  const { selfUpdates: removedAccessSelfUpdates } = await pushRemovedChatAccessUpdates({
    currentUserId: input.context.currentUserId,
    chatUpdates: removedAccessUpdates,
  })

  if (isReplyThread(chat)) {
    await emitMessageSubthreadUpdateIfNeeded({
      chatId: chat.id,
      currentUserId: input.context.currentUserId,
    })
  } else if (isLinkedSubthread(chat)) {
    queueSubthreadParentUpdate({
      chatId: chat.id,
      currentUserId: input.context.currentUserId,
      reason: "history clear",
    })
  }

  const backlinkSelfUpdates = await deleteBacklinkMessages(backlinkMessages, {
    currentUserId: input.context.currentUserId,
  }).catch((error) => {
    log.error("Failed to delete backlink messages for cleared chat history", {
      chatId: chat.id,
      currentUserId: input.context.currentUserId,
      error,
    })
    return []
  })

  return {
    updates: [
      ...selfUpdates,
      ...metadataSelfUpdates,
      ...deletedSelfUpdates,
      ...removedAccessSelfUpdates,
      ...backlinkSelfUpdates,
    ],
  }
}

async function clearSpaceHistory(input: {
  spaceId: number
  cutoff: Cutoff | undefined
  deleteReplyThreads: boolean
  context: ClearHistoryContext
}): Promise<ClearHistoryOutput> {
  const spaceId = normalizeSpaceId(input.spaceId)
  await ensureCanClearSpaceHistory(spaceId, input.context.currentUserId)
  const backlinkMessages = await getBacklinkMessagesForClearedSpaceMessages({
    spaceId,
    beforeDate: input.cutoff?.date,
  })
  const planInput = {
    spaceId,
    beforeDate: input.cutoff?.date,
    deleteReplyThreads: input.deleteReplyThreads,
  }
  let expectedPlan = await db.transaction((tx) => planClearSpaceHistoryData(tx, planInput))
  let committed:
    | Awaited<ReturnType<typeof clearLockedSpaceHistory>> & { clearHistoryUpdates: ClearHistoryUpdate[] }
    | undefined

  for (let attempt = 0; attempt < MAX_CLEAR_HISTORY_PLAN_ATTEMPTS; attempt += 1) {
    try {
      committed = await db.transaction(async (tx) => {
        const lockedUserIds = uniqueSortedUserIds([
          ...expectedPlan.recipientUserIds,
          input.context.currentUserId,
        ])
        if (lockedUserIds.length > 0) {
          const lockedUsers = await tx
            .select({ id: users.id, deleted: users.deleted })
            .from(users)
            .where(inArray(users.id, lockedUserIds))
            .orderBy(users.id)
            .for("update")
          const actor = lockedUsers.find((user) => user.id === input.context.currentUserId)
          if (!actor || actor.deleted === true) {
            throw RealtimeRpcError.Unauthenticated()
          }
        }

        // Existing chat/space-first writers can later allocate user sequences.
        // Never wait on their resources while holding the planned user owners:
        // yield this entire transaction and retry instead of creating a cycle.
        const [lockedSpace] = await tx.select().from(spaces).where(eq(spaces.id, spaceId)).for("update", { noWait: true }).limit(1)
        if (!lockedSpace || lockedSpace.deleted !== null) {
          throw RealtimeRpcError.SpaceIdInvalid()
        }

        const [actorMembership] = await tx
          .select({ role: members.role })
          .from(members)
          .where(and(eq(members.spaceId, spaceId), eq(members.userId, input.context.currentUserId)))
          .for("update")
          .limit(1)
        if (actorMembership?.role !== "admin" && actorMembership?.role !== "owner") {
          throw RealtimeRpcError.SpaceAdminRequired()
        }

        if (expectedPlan.affectedChatIds.length > 0) {
          await tx
            .select({ id: chats.id })
            .from(chats)
            .where(inArray(chats.id, expectedPlan.affectedChatIds))
            .orderBy(chats.id)
            .for("update", { noWait: true })
        }

        const lockedPlan = await planClearSpaceHistoryData(tx, planInput)
        if (!sameClearHistoryPlan(expectedPlan, lockedPlan)) {
          throw new ClearHistoryPlanChanged()
        }

        const result = await clearLockedSpaceHistory({
          tx,
          spaceId,
          cutoff: input.cutoff,
          deleteReplyThreads: input.deleteReplyThreads,
          lockedUserIds: new Set(lockedUserIds),
        })

        return {
          ...result,
          clearHistoryUpdates: result.clearUpdates.map((clearUpdate) => ({
            inputPeer: {
              type: {
                oneofKind: "chat" as const,
                chat: { chatId: BigInt(clearUpdate.chat.id) },
              },
            },
            update: clearUpdate.update,
            beforeDate: input.cutoff?.seconds,
            deleteReplyThreads: input.deleteReplyThreads,
            sideEffects: emptyClearHistorySideEffects(),
          })),
        }
      })
      break
    } catch (error) {
      const resourceBusy = isResourceLockUnavailable(error)
      if (!(error instanceof ClearHistoryPlanChanged) && !resourceBusy) throw error
      if (attempt + 1 === MAX_CLEAR_HISTORY_PLAN_ATTEMPTS) {
        throw RealtimeRpcError.InternalError()
      }
      if (resourceBusy) {
        await Bun.sleep(50 * (attempt + 1) + Math.floor(Math.random() * 50))
      }
      // A late recipient can be discovered after a detach/delete has started.
      // Replan only after rollback, never from that partially mutated snapshot.
      expectedPlan = await db.transaction((tx) => planClearSpaceHistoryData(tx, planInput))
    }
  }

  if (!committed) throw RealtimeRpcError.InternalError()
  const { clearHistoryUpdates, metadataChatUpdates, deletedChatUpdates, removedAccessUpdates } = committed

  const { selfUpdates } = await pushClearHistoryUpdates({
    currentUserId: input.context.currentUserId,
    clearUpdates: clearHistoryUpdates,
  })

  const { selfUpdates: metadataSelfUpdates } = await pushChatMetadataUpdates({
    currentUserId: input.context.currentUserId,
    chatUpdates: metadataChatUpdates,
  })

  const { selfUpdates: deletedSelfUpdates } = await pushDeletedChatUpdates({
    currentUserId: input.context.currentUserId,
    chatUpdates: deletedChatUpdates,
  })

  const { selfUpdates: removedAccessSelfUpdates } = await pushRemovedChatAccessUpdates({
    currentUserId: input.context.currentUserId,
    chatUpdates: removedAccessUpdates,
  })

  const backlinkSelfUpdates = await deleteBacklinkMessages(backlinkMessages, {
    currentUserId: input.context.currentUserId,
  }).catch((error) => {
    log.error("Failed to delete backlink messages for cleared space history", {
      spaceId,
      currentUserId: input.context.currentUserId,
      error,
    })
    return []
  })

  return {
    updates: [
      ...selfUpdates,
      ...metadataSelfUpdates,
      ...deletedSelfUpdates,
      ...removedAccessSelfUpdates,
      ...backlinkSelfUpdates,
    ],
  }
}

async function clearLockedChatHistory(input: {
  tx: Transaction
  chat: DbChat
  cutoff: Cutoff | undefined
  deleteReplyThreads: boolean
  lockedUserIds: ReadonlySet<number>
  transcriptionScope: "chat" | "deletedLinks"
}): Promise<{
  clearUpdate: UpdateSeqAndDate
  sideEffects: ClearHistorySideEffects
  metadataChatUpdates: ChatMetadataUpdate[]
  deletedChatUpdates: DeletedChatUpdate[]
  removedAccessUpdates: RemovedChatAccessUpdate[]
}> {
  let deletedChatUpdates: DeletedChatUpdate[] = []

  const result = await clearChatHistoryData(
    input.tx,
    {
      chatId: input.chat.id,
      beforeDate: input.cutoff?.date,
      deleteReplyThreads: input.deleteReplyThreads,
      transcriptionScope: input.transcriptionScope,
    },
    {
      beforeDeleteChats: async (deletedChats) => {
        ensurePlannedUsers(deletedChats.flatMap((chat) => chat.userIds), input.lockedUserIds)
        deletedChatUpdates = await persistDeletedChatUpdates(input.tx, deletedChats)
      },
    },
  )

  const updatePayload: ServerUpdate["update"] = {
    oneofKind: "clearChatHistory",
    clearChatHistory: {
      chatId: BigInt(input.chat.id),
      beforeDate: input.cutoff?.seconds,
      deleteReplyThreads: input.deleteReplyThreads,
      deletedChatIds: result.deletedChatIds.map(BigInt),
      orphanedChatIds: result.orphanedChatIds.map(BigInt),
      detachedChatIds: result.detachedChatIds.map(BigInt),
    },
  }

  const clearUpdate = await UpdatesModel.insertUpdate(input.tx, {
    update: updatePayload,
    bucket: UpdateBucket.Chat,
    entity: input.chat,
  })

  await input.tx
    .update(chats)
    .set({
      lastMsgId: result.lastMsgId,
      updateSeq: clearUpdate.seq,
      lastUpdateDate: clearUpdate.date,
    })
    .where(eq(chats.id, input.chat.id))

  const metadataChatUpdates = await persistChatMetadataUpdates(input.tx, result.orphanedChatIds)

  const removedAccessUpdates = await persistRemovedChatAccessUpdates(
    input.tx,
    result.detachedAccessLosses,
  )

  return { clearUpdate, sideEffects: result, metadataChatUpdates, deletedChatUpdates, removedAccessUpdates }
}

async function clearLockedSpaceHistory(input: {
  tx: Transaction
  spaceId: number
  cutoff: Cutoff | undefined
  deleteReplyThreads: boolean
  lockedUserIds: ReadonlySet<number>
}): Promise<{
  clearUpdates: { chat: DbChat; update: UpdateSeqAndDate }[]
  sideEffects: ClearHistorySideEffects
  metadataChatUpdates: ChatMetadataUpdate[]
  deletedChatUpdates: DeletedChatUpdate[]
  removedAccessUpdates: RemovedChatAccessUpdate[]
}> {
  let deletedChatUpdates: DeletedChatUpdate[] = []

  const result = await clearSpaceHistoryData(
    input.tx,
    {
      spaceId: input.spaceId,
      beforeDate: input.cutoff?.date,
      deleteReplyThreads: input.deleteReplyThreads,
    },
    {
      beforeDeleteChats: async (deletedChats) => {
        ensurePlannedUsers(deletedChats.flatMap((chat) => chat.userIds), input.lockedUserIds)
        deletedChatUpdates = await persistDeletedChatUpdates(input.tx, deletedChats)
      },
    },
  )

  const metadataChatUpdates = await persistChatMetadataUpdates(input.tx, [
    ...result.orphanedChatIds,
    ...result.detachedChatIds,
  ])
  const removedAccessUpdates = await persistRemovedChatAccessUpdates(
    input.tx,
    result.detachedAccessLosses.map((loss) => {
      ensurePlannedUsers(loss.userIds, input.lockedUserIds)
      return loss
    }),
  )

  const clearUpdates: { chat: DbChat; update: UpdateSeqAndDate }[] = []
  const survivingChats = await input.tx
    .select()
    .from(chats)
    .where(eq(chats.spaceId, input.spaceId))
    .orderBy(chats.id)

  // TODO(sync-v3-scale): Batch per-chat update insertion and cursor writes,
  // then batch recipient projection before large spaces make this admin path hot.
  for (const chat of survivingChats) {
    const update = await UpdatesModel.insertUpdate(input.tx, {
      update: {
        oneofKind: "clearChatHistory",
        clearChatHistory: {
          chatId: BigInt(chat.id),
          beforeDate: input.cutoff?.seconds,
          deleteReplyThreads: input.deleteReplyThreads,
          deletedChatIds: [],
          orphanedChatIds: [],
          detachedChatIds: [],
        },
      },
      bucket: UpdateBucket.Chat,
      entity: chat,
    })
    await input.tx
      .update(chats)
      .set({ updateSeq: update.seq, lastUpdateDate: update.date })
      .where(eq(chats.id, chat.id))
    clearUpdates.push({ chat, update })
  }

  return { clearUpdates, sideEffects: result, metadataChatUpdates, deletedChatUpdates, removedAccessUpdates }
}

export type ThreadsBelowDeletion = {
  deletedChatUpdates: DeletedChatUpdate[]
  detachedChatUpdates: ChatMetadataUpdate[]
  removedAccessUpdates: RemovedChatAccessUpdate[]
}

/** The threads below a chat go with it. Runs in the transaction that deletes the chat, under its row lock. */
export async function deleteThreadsBelowLockedChat(
  tx: Transaction,
  chat: DbChat,
  currentUserId: number,
): Promise<ThreadsBelowDeletion> {
  let deletedChatUpdates: DeletedChatUpdate[] = []
  const { detached } = await deleteThreadsBelow(tx, chat, {
    beforeDeleteChats: async (deletedChats) => {
      await ensureBotDeletesNoPersonsMessages(tx, deletedChats.map((deleted) => deleted.chat.id), currentUserId)
      deletedChatUpdates = await persistDeletedChatUpdates(tx, deletedChats)
    },
  })
  if (detached.accessLosses.length > 0) {
    // The chat's own people get their update later in this transaction. Locking them with the ones told here
    // keeps one order, so two deletions can't wait for each other.
    const own = await getEffectiveChatAccessUserIds(tx, [chat.id])
    await lockUsersInOrder(tx, [...(own.get(chat.id) ?? [])])
  }
  return {
    deletedChatUpdates,
    detachedChatUpdates: await persistChatMetadataUpdates(tx, detached.chatIds),
    removedAccessUpdates: await persistRemovedChatAccessUpdates(tx, detached.accessLosses),
  }
}

export async function pushThreadsBelowDeletion(currentUserId: number, below: ThreadsBelowDeletion): Promise<void> {
  await pushDeletedChatUpdates({ currentUserId, chatUpdates: below.deletedChatUpdates })
  await pushChatMetadataUpdates({ currentUserId, chatUpdates: below.detachedChatUpdates })
  await pushRemovedChatAccessUpdates({ currentUserId, chatUpdates: below.removedAccessUpdates })
}

/** Installed plugins let a bot delete a thread it made. That must not take along what people wrote below it. */
async function ensureBotDeletesNoPersonsMessages(
  tx: Transaction,
  chatIds: number[],
  currentUserId: number,
): Promise<void> {
  const [actor] = await tx.select({ bot: users.bot }).from(users).where(eq(users.id, currentUserId)).limit(1)
  if (actor?.bot !== true) return
  const [written] = await tx
    .select({ chatId: messages.chatId })
    .from(messages)
    .innerJoin(users, eq(users.id, messages.fromId))
    .where(and(inArray(messages.chatId, chatIds), sql`${users.bot} is not true`, messageActivityPredicate()))
    .limit(1)
  if (written) {
    throw new RealtimeRpcError(
      RealtimeRpcError.Code.BAD_REQUEST,
      "A bot can't delete this thread: people wrote in its reply threads",
      400,
    )
  }
}

async function persistDeletedChatUpdates(
  tx: Transaction,
  deletedChats: ClearHistoryDeletedChat[],
): Promise<DeletedChatUpdate[]> {
  const updates: DeletedChatUpdate[] = []

  for (const deletedChat of deletedChats) {
    const update = await UpdatesModel.insertUpdate(tx, {
      update: {
        oneofKind: "deleteChat",
        deleteChat: {
          chatId: BigInt(deletedChat.chat.id),
        },
      },
      bucket: UpdateBucket.Chat,
      entity: deletedChat.chat,
    })

    updates.push({
      ...deletedChat,
      userIds: uniqueUserIds(deletedChat.userIds),
      update,
      accessUpdates: [],
    })
  }

  const inputs = updates.flatMap((chatUpdate) =>
      chatUpdate.userIds.map((userId) => ({
        chatId: chatUpdate.chat.id,
        userId,
        update: {
          oneofKind: "userRemovedFromChat" as const,
          userRemovedFromChat: {
            chatId: BigInt(chatUpdate.chat.id),
          },
        },
      })),
    )
  const userUpdates = await UserBucketUpdates.enqueueMany(inputs, { tx })

  const updateByChatId = new Map(updates.map((item) => [item.chat.id, item]))
  for (const [index, input] of inputs.entries()) {
    updateByChatId.get(input.chatId)?.accessUpdates.push({
      userId: input.userId,
      update: userUpdates[index]!,
    })
  }

  return updates
}

async function persistRemovedChatAccessUpdates(
  tx: Transaction,
  losses: ClearHistoryAccessLoss[],
): Promise<RemovedChatAccessUpdate[]> {
  const inputs = losses.flatMap((loss) =>
    uniqueUserIds(loss.userIds).map((userId) => ({
      chatId: loss.chatId,
      userId,
      update: {
        oneofKind: "userRemovedFromChat" as const,
        userRemovedFromChat: {
          chatId: BigInt(loss.chatId),
        },
      },
    })),
  )

  const userUpdates = await UserBucketUpdates.enqueueMany(inputs, { tx })

  return inputs.map((input, index) => ({
    chatId: input.chatId,
    userId: input.userId,
    update: userUpdates[index]!,
  }))
}

async function hasMessagesBefore(tx: Transaction, chatId: number, before: Date): Promise<boolean> {
  const [row] = await tx
    .select({ messageId: messages.messageId })
    .from(messages)
    .where(and(eq(messages.chatId, chatId), lt(messages.date, before)))
    .limit(1)
  return row != null
}

/** Who may clear a chat's history for everyone; also who may set its auto-delete period. */
export async function ensureCanClearHistory(
  chat: DbChat,
  currentUserId: number,
  query: Pick<Transaction, "select"> | typeof db = db,
): Promise<void> {
  if (chat.type === "private") {
    await AccessGuards.ensureChatAccess(chat, currentUserId, query)
    return
  }

  if (chat.type !== "thread") {
    throw RealtimeRpcError.PeerIdInvalid()
  }

  if (chat.spaceId != null) {
    const [member] = await query
      .select({ role: members.role })
      .from(members)
      .where(and(eq(members.spaceId, chat.spaceId), eq(members.userId, currentUserId)))
      .limit(1)

    if (member && (chat.createdBy === currentUserId || member.role === "admin" || member.role === "owner")) {
      return
    }

    throw RealtimeRpcError.SpaceAdminRequired()
  }

  if (chat.createdBy === currentUserId) {
    return
  }

  throw new RealtimeRpcError(RealtimeRpcError.Code.UNAUTHENTICATED, "Not allowed", 403)
}

async function ensureCanClearSpaceHistory(spaceId: number, currentUserId: number): Promise<void> {
  const [space] = await db.select({ id: spaces.id, deleted: spaces.deleted }).from(spaces).where(eq(spaces.id, spaceId)).limit(1)
  if (!space || space.deleted !== null) {
    throw RealtimeRpcError.SpaceIdInvalid()
  }

  const [member] = await db
    .select({ role: members.role })
    .from(members)
    .where(and(eq(members.spaceId, spaceId), eq(members.userId, currentUserId)))
    .limit(1)

  if (member?.role === "admin" || member?.role === "owner") {
    return
  }

  throw RealtimeRpcError.SpaceAdminRequired()
}

function resolveCutoff(keepLastDays: number): Cutoff | undefined {
  if (!Number.isSafeInteger(keepLastDays) || keepLastDays < 0 || keepLastDays > MAX_KEEP_LAST_DAYS) {
    throw RealtimeRpcError.BadRequest()
  }

  if (keepLastDays === 0) {
    return undefined
  }

  const seconds = Math.floor(Date.now() / 1000) - keepLastDays * DAY_SECONDS
  return {
    date: new Date(seconds * 1000),
    seconds: BigInt(seconds),
  }
}

function normalizeSpaceId(spaceId: number): number {
  if (!Number.isSafeInteger(spaceId) || spaceId <= 0) {
    throw RealtimeRpcError.SpaceIdInvalid()
  }

  return spaceId
}

const pushClearHistoryUpdates = async ({
  currentUserId,
  clearUpdates,
}: {
  currentUserId: number
  clearUpdates: ClearHistoryUpdate[]
}): Promise<{ selfUpdates: Update[] }> => {
  let selfUpdates: Update[] = []

  for (const clearUpdate of clearUpdates) {
    const inputPeer = clearUpdate.inputPeer
    const updateGroup = await getUpdateGroupFromInputPeer(inputPeer, { currentUserId })

    if (updateGroup.type === "dmUsers") {
      updateGroup.userIds.forEach((userId) => {
        const encodingForInputPeer: InputPeer =
          userId === currentUserId
            ? inputPeer
            : { type: { oneofKind: "user", user: { userId: BigInt(currentUserId) } } }

        const update = buildClearHistoryUpdate({
          inputPeer: encodingForInputPeer,
          currentUserId,
          update: clearUpdate.update,
          beforeDate: clearUpdate.beforeDate,
          deleteReplyThreads: clearUpdate.deleteReplyThreads,
          sideEffects: clearUpdate.sideEffects,
        })

        RealtimeUpdates.pushToUser(userId, [update])
        if (userId === currentUserId) {
          selfUpdates.push(update)
        }
      })
    } else if (updateGroup.type === "threadUsers") {
      updateGroup.userIds.forEach((userId) => {
        const update = buildClearHistoryUpdate({
          inputPeer,
          currentUserId,
          update: clearUpdate.update,
          beforeDate: clearUpdate.beforeDate,
          deleteReplyThreads: clearUpdate.deleteReplyThreads,
          sideEffects: clearUpdate.sideEffects,
        })

        RealtimeUpdates.pushToUser(userId, [update])
        if (userId === currentUserId) {
          selfUpdates.push(update)
        }
      })
    }
  }

  return { selfUpdates }
}

const pushDeletedChatUpdates = async ({
  currentUserId,
  chatUpdates,
}: {
  currentUserId: number
  chatUpdates: DeletedChatUpdate[]
}): Promise<{ selfUpdates: Update[] }> => {
  const selfUpdates: Update[] = []

  for (const chatUpdate of chatUpdates) {
    for (const userId of chatUpdate.userIds) {
      const update = buildDeleteChatUpdate({
        chat: chatUpdate.chat,
        update: chatUpdate.update,
        userId,
      })

      RealtimeUpdates.pushToUser(userId, [update])
      if (userId === currentUserId) {
        selfUpdates.push(update)
      }
    }

    for (const accessUpdate of chatUpdate.accessUpdates) {
      const update = buildAccessRemovedUpdate({
        chatId: chatUpdate.chat.id,
        userId: accessUpdate.userId,
        update: accessUpdate.update,
      })
      RealtimeUpdates.pushToUser(accessUpdate.userId, [update])
      if (accessUpdate.userId === currentUserId) selfUpdates.push(update)
    }
  }

  return { selfUpdates }
}

const pushRemovedChatAccessUpdates = async ({
  currentUserId,
  chatUpdates,
}: {
  currentUserId: number
  chatUpdates: RemovedChatAccessUpdate[]
}): Promise<{ selfUpdates: Update[] }> => {
  const selfUpdates: Update[] = []

  for (const chatUpdate of chatUpdates) {
    const update = buildAccessRemovedUpdate(chatUpdate)
    RealtimeUpdates.pushToUser(chatUpdate.userId, [update])

    if (chatUpdate.userId === currentUserId) {
      selfUpdates.push(update)
    }
  }

  return { selfUpdates }
}

function buildClearHistoryUpdate(input: {
  inputPeer: InputPeer
  currentUserId?: number
  update: UpdateSeqAndDate
  beforeDate?: bigint
  deleteReplyThreads: boolean
  sideEffects: ClearHistorySideEffects
}): Update {
  const target = buildPeerClearHistoryTarget(input.inputPeer, input.currentUserId)

  return {
    seq: input.update.seq,
    date: encodeDateStrict(input.update.date),
    update: {
      oneofKind: "clearChatHistory",
      clearChatHistory: {
        target,
        beforeDate: input.beforeDate,
        deleteReplyThreads: input.deleteReplyThreads,
        deletedChatIds: input.sideEffects.deletedChatIds.map(BigInt),
        orphanedChatIds: input.sideEffects.orphanedChatIds.map(BigInt),
        detachedChatIds: input.sideEffects.detachedChatIds.map(BigInt),
      },
    },
  }
}

function buildAccessRemovedUpdate(input: RemovedChatAccessUpdate): Update {
  return {
    seq: input.update.seq,
    date: encodeDateStrict(input.update.date),
    update: {
      oneofKind: "userRemovedFromChat" as const,
      userRemovedFromChat: {
        chatId: BigInt(input.chatId),
      },
    },
  }
}

function buildDeleteChatUpdate(input: { chat: DbChat; update: UpdateSeqAndDate; userId: number }): Update {
  return {
    seq: input.update.seq,
    date: encodeDateStrict(input.update.date),
    update: {
      oneofKind: "deleteChat",
      deleteChat: {
        peerId: Encoders.peerFromChat(input.chat, { currentUserId: input.userId }),
      },
    },
  }
}

function uniqueUserIds(userIds: number[]): number[] {
  return Array.from(new Set(userIds))
}

function uniqueSortedUserIds(userIds: number[]): number[] {
  return uniqueUserIds(userIds).sort((left, right) => left - right)
}

function sameClearHistoryPlan(
  left: ClearChatHistoryPlan | ClearSpaceHistoryPlan,
  right: ClearChatHistoryPlan | ClearSpaceHistoryPlan,
): boolean {
  return sameIds(left.affectedChatIds, right.affectedChatIds) && sameIds(left.recipientUserIds, right.recipientUserIds)
}

function sameIds(left: number[], right: number[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index])
}

function ensurePlannedUsers(userIds: number[], lockedUserIds: ReadonlySet<number>): void {
  if (userIds.some((userId) => !lockedUserIds.has(userId))) {
    throw new ClearHistoryPlanChanged()
  }
}

function isResourceLockUnavailable(error: unknown): boolean {
  let current = error
  for (let depth = 0; depth < 4 && typeof current === "object" && current !== null; depth += 1) {
    if ("code" in current && current.code === "55P03") return true
    current = "cause" in current ? current.cause : undefined
  }
  return false
}

function emptyClearHistorySideEffects(): ClearHistorySideEffects {
  return {
    deletedChatIds: [],
    orphanedChatIds: [],
    detachedChatIds: [],
    deletedChats: [],
    detachedAccessLosses: [],
  }
}

function buildPeerClearHistoryTarget(inputPeer: InputPeer | undefined, currentUserId: number | undefined) {
  if (!inputPeer || currentUserId == null) {
    throw RealtimeRpcError.PeerIdInvalid()
  }

  return {
    oneofKind: "peerId" as const,
    peerId: Encoders.peerFromInputPeer({
      inputPeer,
      currentUserId,
    }),
  }
}
