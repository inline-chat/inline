import type { Update } from "@inline-chat/protocol/core"
import { db } from "@in/server/db"
import { UpdatesModel } from "@in/server/db/models/updates"
import { preparedShape } from "@in/server/db/preparedQueries"
import { chats, dialogs, UpdateBucket, users, type DbChat } from "@in/server/db/schema"
import type { Transaction } from "@in/server/db/types"
import { chatAgentContext } from "@in/server/modules/agentConfiguration"
import { getEffectiveChatAccessUserIds } from "@in/server/modules/authorization/chatAccessProjection"
import { encodeDateStrict } from "@in/server/realtime/encoders/helpers"
import { and, eq, inArray, or } from "drizzle-orm"

type ChatForFollowing = Pick<DbChat, "id" | "type" | "createdBy" | "agentContext" | "parentChatId">

/** Who takes a thread's messages changed. `seq` is the thread's own, so it is told after what came before it. */
export type FollowingBotsChange = { chat: DbChat; seq: number; update: Update }

/**
 * The bots that take every message in each thread without being named, in id order: those that follow it, and,
 * unless they stopped following, those it was made by or is bound to and the one whose DM with its owner it is
 * part of. The bridge decides by the same facts (`cli/src/bridge/v2/runtime.rs`). Threads have an entry, empty
 * or not; DMs have none.
 */
export async function getFollowingBotUserIds(
  inputChats: readonly ChatForFollowing[],
  options?: { tx?: Transaction | undefined },
): Promise<Map<number, number[]>> {
  const query = options?.tx ?? db
  const candidates = await botsTakingMessages(inputChats, query)
  const withBots = Array.from(candidates).filter(([, botUserIds]) => botUserIds.size > 0)
  // A bot taken out of a thread keeps its dialog there, so what it followed doesn't say it can still read it.
  const access = await getEffectiveChatAccessUserIds(
    query,
    withBots.map(([chatId]) => chatId),
    { userIds: withBots.flatMap(([, botUserIds]) => Array.from(botUserIds)) },
  )
  return new Map(
    Array.from(candidates, ([chatId, botUserIds]) => [
      chatId,
      Array.from(botUserIds)
        .filter((botUserId) => access.get(chatId)?.has(botUserId) === true)
        .sort((a, b) => a - b),
    ]),
  )
}

/** As above, whether or not each bot can still open the thread. */
async function botsTakingMessages(
  inputChats: readonly ChatForFollowing[],
  query: typeof db | Transaction,
): Promise<Map<number, Set<number>>> {
  const threads = inputChats.filter((chat) => chat.type === "thread")
  const result = new Map(threads.map((chat) => [chat.id, new Set<number>()]))
  if (threads.length === 0) return result

  const select = query
    .select({ chatId: dialogs.chatId, userId: dialogs.userId, followMode: dialogs.followMode })
    .from(dialogs)
    .innerJoin(users, eq(users.id, dialogs.userId))
    .where(and(inArray(dialogs.chatId, Array.from(result.keys())), eq(users.bot, true)))
  const rows = await (result.size === 1 ? preparedShape("dialogs.botsByChat", select) : select)
  const rowsByChatId = Map.groupBy(rows, (row) => row.chatId)
  const ownerDmBots = await botsByOwnerDm(threads.flatMap((chat) => chat.parentChatId ?? []), query)

  for (const chat of threads) {
    const botUserIds = result.get(chat.id)!
    const botRows = rowsByChatId.get(chat.id) ?? []
    // Whoever makes a thread gets its dialog with it, so a bot that made this one is among the rows.
    for (const { userId, followMode } of botRows) {
      if (followMode === "following" || (followMode === null && userId === chat.createdBy)) botUserIds.add(userId)
    }
    const ownBotUserIds = [Number(chatAgentContext(chat)?.botUserId ?? 0n), ownerDmBots.get(chat.parentChatId ?? 0) ?? 0]
    for (const botUserId of ownBotUserIds) {
      const hasStopped = botRows.some((row) => row.userId === botUserId && row.followMode === "unfollowed")
      if (botUserId > 0 && !hasStopped) botUserIds.add(botUserId)
    }
  }
  return result
}

/** The bot in each of these chats that is a bot's DM with its owner. */
async function botsByOwnerDm(chatIds: readonly number[], query: typeof db | Transaction): Promise<Map<number, number>> {
  if (chatIds.length === 0) return new Map()
  const rows = await query
    .select({ chatId: chats.id, botUserId: users.id })
    .from(chats)
    .innerJoin(
      users,
      or(
        and(eq(users.id, chats.minUserId), eq(users.botCreatorId, chats.maxUserId)),
        and(eq(users.id, chats.maxUserId), eq(users.botCreatorId, chats.minUserId)),
      ),
    )
    .where(and(inArray(chats.id, Array.from(new Set(chatIds))), eq(chats.type, "private"), eq(users.bot, true)))
  return new Map(rows.map((row) => [row.chatId, row.botUserId]))
}

/**
 * Stores the thread's list as it is now among its updates, unless it is still `before`. The caller holds the
 * thread's row for update.
 */
export async function recordFollowingBots(
  tx: Transaction,
  chat: DbChat,
  before: readonly number[],
): Promise<FollowingBotsChange | undefined> {
  const userIds = (await getFollowingBotUserIds([chat], { tx })).get(chat.id) ?? []
  if (userIds.length === before.length && userIds.every((userId, index) => userId === before[index])) return undefined
  const chatInfo = { chatId: BigInt(chat.id), followingBots: { userIds: userIds.map(BigInt) } }
  const { seq, date } = await UpdatesModel.insertUpdate(tx, {
    update: { oneofKind: "chatInfo", chatInfo },
    bucket: UpdateBucket.Chat,
    entity: chat,
  })
  await tx.update(chats).set({ updateSeq: seq, lastUpdateDate: date }).where(eq(chats.id, chat.id))
  return {
    chat: { ...chat, updateSeq: seq, lastUpdateDate: date },
    seq,
    update: { seq, date: encodeDateStrict(date), update: { oneofKind: "chatInfo", chatInfo } },
  }
}

/** As above, once a change to who can open the thread is committed. */
export async function recordFollowingBotsAfterAccessChange(
  chatId: number,
  before: readonly number[],
): Promise<FollowingBotsChange | undefined> {
  return db.transaction(async (tx) => {
    const [chat] = await tx.select().from(chats).where(eq(chats.id, chatId)).for("update")
    return chat ? recordFollowingBots(tx, chat, before) : undefined
  })
}

/** The space's threads that any of these users takes messages in as a bot, each with its whole list. */
export async function getSpaceThreadsFollowedBy(
  tx: Transaction,
  spaceId: number,
  userIds: readonly number[],
): Promise<Map<number, number[]>> {
  const rows = await tx
    .selectDistinctOn([chats.id], {
      id: chats.id,
      type: chats.type,
      createdBy: chats.createdBy,
      agentContext: chats.agentContext,
      parentChatId: chats.parentChatId,
    })
    .from(dialogs)
    .innerJoin(users, eq(users.id, dialogs.userId))
    .innerJoin(chats, eq(chats.id, dialogs.chatId))
    .where(and(eq(dialogs.spaceId, spaceId), inArray(dialogs.userId, [...userIds]), eq(users.bot, true)))
  const following = await getFollowingBotUserIds(rows, { tx })
  return new Map(Array.from(following).filter(([, botUserIds]) => botUserIds.some((id) => userIds.includes(id))))
}
